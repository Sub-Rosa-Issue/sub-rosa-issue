import { normalizeError, publicErrorMessage } from "@sub-rosa/logging/errors";
// Copyright (c) 2026 Sub Rosa contributors
import { createLogger, type Logger } from '@sub-rosa/logging';
const diagnostics = createLogger("services.keeper.src.status-server");
import http from "node:http";

import type { DrandClient } from "@sub-rosa/tlock";
import { resolveTimeContext, systemClock, systemScheduler, systemTime } from "@sub-rosa/time";

import type { PartialTimeContext } from "@sub-rosa/time";

import {
  buildQueueBacklogSummary,
  type KeeperQueue,
  type QueueBacklogSummary,
} from "./queue.js";
import type { StatusReader } from "./status.js";
import { buildKeeperStatus, type BuildStatusSource } from "./status.js";

export interface StatusServerConfig {
  logger?: Logger;
  host?: string;
  port?: number;
  contractId: string;
  network: string;
  reader: StatusReader;
  drand: DrandClient;
  storeRounds?: () => import("./store.js").WatchedRound[];
  /** Optional read-only store source used when storeRounds is omitted. */
  store?: Pick<import("./store.js").KeeperStore, "listRounds">;
  /** Optional live queue used for the read-only backlog summary. */
  queue?: KeeperQueue;
  settleIndicator?: (roundId: bigint) => import("./status.js").SettlementIndicator;
  /** Typed settlement-guard refusal for a round, if the guard held it back. */
  guardSkip?: (roundId: bigint) => import("./settlement-guard.js").GuardSkipRecord | null;
  epochMs?: number;
  /** Injectable wall clock. Default: systemClock. */
  time?: PartialTimeContext;
}

interface RouteSource extends BuildStatusSource {
  readBacklog?: (collectedAt: string) => QueueBacklogSummary | undefined;
}

const AVAILABLE_ENDPOINTS = [
  "GET /status",
  "GET /status/backlog",
  "GET /status/rounds/:id",
  "GET /healthz",
  "GET /status/health",
];

interface Route {
  method: string;
  pattern: RegExp;
  handler: (
    url: URL,
    body: unknown,
  ) => Promise<{ status: number; body: unknown }>;
}

/**
 * Headers on every keeper status response, including errors.
 * JSON content type, no-store, nosniff, and frame denial (X-Frame-Options
 * plus CSP frame-ancestors). There is no separate production header adapter:
 * these values are fixed so a proxy cannot weaken them by omission.
 */
export const KEEPER_STATUS_RESPONSE_HEADERS = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "frame-ancestors 'none'",
} as const;

const JSON_CONTENT = KEEPER_STATUS_RESPONSE_HEADERS;

function send(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body, bigintReplacer, 2);
  res.writeHead(
    status,
    extraHeaders ? { ...JSON_CONTENT, ...extraHeaders } : JSON_CONTENT,
  );
  res.end(payload);
}

export function bigintReplacer(_k: string, v: unknown): unknown {
  return typeof v === "bigint" ? v.toString() : v;
}

// Health endpoints are intentionally lightweight: the deeper /status endpoint
// performs per-round on-chain reads, but /healthz must always be cheap enough
// to serve as a liveness probe without hammering RPC.
function makeRoutes(src: RouteSource): Route[] {
  const baseSource = () => ({
    reader: src.reader,
    drand: src.drand,
    storeRounds: src.storeRounds,
    contractId: src.contractId,
    network: src.network,
    epochMs: src.epochMs,
    settleIndicator: src.settleIndicator,
    guardSkip: src.guardSkip,
    time: src.time,
  });

  return [
    {
      method: "GET",
      pattern: /^\/status\/?$/,
      handler: async () => {
        const body = await buildKeeperStatus(baseSource());
        return { status: 200, body };
      },
    },
    {
      method: "GET",
      pattern: /^\/status\/backlog\/?$/,
      handler: async () => {
        const { clock } = resolveTimeContext(systemTime, src.time);
        const collectedAt = clock.toISOString();
        try {
          const summary = src.readBacklog?.(collectedAt);
          if (!summary) {
            return {
              status: 503,
              body: { available: false, error: "queue backlog unavailable" },
            };
          }
          return {
            status: 200,
            body: {
              available: true,
              counts: summary.counts,
              retryBuckets: summary.retryBuckets,
              collectedAt: summary.collectedAt,
            },
          };
        } catch (e) {
          (src.logger ?? diagnostics).error(
            "queue-backlog-unavailable",
            "queue backlog unavailable:",
            { error: normalizeError(e) },
          );
          return {
            status: 503,
            body: { available: false, error: "queue backlog unavailable" },
          };
        }
      },
    },
    {
      method: "GET",
      pattern: /^\/status\/rounds\/(\d+)\/?$/,
      handler: async (url) => {
        const match = new RegExp(/^\/status\/rounds\/(\d+)\/?$/).exec(url.pathname);
        const roundId = match ? BigInt(match[1]) : null;
        if (roundId == null || roundId < 0n) {
          return {
            status: 400,
            body: { error: "invalid round id" },
          };
        }
        const full = await buildKeeperStatus(baseSource());
        const round = full.rounds.find((r) => r.roundId === roundId.toString());
        if (!round) {
          return {
            status: 404,
            body: {
              error: "round not tracked",
              roundId: roundId.toString(),
              roundIds: full.rounds.map((r) => r.roundId),
            },
          };
        }
        return { status: 200, body: round };
      },
    },
    {
      method: "GET",
      pattern: /^\/status\/health\/?$/,
      handler: async () => {
        const full = await buildKeeperStatus(baseSource());
        return { status: 200, body: { health: full.health, now: full.now } };
      },
    },
    {
      method: "GET",
      pattern: /^\/$/,
      handler: async () => {
        return {
          status: 200,
          body: {
            service: "sub-rosa-keeper-status",
            endpoints: AVAILABLE_ENDPOINTS,
          },
        };
      },
    },
  ];
}

function healthzHandler(
  src: BuildStatusSource,
): (url: URL) => Promise<{ status: number; body: unknown }> {
  const { clock } = resolveTimeContext(systemTime, src.time);
  return async () => {
    try {
      const info = await src.drand.chain().info();
      await src.reader.getRound(0n);
      return {
        status: 200,
        body: {
          ok: true,
          drand: {
            genesisTime: info.genesis_time,
            period: info.period,
          },
          contractId: src.contractId,
          network: src.network,
          now: clock.toISOString(),
        },
      };
    } catch (e) {
      const detail = normalizeError(e).message;
      (src.logger ?? diagnostics).error("keeper-healthz-health-check-failed", "[keeper-healthz] health check failed:", { "detail_0": detail });
      return {
        status: 503,
        body: {
          ok: false,
          reason: "health check failed",
          now: clock.toISOString(),
        },
      };
    }
  };
}

export function createStatusHandler(config: StatusServerConfig): http.RequestListener {
  const host = config.host ?? process.env.KEEPER_STATUS_HOST ?? "127.0.0.1";
  const port = config.port ?? Number(process.env.KEEPER_STATUS_PORT ?? "8090");
  const storeRounds =
    config.storeRounds ?? (config.store ? () => config.store!.listRounds() : undefined);

  const source: RouteSource = {
    logger: config.logger,
    reader: config.reader,
    drand: config.drand,
    storeRounds:
      storeRounds ??
      (() => {
        throw new Error("keeper store unavailable");
      }),
    contractId: config.contractId,
    network: config.network,
    settleIndicator: config.settleIndicator,
    guardSkip: config.guardSkip,
    epochMs: config.epochMs ?? systemClock.nowMs(),
    time: config.time,
    readBacklog: (collectedAt) => {
      if (config.queue) {
        return config.queue.getBacklogSummary({
          contractId: config.contractId,
          network: config.network,
          collectedAt,
        });
      }
      if (!storeRounds) return undefined;
      return buildQueueBacklogSummary({
        rounds: storeRounds(),
        contractId: config.contractId,
        network: config.network,
        collectedAt,
      });
    },
  };

  const dynamic = makeRoutes(source);
  const fastHealth = healthzHandler(source);

  return (req, res) => {
    try {
      const baseHost = req.headers.host ?? `${host}:${port}`;
      const url = new URL(req.url ?? "/", `http://${baseHost}`);

      if (req.method !== "GET") {
        req.resume?.();
        send(
          res,
          405,
          {
            error: "method not allowed",
            method: req.method ?? "UNKNOWN",
            allow: ["GET"],
            available: AVAILABLE_ENDPOINTS,
          },
          { allow: "GET" },
        );
        return;
      }

      if (url.pathname === "/healthz") {
        void fastHealth(url).then((r) => send(res, r.status, r.body));
        return;
      }

      const match = dynamic.find(
        (r) => r.method === req.method && r.pattern.test(url.pathname),
      );
      if (!match) {
        send(res, 404, {
          error: "not found",
          path: url.pathname,
          available: AVAILABLE_ENDPOINTS,
        });
        return;
      }

      readJson(req)
        .then((body) => match.handler(url, body))
        .then((r) => send(res, r.status, r.body))
        .catch((e) => {
          (config.logger ?? diagnostics).error("request-failed", normalizeError(e));
          send(res, 500, { error: publicErrorMessage(e) });
        });
    } catch (e) {
      (config.logger ?? diagnostics).error("request-failed", normalizeError(e));
      send(res, 500, { error: publicErrorMessage(e) });
    }
  };
}

export function createStatusServer(config: StatusServerConfig): http.Server {
  const host = config.host ?? process.env.KEEPER_STATUS_HOST ?? "127.0.0.1";
  const port = config.port ?? Number(process.env.KEEPER_STATUS_PORT ?? "8090");
  const server = http.createServer(createStatusHandler(config));

  // Stash socket hints so tests / callers can probe the bound address server-side
  server.once("listening", () => {
    const addr = server.address();
    if (addr && typeof addr === "object") {
      process.stdout.write(`[status-api] listening on http://${addr.address}:${addr.port}\n`);
    }
  });

  server.listen(port, host);
  return server;
}

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (req.method === "GET" || req.method === "HEAD") {
      resolve(undefined);
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      if (raw.length === 0) return resolve(undefined);
      try {
        resolve(JSON.parse(raw.toString("utf8")));
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

export interface StatusServerHandle {
  server: http.Server;
  close: () => Promise<void>;
}

export function withGracefulShutdown(server: http.Server, signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"]): StatusServerHandle {
  let stopping = false;
  const onSig = () => {
    if (stopping) return;
    stopping = true;
    server.close(() => process.exit(0));
    systemScheduler.setTimeout(() => process.exit(1), 5000);
  };
  for (const sig of signals) process.on(sig, onSig);

  return {
    server,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}
