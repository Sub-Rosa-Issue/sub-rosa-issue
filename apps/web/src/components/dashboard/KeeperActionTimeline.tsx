// Copyright (c) 2026 Sub Rosa contributors
import { useMemo, useRef, useState, type KeyboardEvent } from "react";

import { shortHash } from "../../lib/format";
import {
  buildKeeperTimeline,
  expandedKeys,
  filterKeeperTimeline,
  initialExpansion,
  nextFocusIndex,
  toggleExpansion,
  type KeeperActionGroup,
  type KeeperAttempt,
  type TimelineNavKey,
} from "../../dashboard/keeper-timeline";
import type { KeeperAction } from "../../dashboard/types";

const NAV_KEYS: readonly string[] = ["ArrowDown", "ArrowUp", "Home", "End"];

const STATUS_LABEL = {
  succeeded: "succeeded",
  recovered: "recovered after failure",
  failed: "failed",
} as const;

function formatTime(attempt: KeeperAttempt): string {
  if (attempt.timeKind === "invalid") return `time unavailable (${attempt.timestamp || "empty"})`;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "short",
    timeStyle: "medium",
  }).format(Date.parse(attempt.timestamp));
}

function AttemptRow({ attempt }: { attempt: KeeperAttempt }) {
  return (
    <li className={`keeper-timeline-attempt ${attempt.success ? "success" : "error"}`}>
      <span className="keeper-timeline-attempt-no">Attempt {attempt.attempt}</span>{" "}
      <strong>{attempt.success ? "succeeded" : "failed"}</strong>
      {" · "}
      <span className="dashboard-action-meta">{formatTime(attempt)}</span>
      {attempt.sameTimeAsPrevious && (
        <span className="dashboard-action-meta">
          {" · "}same timestamp as the previous attempt; order follows the recorded history
        </span>
      )}
      {" · "}
      {attempt.txHash ? (
        <code className="dashboard-tx-hash" title={attempt.txHash}>
          {shortHash(attempt.txHash, 6)}
        </code>
      ) : (
        <span className="dashboard-action-meta">no transaction hash recorded</span>
      )}
    </li>
  );
}

function GroupItem({
  group,
  expanded,
  index,
  onToggle,
  onKeyDown,
  setRef,
}: {
  group: KeeperActionGroup;
  expanded: boolean;
  index: number;
  onToggle: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>, index: number) => void;
  setRef: (index: number, element: HTMLButtonElement | null) => void;
}) {
  const panelId = `keeper-timeline-${index}-panel`;
  const failedNote =
    group.failedCount > 0
      ? ` · ${group.failedCount} failed ${group.failedCount === 1 ? "attempt" : "attempts"}`
      : "";
  return (
    <li className={`dashboard-action-item keeper-timeline-group ${group.status}`}>
      <div className="dashboard-action-content">
        <button
          type="button"
          className="keeper-timeline-toggle"
          aria-expanded={expanded}
          aria-controls={panelId}
          ref={(element) => setRef(index, element)}
          onClick={onToggle}
          onKeyDown={(event) => onKeyDown(event, index)}
        >
          <span className="dashboard-action-text">{group.action}</span>
          <span className="dashboard-action-meta">
            {STATUS_LABEL[group.status]} · {group.attempts.length}{" "}
            {group.attempts.length === 1 ? "attempt" : "attempts"}
            {failedNote}
          </span>
        </button>
        {expanded && (
          <ol id={panelId} className="keeper-timeline-attempts">
            {group.attempts.map((attempt) => (
              <AttemptRow key={attempt.id} attempt={attempt} />
            ))}
          </ol>
        )}
      </div>
    </li>
  );
}

/**
 * Searchable keeper action timeline. `roundKey` identifies the round being
 * shown: expansion is remembered per round and starts empty when it changes,
 * while it stays put as new entries arrive for the same round.
 */
export function KeeperActionTimeline({
  history,
  roundKey,
}: {
  history: readonly KeeperAction[];
  roundKey: string;
}) {
  const [query, setQuery] = useState("");
  const [failuresOnly, setFailuresOnly] = useState(false);
  const [expansion, setExpansion] = useState(() => initialExpansion(roundKey));
  const headerRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const groups = useMemo(() => buildKeeperTimeline(history), [history]);
  const visible = useMemo(
    () => filterKeeperTimeline(groups, { query, failuresOnly }),
    [groups, query, failuresOnly],
  );
  // Drop the old round's expansion as soon as the round changes, so returning to
  // a round later does not resurrect what was open before. Adjusting state while
  // rendering is React's supported way to reset state from a changed prop.
  if (expansion.roundKey !== roundKey) setExpansion(initialExpansion(roundKey));
  const open = expandedKeys(expansion, roundKey);

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (!NAV_KEYS.includes(event.key)) return;
    event.preventDefault();
    const next = nextFocusIndex(event.key as TimelineNavKey, index, visible.length);
    headerRefs.current[next]?.focus();
  }

  if (history.length === 0) return null;

  return (
    <div className="dashboard-action-history keeper-timeline">
      <h3>Action Timeline</h3>

      <div className="keeper-timeline-controls">
        <input
          type="search"
          aria-label="Search keeper actions"
          placeholder="Search action or tx hash"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <label>
          <input
            type="checkbox"
            checked={failuresOnly}
            onChange={(event) => setFailuresOnly(event.target.checked)}
          />{" "}
          Failures only
        </label>
      </div>

      <p role="status" className="dashboard-action-meta">
        Showing {visible.length} of {groups.length} action {groups.length === 1 ? "group" : "groups"}
      </p>

      {visible.length === 0 ? (
        <p className="dashboard-action-more">No actions match.</p>
      ) : (
        <ul className="dashboard-action-list">
          {visible.map((group, index) => (
            <GroupItem
              key={group.key}
              group={group}
              index={index}
              expanded={open.has(group.key)}
              onToggle={() => setExpansion((state) => toggleExpansion(state, roundKey, group.key))}
              onKeyDown={onKeyDown}
              setRef={(i, element) => {
                headerRefs.current[i] = element;
              }}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
