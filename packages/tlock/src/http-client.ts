// Copyright (c) 2026 Sub Rosa contributors
// HTTP client with content-type validation for Drand responses.
//
// This replaces drand-client's `quicknetClient()` so we can reject non-JSON
// responses before parsing, but it keeps the original client's pinned chain
// verification parameters so `chain().info()` still confirms the chain hash and
// public key instead of trusting whatever the endpoint returns.

import {
  Chain,
  ChainClient,
  ChainOptions,
  ChainVerificationParams,
  defaultChainOptions,
  RandomnessBeacon,
  HttpCachingChain,
} from "drand-client";
import { systemClock } from "@sub-rosa/time";

const JSON_CONTENT_TYPE = "application/json";

/**
 * Fixed message for an unexpected Drand media type. It is intentionally static:
 * it never echoes the received content type, any response header, the raw body,
 * or the request URL.
 */
export const UNEXPECTED_MEDIA_TYPE_ERROR = "Unexpected Drand response content type";

/**
 * Raised when a Drand endpoint answers with a content type we do not parse.
 * A dedicated error keeps the diagnostic stable and free of untrusted values.
 */
export class DrandMediaTypeError extends Error {
  readonly code = "DRAND_UNEXPECTED_MEDIA_TYPE";

  constructor() {
    super(UNEXPECTED_MEDIA_TYPE_ERROR);
    this.name = "DrandMediaTypeError";
  }
}

export interface HttpOptions {
  userAgent?: string;
  headers?: Record<string, string>;
}

export const defaultHttpOptions: HttpOptions = {
  userAgent: `sub-rosa-tlock/0.1.0`,
};

function mediaTypeOf(contentType: string): string {
  return contentType.split(";", 1)[0].trim().toLowerCase();
}

export function validateContentType(contentType: string | null): void {
  if (contentType === null || contentType === undefined) {
    throw new DrandMediaTypeError();
  }
  if (mediaTypeOf(contentType) !== JSON_CONTENT_TYPE) {
    throw new DrandMediaTypeError();
  }
}

export interface ValidatingHttpOptions extends HttpOptions {
  validateContentType?: (contentType: string | null) => void;
}

export class ValidatingHttpChainClient implements ChainClient {
  public readonly options: ChainOptions;

  constructor(
    private readonly chainInstance: Chain,
    options: ChainOptions = defaultChainOptions,
    private readonly httpOptions: ValidatingHttpOptions = defaultHttpOptions,
  ) {
    this.options = options;
  }

  async get(roundNumber: number): Promise<RandomnessBeacon> {
    const url = this.withCachingParams(`${this.chainInstance.baseUrl}/public/${roundNumber}`);
    return await this.jsonOrError(url);
  }

  async latest(): Promise<RandomnessBeacon> {
    const url = this.withCachingParams(`${this.chainInstance.baseUrl}/public/latest`);
    return await this.jsonOrError(url);
  }

  chain(): Chain {
    return this.chainInstance;
  }

  private withCachingParams(url: string): string {
    if (this.options.noCache) {
      return `${url}?${systemClock.nowMs()}`;
    }
    return url;
  }

  private async jsonOrError(url: string): Promise<RandomnessBeacon> {
    const headers = { ...this.httpOptions.headers };
    if (this.httpOptions.userAgent) {
      headers["User-Agent"] = this.httpOptions.userAgent;
    }

    const response = await fetch(url, { headers });
    if (!response.ok) {
      // Deliberately omit the URL and response headers from the message.
      throw new Error(`Unexpected Drand HTTP response status ${response.status}`);
    }

    const validator = this.httpOptions.validateContentType ?? validateContentType;
    try {
      validator(response.headers.get("content-type"));
    } catch (e) {
      // Drop the unread body before surfacing the fixed media-type error.
      void response.body?.cancel().catch(() => undefined);
      throw e;
    }

    return (await response.json()) as RandomnessBeacon;
  }
}

const QUICKNET_CHAIN_URL =
  "https://api.drand.sh/52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971";

/**
 * Pinned chain verification parameters, identical to the ones drand-client's
 * `quicknetClient()` installs. With these, `chain().info()` rejects any endpoint
 * that reports a different chain hash or public key.
 */
export const QUICKNET_CHAIN_VERIFICATION: ChainVerificationParams = {
  chainHash: "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971",
  publicKey:
    "83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a",
};

/**
 * Resolve options, always retaining the pinned chain verification parameters
 * unless the caller explicitly supplies their own.
 */
function withPinnedChainVerification(options?: ChainOptions): ChainOptions {
  return {
    ...defaultChainOptions,
    ...options,
    chainVerificationParams: options?.chainVerificationParams ?? QUICKNET_CHAIN_VERIFICATION,
  };
}

export function createValidatingQuicknetClient(options?: ChainOptions): ChainClient {
  const resolved = withPinnedChainVerification(options);
  const chain = new HttpCachingChain(QUICKNET_CHAIN_URL, resolved);
  return new ValidatingHttpChainClient(chain, resolved);
}
