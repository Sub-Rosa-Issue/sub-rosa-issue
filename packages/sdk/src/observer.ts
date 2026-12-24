// Read-only transaction progress observer. It accepts a public transaction
// reference and an injectable status transport, then polls until the
// transaction reaches a terminal result, the timeout expires, or the caller
// cancels. It never signs, submits, or resubmits a transaction.

import { SubRosaClientConfigError } from "./errors.js";

const DEFAULT_INTERVAL_MS = 1_500;
const DEFAULT_TIMEOUT_MS = 60_000;

export type TransactionPublicPhase = "pending" | "success" | "failed" | "absent";

/** Public reference for a previously submitted transaction. */
export interface PublicTransactionReference {
  readonly hash: string;
  readonly networkPassphrase?: string;
  readonly contractId?: string;
}

/** One read-only observation of a transaction. */
export interface TransactionStatusSnapshot {
  readonly phase: TransactionPublicPhase;
  readonly hash: string;
  readonly ledger?: number;
  readonly detail?: string;
}

/**
 * Injectable status transport. Implementations must only read status. They
 * must not sign or submit anything.
 */
export type TransactionStatusTransport = (
  reference: PublicTransactionReference,
) => Promise<TransactionStatusSnapshot | null | undefined>;

export interface TransactionProgressObserverOptions {
  reference: PublicTransactionReference;
  transport: TransactionStatusTransport;
  /** Delay between polls in ms. Default: 1500. */
  intervalMs?: number;
  /** Upper bound for the whole observation in ms. Default: 60000. */
  timeoutMs?: number;
  /** Cancels the observation when aborted. */
  signal?: AbortSignal;
  /** Called only when the observed status changes (duplicates are dropped). */
  onProgress?: (snapshot: TransactionStatusSnapshot) => void;
  /** @internal Testing hooks. */
  _sleep?: (ms: number) => Promise<void>;
  _now?: () => number;
}

export type TransactionProgressOutcome =
  | {
      readonly outcome: "terminal";
      readonly phase: "success" | "failed";
      readonly reference: PublicTransactionReference;
      readonly lastSnapshot: TransactionStatusSnapshot;
      readonly elapsedMs: number;
    }
  | {
      readonly outcome: "timeout";
      readonly reference: PublicTransactionReference;
      readonly lastSnapshot: TransactionStatusSnapshot | null;
      readonly lastError: string | null;
      readonly elapsedMs: number;
    }
  | {
      readonly outcome: "cancelled";
      readonly reference: PublicTransactionReference;
      readonly lastSnapshot: TransactionStatusSnapshot | null;
      readonly elapsedMs: number;
    };

function isValidDelay(value: number): boolean {
  return Number.isFinite(value) && value >= 1;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

function snapshotKey(snapshot: TransactionStatusSnapshot): string {
  return `${snapshot.phase}|${snapshot.ledger ?? ""}|${snapshot.detail ?? ""}`;
}

export class TransactionProgressObserver {
  readonly reference: PublicTransactionReference;
  readonly #transport: TransactionStatusTransport;
  readonly #intervalMs: number;
  readonly #timeoutMs: number;
  readonly #signal?: AbortSignal;
  readonly #onProgress?: (snapshot: TransactionStatusSnapshot) => void;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  #cancelled = false;

  constructor(options: TransactionProgressObserverOptions) {
    if (!options || typeof options !== "object") {
      throw new SubRosaClientConfigError("observer options are required");
    }
    const { reference, transport } = options;
    if (!reference || typeof reference.hash !== "string" || !reference.hash.trim()) {
      throw new SubRosaClientConfigError(
        "a public transaction reference with a non-empty hash is required",
      );
    }
    if (typeof transport !== "function") {
      throw new SubRosaClientConfigError("a status transport function is required");
    }
    const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    if (!isValidDelay(intervalMs)) {
      throw new SubRosaClientConfigError(
        `intervalMs must be a finite number at least 1, got ${intervalMs}`,
      );
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!isValidDelay(timeoutMs)) {
      throw new SubRosaClientConfigError(
        `timeoutMs must be a finite number at least 1, got ${timeoutMs}`,
      );
    }
    this.reference = Object.freeze({ ...reference, hash: reference.hash.trim() });
    this.#transport = transport;
    this.#intervalMs = intervalMs;
    this.#timeoutMs = timeoutMs;
    this.#signal = options.signal;
    this.#onProgress = options.onProgress;
    this.#now = options._now ?? (() => Date.now());
    this.#sleep =
      options._sleep ??
      ((ms: number) => defaultSleep(ms, this.#signal));
  }

  /** Stop the observation. A later `observe()` resolves as `cancelled`. */
  cancel(): void {
    this.#cancelled = true;
  }

  async observe(): Promise<TransactionProgressOutcome> {
    const startedAt = this.#now();
    const deadline = startedAt + this.#timeoutMs;
    let lastSnapshot: TransactionStatusSnapshot | null = null;
    let lastNotifiedKey: string | null = null;
    let lastError: string | null = null;

    const elapsed = () => Math.max(0, this.#now() - startedAt);
    const isCancelled = () => this.#cancelled || Boolean(this.#signal?.aborted);

    while (true) {
      if (isCancelled()) {
        return {
          outcome: "cancelled",
          reference: this.reference,
          lastSnapshot,
          elapsedMs: elapsed(),
        };
      }

      try {
        const raw = await this.#transport(this.reference);
        const snapshot: TransactionStatusSnapshot = raw
          ? { ...raw, hash: this.reference.hash }
          : { phase: "absent", hash: this.reference.hash };
        lastSnapshot = snapshot;
        lastError = null;

        const key = snapshotKey(snapshot);
        if (key !== lastNotifiedKey) {
          lastNotifiedKey = key;
          this.#onProgress?.(snapshot);
        }

        if (snapshot.phase === "success" || snapshot.phase === "failed") {
          return {
            outcome: "terminal",
            phase: snapshot.phase,
            reference: this.reference,
            lastSnapshot: snapshot,
            elapsedMs: elapsed(),
          };
        }
      } catch (error) {
        // A failing status transport is treated as a temporary read problem.
        // It is retried until the bounded timeout expires.
        lastError = error instanceof Error ? error.message : String(error);
      }

      if (isCancelled()) {
        return {
          outcome: "cancelled",
          reference: this.reference,
          lastSnapshot,
          elapsedMs: elapsed(),
        };
      }

      const remaining = deadline - this.#now();
      if (remaining <= 0) {
        return {
          outcome: "timeout",
          reference: this.reference,
          lastSnapshot,
          lastError,
          elapsedMs: elapsed(),
        };
      }

      await this.#sleep(Math.min(this.#intervalMs, remaining));
    }
  }
}

export function createTransactionProgressObserver(
  options: TransactionProgressObserverOptions,
): TransactionProgressObserver {
  return new TransactionProgressObserver(options);
}

/** Convenience helper for a one-shot observation. */
export function observeTransactionProgress(
  options: TransactionProgressObserverOptions,
): Promise<TransactionProgressOutcome> {
  return new TransactionProgressObserver(options).observe();
}
