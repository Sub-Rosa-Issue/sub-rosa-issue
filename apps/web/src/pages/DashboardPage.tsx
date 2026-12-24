// Copyright (c) 2026 Sub Rosa contributors
import { useMemo, useRef, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import {
  buildDashboardSnapshot,
  buildDashboardSummary,
  dashboardSummaryKey,
  serializeDashboardSummary,
  serializeDashboardSummaryForDownload,
  type DashboardSummary,
} from "../dashboard/snapshot";
import {
  DashboardSnapshotImportError,
  readDashboardSnapshotFile,
} from "../dashboard/snapshot-import";
import type { DashboardData } from "../dashboard/types";
import { isStale, useDashboardData } from "../hooks/useDashboardData";
import { useTime } from "../lib/time";
import { LOGO_SRC } from "../lib/chain";
import { formatAge } from "../lib/format";
import {
  RoundStatusCard,
  KeeperStatusCard,
  BidderProgressCard,
  SettlementCard,
  DashboardEmptyState,
  DashboardErrorState,
  FreshnessBreakdown,
} from "../components/dashboard";

function BannerIcon() {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="8" x2="12" y2="12" />
      <line x1="12" y1="16" x2="12.01" y2="16" />
    </svg>
  );
}

/** When the displayed data was fetched, both relative and absolute. */
function DataAge({ fetchedAt, ageMs }: { fetchedAt: string; ageMs: number | null }) {
  if (ageMs === null) return <span>Data age unknown.</span>;
  const formatted = new Intl.DateTimeFormat(undefined, {
    dateStyle: "short",
    timeStyle: "short",
  }).format(Date.parse(fetchedAt));
  return (
    <span>
      {`Last fetched ${formatAge(ageMs)} (${formatted}).`}
    </span>
  );
}

function StaleBanner({ fetchedAt, ageMs }: { fetchedAt: string; ageMs: number | null }) {
  return (
    <div className="dashboard-stale-banner">
      <BannerIcon />
      <span>Data may be stale.</span>
      <DataAge fetchedAt={fetchedAt} ageMs={ageMs} />
    </div>
  );
}

function OutageBanner({
  fetchedAt,
  ageMs,
  retrying,
  onRetry,
}: {
  fetchedAt: string;
  ageMs: number | null;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="dashboard-stale-banner">
      <BannerIcon />
      {/* Only the fixed message is an alert, so the ticking age is not re-announced. */}
      <span role="alert">Refresh failed. Showing the last successful data.</span>
      <DataAge fetchedAt={fetchedAt} ageMs={ageMs} />
      <button type="button" className="secondary-action compact" onClick={onRetry}>
        {retrying ? "Retrying..." : "Retry now"}
      </button>
    </div>
  );
}

function LoadingState() {
  return (
    <div className="dashboard-loading-state">
      <div className="dashboard-spinner" />
      <p>Loading dashboard...</p>
    </div>
  );
}

function formatRecordedAt(value: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return value;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "short",
    timeStyle: "short",
  }).format(parsed);
}

function RecordedSnapshotBanner({ recordedAt }: { recordedAt: string }) {
  return (
    <div className="dashboard-recorded-banner" role="status">
      <strong>Recorded snapshot</strong>
      <span>
        Live data is hidden. Showing data recorded at{" "}
        {formatRecordedAt(recordedAt)}.
      </span>
    </div>
  );
}

function SnapshotImportErrorBanner({
  error,
}: {
  error: DashboardSnapshotImportError;
}) {
  return (
    <div className="dashboard-import-error" role="alert">
      <strong>Could not inspect snapshot</strong>
      <p>{error.message}</p>
      {error.issues.length > 0 && (
        <ul>
          {error.issues.map((issue) => (
            <li key={issue}>{issue}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function DashboardSummaryPreview({
  summary,
  json,
  onDownload,
}: {
  summary: DashboardSummary;
  json: string;
  onDownload: () => void;
}) {
  return (
    <section className="dashboard-summary" aria-labelledby="dashboard-summary-title">
      <div className="dashboard-summary-header">
        <div>
          <h2 id="dashboard-summary-title">Privacy-preserving summary</h2>
          <p>Public counts and freshness only; addresses, bids and errors are omitted.</p>
        </div>
        <span className={`dashboard-source dashboard-source-${summary.source}`}>
          {summary.source}
        </span>
      </div>
      <pre className="dashboard-summary-preview">{json}</pre>
      <button type="button" className="secondary-action" onClick={onDownload}>
        Download JSON
      </button>
    </section>
  );
}

export function DashboardPage({ goHome }: { goHome: () => void }) {
  const reduce = useReducedMotion();
  const live = useDashboardData();
  const { refetch } = live;
  const { clock } = useTime();
  // A recorded snapshot only replaces what this page shows. The live hook keeps
  // running, so its cross-tab polling lease is unaffected.
  const [recorded, setRecorded] = useState<DashboardData | null>(null);
  const inspecting = recorded !== null;
  const recordedSnapshot = useMemo(
    () =>
      recorded &&
      // Projected from the recorded status alone: the live drand clock must not
      // turn sealed data into revealed data.
      buildDashboardSnapshot(
        recorded,
        false,
        isStale(recorded.meta.fetchedAt, clock.nowMs()),
        null,
      ),
    [recorded, clock],
  );
  const data = recorded ?? live.data;
  const loading = !inspecting && live.loading;
  const error = inspecting ? null : live.error;
  const snapshot = recordedSnapshot ?? live.snapshot;
  const freshness = inspecting ? null : live.freshness;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<DashboardSnapshotImportError | null>(
    null,
  );

  async function onSnapshotFile(file: File | undefined): Promise<void> {
    if (!file) return;
    setImportError(null);
    setImporting(true);
    try {
      setRecorded(await readDashboardSnapshotFile(file));
    } catch (e) {
      setImportError(
        e instanceof DashboardSnapshotImportError
          ? e
          : new DashboardSnapshotImportError(
              "invalid_json",
              "Could not read the selected dashboard snapshot",
            ),
      );
    } finally {
      setImporting(false);
    }
  }

  const summary = useMemo(
    () => live.data && !live.error && !inspecting
        ? buildDashboardSummary(live.data, live.source, live.stale)
        : null,
    [live.data, live.error, live.source, live.stale, inspecting],
  );
  const summaryJson = useMemo(
    () => summary ? serializeDashboardSummary(summary) : null,
    [summary],
  );
  const summaryRef = useRef<DashboardSummary | null>(summary);
  summaryRef.current = summary;

  const downloadSummary = () => {
    const current = summaryRef.current;
    if (!current) return;
    const json = serializeDashboardSummaryForDownload(
      current,
      dashboardSummaryKey(current),
    );
    if (!json) return;

    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `sub-rosa-round-${current.round.id}-summary.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const transition = reduce
    ? { duration: 0 }
    : { duration: 0.5, ease: [0.22, 1, 0.36, 1] as [number, number, number, number] };

  return (
    <div className="dashboard-page">
      <motion.nav
        className="dashboard-nav"
        initial={{ opacity: 0, y: -16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
      >
        <button type="button" className="brand-link" onClick={goHome}>
          <img src={LOGO_SRC} alt="" />
          <span>Sub Rosa</span>
        </button>
        <div className="dashboard-nav-actions">
          <input
            ref={fileInputRef}
            className="dashboard-file-input"
            type="file"
            accept=".json,application/json"
            aria-label="Saved dashboard snapshot JSON file"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              void onSnapshotFile(file);
            }}
          />
          {inspecting ? (
            <button
              type="button"
              className="secondary-action compact"
              onClick={() => {
                setRecorded(null);
                setImportError(null);
              }}
            >
              Exit snapshot
            </button>
          ) : (
            <button
              type="button"
              className="secondary-action compact"
              onClick={() => fileInputRef.current?.click()}
              disabled={importing}
            >
              {importing ? "Reading..." : "Inspect snapshot"}
            </button>
          )}
          <button
            type="button"
            className="secondary-action compact"
            onClick={refetch}
            disabled={loading || inspecting}
          >
            {loading ? "Refreshing..." : inspecting ? "Live hidden" : "Refresh"}
          </button>
          <button type="button" className="secondary-action compact" onClick={goHome}>
            Back to home
          </button>
        </div>
      </motion.nav>

      <main id="main-content" tabIndex={-1}>
      <motion.header
        className="dashboard-header"
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={transition}
      >
        <h1>Monitoring Dashboard</h1>
        <p>Real-time keeper actions and settlement status</p>
      </motion.header>

      {recorded && <RecordedSnapshotBanner recordedAt={recorded.meta.fetchedAt} />}
      {importError && <SnapshotImportErrorBanner error={importError} />}
      {!inspecting && data && error ? (
        <OutageBanner
          fetchedAt={data.meta.fetchedAt}
          ageMs={live.ageMs}
          retrying={loading}
          onRetry={refetch}
        />
      ) : !inspecting && data && live.stale ? (
        <StaleBanner fetchedAt={data.meta.fetchedAt} ageMs={live.ageMs} />
      ) : null}

      {summary && summaryJson && (
        <DashboardSummaryPreview
          summary={summary}
          json={summaryJson}
          onDownload={downloadSummary}
        />
      )}

      {!data && error ? (
        <DashboardErrorState error={error} retrying={loading} onRetry={refetch} />
      ) : !data && loading ? (
        <LoadingState />
      ) : !data ? (
        <DashboardEmptyState />
      ) : (
        <>
          {freshness && <FreshnessBreakdown freshness={freshness} />}
          <motion.div
            className="dashboard-grid"
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ ...transition, delay: 0.1 }}
          >
            <div className="dashboard-column">
              <RoundStatusCard data={data} snapshot={snapshot!} />
              <SettlementCard data={data} />
            </div>
            <div className="dashboard-column">
              <KeeperStatusCard data={data} snapshot={snapshot!} />
              <BidderProgressCard key={inspecting ? "recorded" : "live"} data={data} />
            </div>
          </motion.div>
        </>
      )}
      </main>
    </div>
  );
}
