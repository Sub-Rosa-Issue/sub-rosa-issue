// Copyright (c) 2026 Sub Rosa contributors
import { useRef, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { useDashboardData } from "../hooks/useDashboardData";
import {
  DashboardSnapshotImportError,
  readDashboardSnapshotFile,
} from "../dashboard/snapshot-import";
import { LOGO_SRC } from "../lib/chain";
import {
  RoundStatusCard,
  KeeperStatusCard,
  BidderProgressCard,
  SettlementCard,
  DashboardEmptyState,
  DashboardErrorState,
} from "../components/dashboard";

function StaleBanner({ fetchedAt }: { fetchedAt: string }) {
  const formatted = new Intl.DateTimeFormat(undefined, {
    dateStyle: "short",
    timeStyle: "short",
  }).format(Date.parse(fetchedAt));
  return (
    <div className="dashboard-stale-banner">
      <svg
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
      <span>
        Data may be stale. Last fetched:{" "}
        {formatted}
      </span>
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
        Live polling is paused. Showing data recorded at{" "}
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

export function DashboardPage({ goHome }: { goHome: () => void }) {
  const reduce = useReducedMotion();
  const {
    data,
    loading,
    error,
    stale,
    refetch,
    snapshot,
    source,
    recordedAt,
    importSnapshot,
    exitInspection,
  } = useDashboardData();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<DashboardSnapshotImportError | null>(
    null,
  );
  const inspecting = source === "recorded";

  async function onSnapshotFile(file: File | undefined): Promise<void> {
    if (!file) return;
    setImportError(null);
    setImporting(true);
    try {
      const recorded = await readDashboardSnapshotFile(file);
      importSnapshot(recorded);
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
              onClick={exitInspection}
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
            {loading ? "Refreshing..." : inspecting ? "Live paused" : "Refresh"}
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

      {inspecting && recordedAt && <RecordedSnapshotBanner recordedAt={recordedAt} />}
      {importError && <SnapshotImportErrorBanner error={importError} />}
      {!inspecting && stale && data && <StaleBanner fetchedAt={data.meta.fetchedAt} />}

      {loading && !data ? (
        <LoadingState />
      ) : error ? (
        <DashboardErrorState error={error} onRetry={refetch} />
      ) : !data ? (
        <DashboardEmptyState />
      ) : (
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
            <BidderProgressCard data={data} />
          </div>
        </motion.div>
      )}
      </main>
    </div>
  );
}
