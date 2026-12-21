// Copyright (c) 2026 Sub Rosa contributors
import { motion, useReducedMotion } from "framer-motion";
import {
  useDashboardData,
  type DashboardRefreshMode,
} from "../hooks/useDashboardData";
import { LOGO_SRC } from "../lib/chain";
import {
  RoundStatusCard,
  KeeperStatusCard,
  BidderProgressCard,
  SettlementCard,
  DashboardEmptyState,
  DashboardErrorState,
} from "../components/dashboard";

function formatRefreshTime(iso: string | null): string {
  if (!iso) return "Never";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "Unknown";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "short",
    timeStyle: "medium",
  }).format(parsed);
}

function RefreshControls({
  refreshMode,
  setRefreshMode,
  refetch,
  loading,
  lastSuccessfulRefreshAt,
}: {
  refreshMode: DashboardRefreshMode;
  setRefreshMode: (mode: DashboardRefreshMode) => void;
  refetch: () => void;
  loading: boolean;
  lastSuccessfulRefreshAt: string | null;
}) {
  return (
    <div className="dashboard-refresh-bar">
      <div
        className="dashboard-refresh-modes"
        role="group"
        aria-label="Dashboard refresh mode"
      >
        <button
          type="button"
          className="secondary-action compact"
          aria-pressed={refreshMode === "auto"}
          onClick={() => setRefreshMode("auto")}
        >
          Auto refresh
        </button>
        <button
          type="button"
          className="secondary-action compact"
          aria-pressed={refreshMode !== "auto"}
          onClick={() => setRefreshMode("manual")}
        >
          Low bandwidth
        </button>
      </div>
      <button
        type="button"
        className="secondary-action compact"
        onClick={refetch}
        aria-busy={loading}
      >
        {loading ? "Refreshing…" : "Update now"}
      </button>
      <span className="dashboard-last-refresh" role="status" aria-live="polite">
        Last successful refresh:{" "}
        <time dateTime={lastSuccessfulRefreshAt ?? undefined}>
          {formatRefreshTime(lastSuccessfulRefreshAt)}
        </time>
      </span>
    </div>
  );
}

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

export function DashboardPage({ goHome }: { goHome: () => void }) {
  const reduce = useReducedMotion();
  const {
    data,
    loading,
    error,
    stale,
    refetch,
    snapshot,
    refreshMode,
    setRefreshMode,
    lastSuccessfulRefreshAt,
  } = useDashboardData();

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

      <RefreshControls
        refreshMode={refreshMode}
        setRefreshMode={setRefreshMode}
        refetch={refetch}
        loading={loading}
        lastSuccessfulRefreshAt={lastSuccessfulRefreshAt}
      />

      {stale && data && <StaleBanner fetchedAt={data.meta.fetchedAt} />}

      {loading && !data ? (
        <LoadingState />
      ) : !data ? (
        error ? (
          <DashboardErrorState error={error} onRetry={refetch} />
        ) : (
          <DashboardEmptyState />
        )
      ) : (
        <>
          {error && <DashboardErrorState error={error} onRetry={refetch} />}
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
        </>
      )}
      </main>
    </div>
  );
}
