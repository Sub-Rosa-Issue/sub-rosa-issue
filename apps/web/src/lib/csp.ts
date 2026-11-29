// Copyright (c) 2026 Sub Rosa contributors
//
// Single source of truth for the endpoints the browser clients contact. The Vite
// production build builds `connect-src` from this module, and the browser clients
// (RPC, dashboard, Drand) resolve their URLs from the same object so the policy
// cannot allow one host while a client contacts another.

export const DEFAULT_RPC_URL = "https://soroban-testnet.stellar.org";
export const DEFAULT_DRAND_URL = "https://api.drand.sh";

/** Keys whose origin is allowed by the production `connect-src` policy. */
export const CONNECT_ORIGIN_KEYS = [
  "VITE_RPC_URL",
  "VITE_KEEPER_URL",
  "VITE_APPRAISAL_URL",
  "VITE_DRAND_URL",
  "VITE_DASHBOARD_ENDPOINT",
] as const;

export type ConnectOriginKey = (typeof CONNECT_ORIGIN_KEYS)[number];

export interface BrowserEndpoints {
  /** Soroban RPC endpoint used by the SDK/passkey clients. */
  rpcUrl: string;
  /** Drand API base URL; `quicknet()` appends the Quicknet chain path. */
  drandUrl: string;
  /** Optional keeper status API origin. */
  keeperUrl?: string;
  /** Optional x402 appraisal API origin. */
  appraisalUrl?: string;
  /** Optional dashboard JSON endpoint. */
  dashboardUrl?: string;
}

function endpointUrl(key: ConnectOriginKey, raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${key} must be a valid absolute HTTP(S) URL for production CSP.`);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${key} must use http:// or https:// for production CSP.`);
  }
  if (url.username || url.password) {
    throw new Error(`${key} must not contain credentials for production CSP.`);
  }
  if (url.hostname.includes("*")) {
    throw new Error(`${key} must not use a wildcard origin in production CSP.`);
  }

  return value;
}

/**
 * Resolve every endpoint exactly as the production browser clients read it.
 * Callers pass `import.meta.env` in the app and a loaded env object in the Vite
 * build; both paths therefore share validation and defaults.
 */
export function resolveBrowserEndpoints(
  env: Record<string, string | undefined>,
): BrowserEndpoints {
  return {
    rpcUrl: endpointUrl("VITE_RPC_URL", env.VITE_RPC_URL) ?? DEFAULT_RPC_URL,
    drandUrl: endpointUrl("VITE_DRAND_URL", env.VITE_DRAND_URL) ?? DEFAULT_DRAND_URL,
    keeperUrl: endpointUrl("VITE_KEEPER_URL", env.VITE_KEEPER_URL),
    appraisalUrl: endpointUrl("VITE_APPRAISAL_URL", env.VITE_APPRAISAL_URL),
    dashboardUrl: endpointUrl("VITE_DASHBOARD_ENDPOINT", env.VITE_DASHBOARD_ENDPOINT),
  };
}

/** Origins for the configured endpoints, deduplicated in policy order. */
export function connectOrigins(env: Record<string, string | undefined>): string[] {
  const endpoints = resolveBrowserEndpoints(env);
  const values: Record<ConnectOriginKey, string | undefined> = {
    VITE_RPC_URL: endpoints.rpcUrl,
    VITE_KEEPER_URL: endpoints.keeperUrl,
    VITE_APPRAISAL_URL: endpoints.appraisalUrl,
    VITE_DRAND_URL: endpoints.drandUrl,
    VITE_DASHBOARD_ENDPOINT: endpoints.dashboardUrl,
  };

  const origins = new Set<string>();
  for (const key of CONNECT_ORIGIN_KEYS) {
    const value = values[key];
    if (!value) continue;
    origins.add(new URL(value).origin);
  }
  return [...origins];
}

/** Content of the production `connect-src` directive. */
export function productionConnectSrc(
  env: Record<string, string | undefined>,
): string {
  return ["'self'", ...connectOrigins(env)].join(" ");
}
