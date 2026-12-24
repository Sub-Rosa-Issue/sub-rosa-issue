// Copyright (c) 2026 Sub Rosa contributors
import { useMemo, useState } from "react";
import type { DemoTrace } from "../demo/trace";
import {
  compareDemoTraces,
  DemoTraceFixtureError,
  readDemoTraceFixtureFile,
  type TraceDifference,
  type TraceDifferenceGroup,
} from "../demo/trace-compare";

type Slot = "left" | "right";

const GROUP_LABELS: Record<TraceDifferenceGroup, string> = {
  timing: "Timing",
  missing: "Missing events",
  outcome: "Outcome",
};

const GROUP_ORDER: TraceDifferenceGroup[] = ["timing", "missing", "outcome"];

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.length === 0 ? "[]" : value.map(formatValue).join(", ");
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.phase === "string") {
      const label = typeof record.label === "string" ? `: ${record.label}` : "";
      return `${record.phase}${label}`;
    }
    return JSON.stringify(value);
  }
  return String(value);
}

function TracePicker({
  slot,
  trace,
  error,
  onLoaded,
  onError,
}: {
  slot: Slot;
  trace: DemoTrace | null;
  error: DemoTraceFixtureError | null;
  onLoaded: (trace: DemoTrace) => void;
  onError: (error: DemoTraceFixtureError) => void;
}) {
  const [fileName, setFileName] = useState<string | null>(null);

  async function onFile(file: File | undefined) {
    if (!file) return;
    setFileName(file.name);
    try {
      onLoaded(await readDemoTraceFixtureFile(file));
    } catch (e) {
      onError(
        e instanceof DemoTraceFixtureError
          ? e
          : new DemoTraceFixtureError(
              "invalid_json",
              "Could not read the selected trace fixture",
            ),
      );
    }
  }

  return (
    <div className={`trace-compare-picker ${error ? "has-error" : ""}`}>
      <label>
        <span>{slot === "left" ? "Trace A" : "Trace B"}</span>
        <input
          type="file"
          accept=".json,application/json"
          aria-label={`${slot === "left" ? "Trace A" : "Trace B"} JSON fixture`}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            void onFile(file);
          }}
        />
      </label>
      {fileName && <p className="trace-compare-file">{fileName}</p>}
      {trace && (
        <dl className="trace-compare-meta">
          <div>
            <dt>Round</dt>
            <dd>{trace.meta.roundId}</dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>{trace.meta.roundStatus}</dd>
          </div>
          <div>
            <dt>Recorded</dt>
            <dd>{trace.meta.recordedAt}</dd>
          </div>
        </dl>
      )}
      {error && (
        <div className="trace-compare-error" role="alert">
          <strong>{error.message}</strong>
          {error.issues.length > 0 && (
            <ul>
              {error.issues.map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function DifferenceRow({ difference }: { difference: TraceDifference }) {
  return (
    <li className="trace-compare-difference">
      <div>
        <code>{difference.path}</code>
        <span className={`trace-compare-code ${difference.group}`}>
          {difference.code}
        </span>
      </div>
      <p>{difference.message}</p>
      <div className="trace-compare-values">
        <span>
          <small>Trace A</small>
          {formatValue(difference.left)}
        </span>
        <span>
          <small>Trace B</small>
          {formatValue(difference.right)}
        </span>
      </div>
    </li>
  );
}

export function TraceComparePanel() {
  const [left, setLeft] = useState<DemoTrace | null>(null);
  const [right, setRight] = useState<DemoTrace | null>(null);
  const [leftError, setLeftError] = useState<DemoTraceFixtureError | null>(null);
  const [rightError, setRightError] = useState<DemoTraceFixtureError | null>(null);
  const [activeGroup, setActiveGroup] = useState<TraceDifferenceGroup>("timing");

  const comparison = useMemo(
    () => (left && right ? compareDemoTraces(left, right) : null),
    [left, right],
  );

  const load = (slot: Slot, trace: DemoTrace) => {
    if (slot === "left") {
      setLeft(trace);
      setLeftError(null);
    } else {
      setRight(trace);
      setRightError(null);
    }
  };

  const fail = (slot: Slot, error: DemoTraceFixtureError) => {
    if (slot === "left") {
      setLeft(null);
      setLeftError(error);
    } else {
      setRight(null);
      setRightError(error);
    }
  };

  return (
    <section className="trace-compare">
      <header className="panel-head">
        <h1>Compare demo traces</h1>
        <p>
          Load two saved public traces. Both files are validated and compared in
          this browser; nothing is uploaded.
        </p>
      </header>

      <div className="trace-compare-pickers">
        <TracePicker
          slot="left"
          trace={left}
          error={leftError}
          onLoaded={(trace) => load("left", trace)}
          onError={(error) => fail("left", error)}
        />
        <TracePicker
          slot="right"
          trace={right}
          error={rightError}
          onLoaded={(trace) => load("right", trace)}
          onError={(error) => fail("right", error)}
        />
      </div>

      {!comparison ? (
        <p className="trace-compare-hint">
          Choose a valid trace for both slots to see timing, missing-event, and
          outcome differences.
        </p>
      ) : comparison.equal ? (
        <div className="trace-compare-equal" role="status">
          <strong>Traces match</strong>
          <span>
            {comparison.alignedLifecycle.length} lifecycle events aligned with no
            differences.
          </span>
        </div>
      ) : (
        <>
          <div className="trace-compare-summary" role="status">
            <strong>Differences found</strong>
            <span>
              {comparison.summary.timing} timing · {comparison.summary.missing}{" "}
              missing · {comparison.summary.outcome} outcome
            </span>
          </div>

          <nav className="trace-compare-tabs" role="tablist" aria-label="Difference groups">
            {GROUP_ORDER.map((group) => (
              <button
                key={group}
                type="button"
                role="tab"
                aria-selected={activeGroup === group}
                className={activeGroup === group ? "active" : ""}
                onClick={() => setActiveGroup(group)}
              >
                {GROUP_LABELS[group]} ({comparison.summary[group]})
              </button>
            ))}
          </nav>

          <div role="tabpanel" className="trace-compare-panel">
            {comparison.groups[activeGroup].length === 0 ? (
              <p className="trace-compare-hint">
                No {GROUP_LABELS[activeGroup].toLowerCase()} differences.
              </p>
            ) : (
              <ul className="trace-compare-differences">
                {comparison.groups[activeGroup].map((difference, index) => (
                  <DifferenceRow
                    key={`${difference.path}-${difference.code}-${index}`}
                    difference={difference}
                  />
                ))}
              </ul>
            )}

            {activeGroup === "timing" && (
              <div className="trace-compare-alignment">
                <h2>Aligned lifecycle</h2>
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Phase</th>
                      <th scope="col">Occurrence</th>
                      <th scope="col">Trace A</th>
                      <th scope="col">Trace B</th>
                    </tr>
                  </thead>
                  <tbody>
                    {comparison.alignedLifecycle.map((event) => (
                      <tr key={`${event.phase}-${event.occurrence}`}>
                        <td>{event.phase}</td>
                        <td>{event.occurrence + 1}</td>
                        <td>{event.leftIndex === null ? "—" : event.leftIndex + 1}</td>
                        <td>{event.rightIndex === null ? "—" : event.rightIndex + 1}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
