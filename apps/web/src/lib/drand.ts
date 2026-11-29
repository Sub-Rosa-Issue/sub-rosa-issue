// Copyright (c) 2026 Sub Rosa contributors
//
// Browser Drand client bound to the same resolved endpoint that the production
// CSP allows. The default `quicknet()` client always contacts api.drand.sh, so
// every browser timelock path must go through this helper instead.

import { quicknet, type DrandClient } from "@sub-rosa/tlock";

import { publicEnv } from "./config";
import { resolveBrowserEndpoints } from "./csp";

export type { DrandClient };

export function browserDrandClient(
  env: Record<string, string | undefined> = publicEnv(),
): DrandClient {
  return quicknet(resolveBrowserEndpoints(env).drandUrl);
}
