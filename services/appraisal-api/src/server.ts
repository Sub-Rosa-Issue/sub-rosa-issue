// Copyright (c) 2026 Sub Rosa contributors
import { createLogger } from "@sub-rosa/logging";
const diagnostics = createLogger("appraisal-api.server");
import { normalizeError, publicErrorMessage } from "@sub-rosa/logging/errors";
// x402-gated appraisal API.
//
// `POST /appraise` is payment-protected. An agent that calls it without payment
// gets HTTP 402 with the payment requirements (token, amount, payTo). It then
// signs a Soroban auth entry authorizing a USDC (SEP-41) transfer and retries
// with an `X-PAYMENT` header. This server is its OWN facilitator: it verifies
// the signed payment and settles it on-chain over Soroban RPC (the facilitator
// account sponsors the fee and submits) — no external relayer, no mock. Only
// after settlement succeeds does the agent receive the appraisal.

import http from "node:http";

import { x402Facilitator } from "@x402/core/facilitator";
import {
  x402HTTPResourceServer,
  x402ResourceServer,
  type FacilitatorClient,
  type HTTPAdapter,
  type HTTPRequestContext,
  type HTTPResponseInstructions,
  type RoutesConfig,
} from "@x402/core/server";
import type {
  PaymentPayload,
  PaymentRequirements,
  SupportedResponse,
} from "@x402/core/types";
import {
  convertToTokenAmount,
  createEd25519Signer,
  DEFAULT_TOKEN_DECIMALS,
} from "@x402/stellar";
import { ExactStellarScheme as FacilitatorStellarScheme } from "@x402/stellar/exact/facilitator";
import { ExactStellarScheme as ServerStellarScheme } from "@x402/stellar/exact/server";

import { appraise, AppraisalInputError, buildAppraisalQuote, MAX_APPRAISAL_BODY_BYTES, parseAppraisalRequest } from "./appraisal.js";
import { takeAppraisalRequestBody } from "./body-limit.js";
import type { AppraisalServerConfig } from "./config.js";
import {
  APPRAISAL_MEDIA_TYPE,
  appraisalUnsupportedMediaTypeBody,
  isAppraisalJsonContentType,
} from "./content-type.js";
import {
  appraisalQuoteRateKey,
  createMemoryQuoteRateLimiter,
  DEVELOPMENT_QUOTE_RATE_LIMIT,
  type QuoteRateLimitDecision,
  type QuoteRateLimiter,
} from "./quote-rate-limit.js";
import {
  APPRAISAL_REQUEST_ID_HEADER,
  readInboundAppraisalRequestId,
  resolveAppraisalRequestId,
} from "./request-id.js";

const APPRAISE_ROUTE = "POST /appraise";

/** Non-cacheable security headers applied to appraisal quotes and paid responses. */
export const APPRAISAL_RESPONSE_SECURITY_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    "cache-control": "no-store",
    pragma: "no-cache",
    expires: "0",
    "x-content-type-options": "nosniff",
  });

/**
 * Merge response headers with mandatory non-cacheable security headers.
 * Case-insensitively prevents upstream headers from re-enabling response caching.
 */
export function withNonCacheableHeaders(
  headers: Record<string, string> = {},
): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    normalized[key.toLowerCase()] = value;
  }
  return {
    ...normalized,
    ...APPRAISAL_RESPONSE_SECURITY_HEADERS,
  };
}

export interface AppraisalServerOptions {
  /** Optional custom facilitator client (used by deterministic unit tests). */
  facilitatorClient?: FacilitatorClient;
  /** Optional wall-clock override returning Unix seconds. */
  nowSeconds?: () => number;
  /**
   * Quote-creation limiter. Defaults to the bounded in-memory development
   * adapter. Production should pass a shared-store implementation of
   * {@link QuoteRateLimiter}.
   */
  quoteRateLimiter?: QuoteRateLimiter;
  /** Client key for the quote limiter. Defaults to the socket address. */
  quoteRateKey?: (req: http.IncomingMessage) => string;
  /** Optional request-id generator (defaults to `randomUUID`). */
  generateRequestId?: () => string;
  /** Optional logger override (used by deterministic unit tests). */
  logger?: ReturnType<typeof createLogger>;
  /** Trust `X-Forwarded-For` when deriving the default quote rate-limit key. */
  trustedProxyIps?: readonly string[];
}

/** Format a standards-compliant `Retry-After` delay-seconds header value. */
export function formatRetryAfterSeconds(
  retryAfterMs: number,
  fallbackMs: number = DEVELOPMENT_QUOTE_RATE_LIMIT.windowMs,
): string {
  const safeMs = Number.isFinite(retryAfterMs) ? retryAfterMs : fallbackMs;
  return String(Math.max(1, Math.ceil(safeMs / 1000)));
}

/** Minimal HTTPAdapter over a Node request + already-read body. */
function makeAdapter(
  req: http.IncomingMessage,
  url: URL,
  parsedBody: unknown,
): HTTPAdapter {
  return {
    getHeader: (name) => {
      const v = req.headers[name.toLowerCase()];
      return Array.isArray(v) ? v[0] : v;
    },
    getMethod: () => req.method ?? "GET",
    getPath: () => url.pathname,
    getUrl: () => url.toString(),
    getAcceptHeader: () => (req.headers["accept"] as string) ?? "",
    getUserAgent: () => (req.headers["user-agent"] as string) ?? "",
    getQueryParams: () => Object.fromEntries(url.searchParams.entries()),
    getQueryParam: (name) => url.searchParams.get(name) ?? undefined,
    getBody: () => parsedBody,
  };
}

function withRequestIdHeaders(
  requestId: string,
  headers: Record<string, string> = {},
): Record<string, string> {
  return {
    ...withNonCacheableHeaders(headers),
    [APPRAISAL_REQUEST_ID_HEADER]: requestId,
  };
}

function send(
  res: http.ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: unknown,
  requestId: string,
) {
  const payload =
    typeof body === "string" ? body : JSON.stringify(body ?? {}, null, 2);
  res.writeHead(status, {
    "content-type": "application/json",
    ...withRequestIdHeaders(requestId, headers),
  });
  res.end(payload);
}

function writeInstructions(
  res: http.ServerResponse,
  i: HTTPResponseInstructions,
  requestId: string,
) {
  const body =
    i.isHtml || typeof i.body === "string"
      ? (i.body as string)
      : JSON.stringify(i.body ?? {}, null, 2);
  res.writeHead(i.status, {
    "content-type": i.isHtml ? "text/html" : "application/json",
    ...withRequestIdHeaders(requestId, i.headers),
  });
  res.end(body ?? "");
}

/** Build (and initialize) the x402-gated appraisal HTTP server. */
export async function buildAppraisalServer(
  config: AppraisalServerConfig,
  options: AppraisalServerOptions = {},
): Promise<http.Server> {
  const rpcConfig = config.rpcUrl ? { url: config.rpcUrl } : undefined;

  const facilitatorClient: FacilitatorClient =
    options.facilitatorClient ??
    (() => {
      // In-process facilitator: verifies + settles on-chain (sponsors fees, submits).
      const facilitatorSigner = createEd25519Signer(config.facilitatorSecret, config.network);
      const facilitator = new x402Facilitator().register(
        config.network,
        new FacilitatorStellarScheme([facilitatorSigner], { rpcConfig }),
      );
      // x402Facilitator already exposes verify/settle/getSupported; adapt the
      // synchronous getSupported() to the async FacilitatorClient contract so we can
      // wire it straight into the resource server with no HTTP hop.
      return {
        verify: (payload, requirements) => facilitator.verify(payload, requirements),
        settle: (payload, requirements) => facilitator.settle(payload, requirements),
        getSupported: async (): Promise<SupportedResponse> =>
          facilitator.getSupported() as unknown as SupportedResponse,
      };
    })();

  // Resource server: builds payment requirements and orchestrates verify/settle.
  const serverScheme = new ServerStellarScheme().registerMoneyParser(async (amount) => ({
    amount: convertToTokenAmount(String(amount), DEFAULT_TOKEN_DECIMALS),
    asset: config.asset,
    extra: {},
  }));
  const resourceServer = new x402ResourceServer(facilitatorClient).register(
    config.network,
    serverScheme,
  );

  const routes: RoutesConfig = {
    [APPRAISE_ROUTE]: {
      accepts: {
        scheme: "exact",
        payTo: config.payTo,
        price: config.price,
        network: config.network,
      },
      description: "Sub Rosa deterministic item appraisal (fair value + suggested max bid)",
      mimeType: "application/json",
      serviceName: "sub-rosa-appraisal",
    },
  };

  const httpServer = new x402HTTPResourceServer(resourceServer, routes);
  await httpServer.initialize();
  const quoteLimiter =
    options.quoteRateLimiter ?? createMemoryQuoteRateLimiter(DEVELOPMENT_QUOTE_RATE_LIMIT);
  const trustedProxyIps = options.trustedProxyIps ?? config.trustedProxyIps ?? [];
  const quoteRateKey =
    options.quoteRateKey ?? ((req) => appraisalQuoteRateKey(req, { trustedProxyIps }));
  const log = options.logger ?? diagnostics;

  return http.createServer(async (req, res) => {
    const requestId = resolveAppraisalRequestId(
      readInboundAppraisalRequestId(req.headers),
      options.generateRequestId,
    );
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const method = req.method ?? "GET";

      if (method === "GET" && url.pathname === "/healthz") {
        return send(res, 200, {}, { ok: true, service: "sub-rosa-appraisal" }, requestId);
      }
      if (method === "GET" && url.pathname === "/") {
        return send(res, 200, {}, {
          service: "sub-rosa-appraisal",
          pay: APPRAISE_ROUTE,
          asset: config.asset,
          price: config.price,
          network: config.network,
        }, requestId);
      }

      // Only JSON is accepted. Reject any other media type with a stable 415
      // before the body is read and before any payment offer is built.
      if (method === "POST" && url.pathname === "/appraise") {
        if (!isAppraisalJsonContentType(req.headers["content-type"])) {
          send(res, 415, { "accept-post": APPRAISAL_MEDIA_TYPE }, appraisalUnsupportedMediaTypeBody(), requestId);
          res.on("finish", () => req.destroy());
          return;
        }
      }

      const taken = await takeAppraisalRequestBody(req, MAX_APPRAISAL_BODY_BYTES);
      if ("status" in taken) {
        // Fail closed before JSON parsing and before any payment offer.
        send(res, taken.status, {}, taken.body, requestId);
        res.on("finish", () => req.destroy());
        return;
      }
      const rawBody = taken.raw;
      let parsedBody: unknown = undefined;
      if (rawBody.length > 0) {
        try {
          parsedBody = JSON.parse(rawBody.toString("utf8"));
        } catch {
          return send(res, 400, {}, { error: "invalid JSON body" }, requestId);
        }
      } else if (method === "POST" && url.pathname === "/appraise") {
        // Empty POST bodies are a stable 400 — never a 402, never a settlement.
        return send(res, 400, {}, { error: "Invalid appraisal request" }, requestId);
      }

      const adapter = makeAdapter(req, url, parsedBody);
      const ctx: HTTPRequestContext = {
        adapter,
        path: url.pathname,
        method,
        paymentHeader: adapter.getHeader("X-PAYMENT"),
      };

      const result = await httpServer.processHTTPRequest(ctx);

      if (result.type === "no-payment-required") {
        return send(res, 404, {}, { error: "not found" }, requestId);
      }
      if (result.type === "payment-error") {
        return writeInstructions(res, result.response, requestId);
      }

      // result.type === "payment-verified": funds are authorized but not yet
      // captured. Produce the resource; only settle on a valid request so a
      // malformed body never costs the caller. A rate-limited quote is not
      // built and the authorized payment is not settled.
      const nowMs = options.nowSeconds
        ? options.nowSeconds() * 1000
        : globalThis.Date.now();
      let quoteDecision: QuoteRateLimitDecision;
      try {
        quoteDecision = quoteLimiter.take(quoteRateKey(req), nowMs);
      } catch {
        quoteDecision = { allowed: false, retryAfterMs: DEVELOPMENT_QUOTE_RATE_LIMIT.windowMs };
      }
      if (!quoteDecision.allowed) {
        return send(
          res,
          429,
          { "retry-after": formatRetryAfterSeconds(quoteDecision.retryAfterMs) },
          { error: "appraisal quote rate limit exceeded" },
          requestId,
        );
      }

      let body: unknown;
      try {
        const nowSeconds = options.nowSeconds
          ? options.nowSeconds()
          : Math.floor(globalThis.Date.now() / 1000);
        body = {
          appraisal: appraise(parseAppraisalRequest(parsedBody)),
          quote: buildAppraisalQuote({
            asset: config.asset,
            price: config.price,
            destination: config.payTo,
            nowSeconds,
          }),
        };
      } catch (e) {
        if (e instanceof AppraisalInputError) {
          return send(res, 400, {}, { error: "Invalid appraisal request" }, requestId);
        }
        throw e;
      }

      const responseBody = Buffer.from(JSON.stringify(body));
      const settle = await httpServer.processSettlement(
        result.paymentPayload as PaymentPayload,
        result.paymentRequirements as PaymentRequirements,
        result.declaredExtensions,
        {
          request: ctx,
          responseBody,
          responseHeaders: withRequestIdHeaders(requestId),
        },
      );

      if (!settle.success) {
        return writeInstructions(res, settle.response, requestId);
      }
      return send(
        res,
        200,
        settle.headers,
        {
          ...(body as object),
          payment: {
            transaction: settle.transaction,
            network: settle.network,
            payer: settle.payer,
          },
        },
        requestId,
      );
    } catch (err) {
      log.error("request-failed", normalizeError(err), { requestId });
      send(res, 500, {}, { error: publicErrorMessage(err) }, requestId);
    }
  });
}
