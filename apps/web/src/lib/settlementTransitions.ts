// Public settlement transition model for screen reader announcements.
// It is scoped by network and round, ignores duplicate refreshes, and only
// confirms a change after repeated identical observations. Only public round
// fields are accepted; bidder addresses, seals, and bid values are never read.

export type SettlementPhase =
  | "Unknown"
  | "Open"
  | "Revealing"
  | "Cleared"
  | "Settled"
  | "Voided";

export interface SettlementPublicSnapshot {
  readonly network: string;
  readonly roundId: string;
  readonly phase: SettlementPhase;
  readonly bidderCount: number;
  readonly revealedCount: number;
  readonly winner: string | null;
  readonly winningValue: string | null;
}

export type SettlementAnnouncementReason = "initial" | "change" | "round-change";

export interface SettlementAnnouncement {
  readonly id: number;
  readonly at: number;
  readonly scope: string;
  readonly network: string;
  readonly roundId: string;
  readonly phase: SettlementPhase;
  readonly reason: SettlementAnnouncementReason;
  readonly message: string;
}

export interface SettlementTransitionState {
  readonly activeScope: string | null;
  readonly current: SettlementPublicSnapshot | null;
  readonly pending: SettlementPublicSnapshot | null;
  readonly history: readonly SettlementAnnouncement[];
  readonly liveMessage: string;
  readonly paused: boolean;
}

export interface SettlementTransitionOptions {
  /** Maximum number of visible history entries. Default: 10. */
  maxHistory?: number;
  /** Maximum announcement length in characters. Default: 240. */
  maxMessageLength?: number;
  /** Identical observations needed to confirm a change. Default: 2. */
  confirmations?: number;
  /** Testing hook for deterministic timestamps. */
  now?: () => number;
}

interface ScopeState {
  confirmed: SettlementPublicSnapshot | null;
  pending: SettlementPublicSnapshot | null;
  pendingCount: number;
}

const DEFAULT_MAX_HISTORY = 10;
const DEFAULT_MAX_MESSAGE_LENGTH = 240;
const DEFAULT_CONFIRMATIONS = 2;

export function settlementScope(snapshot: {
  network: string;
  roundId: string;
}): string {
  return `${snapshot.network}::${snapshot.roundId}`;
}

export function normalizeSettlementSnapshot(
  snapshot: SettlementPublicSnapshot,
): SettlementPublicSnapshot {
  return {
    network: snapshot.network,
    roundId: snapshot.roundId,
    phase: snapshot.phase,
    bidderCount: Math.max(0, Math.trunc(snapshot.bidderCount)),
    revealedCount: Math.max(0, Math.trunc(snapshot.revealedCount)),
    winner: snapshot.winner ? String(snapshot.winner) : null,
    winningValue: snapshot.winningValue != null ? String(snapshot.winningValue) : null,
  };
}

function publicKey(snapshot: SettlementPublicSnapshot): string {
  return JSON.stringify([
    snapshot.network,
    snapshot.roundId,
    snapshot.phase,
    snapshot.bidderCount,
    snapshot.revealedCount,
    snapshot.winner,
    snapshot.winningValue,
  ]);
}

function shortAddress(address: string): string {
  if (address.length <= 12) return address;
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

function resultSentence(snapshot: SettlementPublicSnapshot): string {
  let text = `${snapshot.revealedCount}/${snapshot.bidderCount} bids revealed.`;
  if (snapshot.winner) text += ` Winner ${shortAddress(snapshot.winner)}.`;
  if (snapshot.winningValue != null) text += ` Winning value ${snapshot.winningValue}.`;
  return text;
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

function buildMessage(
  next: SettlementPublicSnapshot,
  previous: SettlementPublicSnapshot | null,
  reason: SettlementAnnouncementReason,
  maxLength: number,
): string {
  const head =
    reason === "change" && previous
      ? `Round #${next.roundId} on ${next.network} changed from ${previous.phase} to ${next.phase}.`
      : reason === "round-change"
        ? `Round changed to #${next.roundId} on ${next.network}: ${next.phase}.`
        : `Round #${next.roundId} on ${next.network}: ${next.phase}.`;

  let text = `${head} ${resultSentence(next)}`;
  if (previous && reason === "change") {
    const nextWinnerChanged = next.winner !== previous.winner;
    const nextValueChanged = next.winningValue !== previous.winningValue;
    // Re-state the public result only when it changed.
    if (nextWinnerChanged || nextValueChanged) {
      const extra: string[] = [];
      if (next.winner) extra.push(`Winner ${shortAddress(next.winner)}.`);
      if (next.winningValue != null) extra.push(`Winning value ${next.winningValue}.`);
      if (extra.length > 0) text = `${text} ${extra.join(" ")}`;
    }
  }
  return truncate(text, maxLength);
}

export class SettlementTransitionModel {
  readonly #maxHistory: number;
  readonly #maxMessageLength: number;
  readonly #confirmations: number;
  readonly #now: () => number;
  readonly #scopes = new Map<string, ScopeState>();
  readonly #listeners = new Set<(state: SettlementTransitionState) => void>();
  #state: SettlementTransitionState;
  #nextId = 1;

  constructor(options: SettlementTransitionOptions = {}) {
    this.#maxHistory = Math.max(1, options.maxHistory ?? DEFAULT_MAX_HISTORY);
    this.#maxMessageLength = Math.max(
      16,
      options.maxMessageLength ?? DEFAULT_MAX_MESSAGE_LENGTH,
    );
    this.#confirmations = Math.max(1, options.confirmations ?? DEFAULT_CONFIRMATIONS);
    this.#now = options.now ?? (() => Date.now());
    this.#state = {
      activeScope: null,
      current: null,
      pending: null,
      history: [],
      liveMessage: "",
      paused: false,
    };
  }

  getState(): SettlementTransitionState {
    return this.#state;
  }

  subscribe(listener: (state: SettlementTransitionState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  pause(): void {
    if (this.#state.paused) return;
    this.#setState({ paused: true, liveMessage: "" });
  }

  resume(): void {
    if (!this.#state.paused) return;
    this.#setState({ paused: false, liveMessage: "Announcements resumed." });
  }

  /**
   * Feed one public snapshot. Returns the new announcement when one is emitted,
   * otherwise null. Duplicate refreshes and unconfirmed bursts return null.
   */
  observe(input: SettlementPublicSnapshot): SettlementAnnouncement | null {
    const snapshot = normalizeSettlementSnapshot(input);
    const scope = settlementScope(snapshot);
    let entry = this.#scopes.get(scope);
    if (!entry) {
      entry = { confirmed: null, pending: null, pendingCount: 0 };
      this.#scopes.set(scope, entry);
    }

    // Switching rounds (or first load) always announces the new scope baseline.
    if (scope !== this.#state.activeScope) {
      const reason: SettlementAnnouncementReason =
        this.#state.activeScope === null ? "initial" : "round-change";
      entry.confirmed = snapshot;
      entry.pending = null;
      entry.pendingCount = 0;
      return this.#emit(snapshot, scope, reason, null);
    }

    const confirmed = entry.confirmed;
    if (!confirmed) {
      entry.confirmed = snapshot;
      entry.pending = null;
      entry.pendingCount = 0;
      return this.#emit(snapshot, scope, "initial", null);
    }

    const incomingKey = publicKey(snapshot);
    if (incomingKey === publicKey(confirmed)) {
      // Duplicate refresh: clear any unconfirmed pending candidate.
      if (entry.pending) {
        entry.pending = null;
        entry.pendingCount = 0;
        this.#setState({ pending: null });
      }
      return null;
    }

    if (entry.pending && publicKey(entry.pending) === incomingKey) {
      entry.pendingCount += 1;
    } else {
      entry.pending = snapshot;
      entry.pendingCount = 1;
    }

    if (entry.pendingCount < this.#confirmations) {
      this.#setState({ pending: snapshot });
      return null;
    }

    const previous = confirmed;
    entry.confirmed = snapshot;
    entry.pending = null;
    entry.pendingCount = 0;
    return this.#emit(snapshot, scope, "change", previous);
  }

  #emit(
    snapshot: SettlementPublicSnapshot,
    scope: string,
    reason: SettlementAnnouncementReason,
    previous: SettlementPublicSnapshot | null,
  ): SettlementAnnouncement {
    const message = buildMessage(
      snapshot,
      previous,
      reason,
      this.#maxMessageLength,
    );
    const announcement: SettlementAnnouncement = {
      id: this.#nextId++,
      at: this.#now(),
      scope,
      network: snapshot.network,
      roundId: snapshot.roundId,
      phase: snapshot.phase,
      reason,
      message,
    };
    const history = [announcement, ...this.#state.history].slice(
      0,
      this.#maxHistory,
    );
    this.#setState({
      activeScope: scope,
      current: snapshot,
      pending: null,
      history,
      liveMessage: this.#state.paused ? "" : message,
    });
    return announcement;
  }

  #setState(patch: Partial<SettlementTransitionState>): void {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) listener(this.#state);
  }
}

export function createSettlementTransitionModel(
  options?: SettlementTransitionOptions,
): SettlementTransitionModel {
  return new SettlementTransitionModel(options);
}
