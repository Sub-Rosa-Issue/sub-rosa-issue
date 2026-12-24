// Copyright (c) 2026 Sub Rosa contributors
import type {
  DashboardFreshness,
  FreshnessSection,
  FreshnessSource,
  FreshnessState,
} from "../../dashboard/freshness";
import { formatFreshnessAge } from "../../dashboard/freshness";

function sourceLabel(source: FreshnessSource): string {
  return source === "fixture" ? "Fixture" : "Live";
}

function stateLabel(state: FreshnessState): string {
  if (state === "fresh") return "Fresh";
  if (state === "stale") return "Stale";
  return "Unknown";
}

function formatObservedAt(iso: string | null): string {
  if (!iso) return "Unknown";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "Unknown";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "short",
    timeStyle: "medium",
  }).format(ms);
}

function FreshnessRow({ section }: { section: FreshnessSection }) {
  return (
    <tr className={`dashboard-freshness-row ${section.state}`}>
      <th scope="row">{section.label}</th>
      <td>
        {section.observedAt ? (
          <time dateTime={section.observedAt}>
            {formatObservedAt(section.observedAt)}
          </time>
        ) : (
          <span>Unknown</span>
        )}
      </td>
      <td>{formatFreshnessAge(section.ageMs, section.future)}</td>
      <td>{sourceLabel(section.source)}</td>
      <td>
        <span className={`dashboard-freshness-indicator ${section.state}`}>
          {stateLabel(section.state)}
        </span>
      </td>
    </tr>
  );
}

export function FreshnessBreakdown({
  freshness,
}: {
  freshness: DashboardFreshness;
}) {
  const overallSource =
    freshness.source === "fixture" ? "Fixture data" : "Live data";

  return (
    <section
      className="dashboard-freshness"
      aria-labelledby="dashboard-freshness-heading"
    >
      <header className="dashboard-freshness-header">
        <h2 id="dashboard-freshness-heading">Data freshness</h2>
        <span className={`dashboard-freshness-source ${freshness.source}`}>
          {overallSource}
        </span>
      </header>
      <div className="dashboard-freshness-table-wrapper">
        <table
          className="dashboard-freshness-table"
          aria-labelledby="dashboard-freshness-heading"
        >
          <thead>
            <tr>
              <th scope="col">Section</th>
              <th scope="col">Last observed</th>
              <th scope="col">Age</th>
              <th scope="col">Source</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {freshness.sections.map((section) => (
              <FreshnessRow key={section.key} section={section} />
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
