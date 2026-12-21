// Copyright (c) 2026 Sub Rosa contributors
import { motion, useReducedMotion } from "framer-motion";
import { useEffect, useMemo, useState } from "react";
import { useDashboardData } from "../hooks/useDashboardData";
import { LOGO_SRC } from "../lib/chain";
import {
  RoundStatusCard,
  KeeperStatusCard,
  BidderProgressCard,
  SettlementCard,
  DashboardEmptyState,
  DashboardErrorState,
} from "../components/dashboard";
import { parseDashboardSelection, serializeDashboardSelection } from "../dashboard/selection";
import { clearRecentRounds, readRecentRounds, rememberRecentRound } from "../dashboard/recent-rounds";
import type { DashboardSection, PublicRoundSelection, RecentRoundContext } from "../dashboard/types";
import { configuredNetworkPassphrase, publicEnv } from "../lib/config";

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
  const env = publicEnv();
  const configuredNetwork = configuredNetworkPassphrase(env);
  const configuredContract = env.VITE_CONTRACT_ID?.trim();
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const onHash = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const parsed = useMemo(
    () => parseDashboardSelection(hash, configuredNetwork, configuredContract),
    [hash, configuredNetwork, configuredContract],
  );
  const malformed = hash.includes("?") && parsed === null;
  const selection = parsed ? {
    roundId: parsed.roundId,
    network: parsed.network,
    contractId: parsed.contractId,
  } : undefined;
  const { data, loading, error, stale, refetch, snapshot, unavailable } =
    useDashboardData(selection);
  const scopeNetwork = parsed?.network ?? configuredNetwork;
  const scopeContract = parsed?.contractId ?? configuredContract ?? "";
  const [recent, setRecent] = useState<RecentRoundContext[]>(() =>
    typeof window !== "undefined" ? readRecentRounds(window.localStorage, scopeNetwork, scopeContract) : [],
  );

  useEffect(() => {
    setRecent(readRecentRounds(window.localStorage, scopeNetwork, scopeContract));
  }, [scopeNetwork, scopeContract, hash]);

  useEffect(() => {
    if (!parsed || unavailable || !data) return;
    if (data.meta.roundId !== parsed.roundId) return;
    const section = parsed.section ?? "round-status";
    const available: DashboardSection[] =
      data.round.status === "Settled" || data.round.status === "Voided"
        ? ["round-status", "keeper-status", "bidder-progress", "settlement"]
        : ["round-status", "keeper-status", "bidder-progress"];
    const safeSection = available.includes(section) ? section : "round-status";
    const context: RecentRoundContext = {
      roundId: parsed.roundId,
      section: safeSection,
      ...(parsed.focus ? { focus: parsed.focus } : {}),
    };
    setRecent(rememberRecentRound(window.localStorage, parsed.network, parsed.contractId, context));
  }, [parsed, data, unavailable]);

  useEffect(() => {
    if (!parsed || !data || unavailable) return;
    const section = parsed.section ?? "round-status";
    const available = section !== "settlement" ||
      data.round.status === "Settled" || data.round.status === "Voided";
    const target = available
      ? parsed.focus ?? section
      : "round-status";
    const element = document.getElementById(target);
    if (element) element.focus();
  }, [parsed, data, unavailable]);

  function navigateSelection(selection: PublicRoundSelection) {
    window.location.hash = serializeDashboardSelection(selection);
  }

  function clearHistory() {
    clearRecentRounds(window.localStorage, scopeNetwork, scopeContract);
    setRecent([]);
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
          {recent.length > 0 && (
            <nav className="dashboard-recent-rounds" aria-label="Recent rounds">
              {recent.map((item) => (
                <button
                  key={item.roundId}
                  type="button"
                  className="secondary-action compact"
                  onClick={() => navigateSelection({
                    roundId: item.roundId,
                    network: scopeNetwork,
                    contractId: scopeContract,
                    section: item.section,
                    ...(item.focus ? { focus: item.focus } : {}),
                  })}
                  aria-label={`Open recent round ${item.roundId}`}
                >
                  Round {item.roundId}
                </button>
              ))}
              <button type="button" className="secondary-action compact" onClick={clearHistory}>
                Clear history
              </button>
            </nav>
          )}
          <button
            type="button"
            className="secondary-action compact"
            onClick={refetch}
            disabled={loading}
          >
            {loading ? "Refreshing..." : "Refresh"}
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

      {stale && data && <StaleBanner fetchedAt={data.meta.fetchedAt} />}

      {malformed ? (
        <DashboardErrorState
          error="Malformed dashboard link. Use a positive round ID, supported network, and contract."
          onRetry={() => window.location.hash = "#/dashboard"}
        />
      ) : unavailable ? (
        <DashboardEmptyState />
      ) : loading && !data ? (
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
            <div id="round-status" tabIndex={-1}>
              <RoundStatusCard data={data} snapshot={snapshot!} />
            </div>
            <div id="settlement" tabIndex={-1}>
              <SettlementCard data={data} />
            </div>
          </div>
          <div className="dashboard-column">
            <div id="keeper-status" tabIndex={-1}>
              <KeeperStatusCard data={data} snapshot={snapshot!} />
            </div>
            <div id="bidder-progress" tabIndex={-1}>
              <BidderProgressCard data={data} />
            </div>
          </div>
        </motion.div>
      )}
      </main>
    </div>
  );
}
