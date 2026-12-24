// SPDX-License-Identifier: MIT
import {
  getRoundContractError,
  SubRosaAssetValidationError,
  SubRosaClientConfigError,
  SubRosaDeploymentMismatchError,
  SubRosaEscrowConservationError,
  SubRosaManifestError,
  SubRosaMissingReturnValueError,
  SubRosaNetworkMismatchError,
  SubRosaPreflightError,
  SubRosaSessionMismatchError,
  SubRosaSubmitError,
  SubRosaTimeoutError,
  SubRosaTransactionError,
} from "./errors.js";

/** Stable public category for a formatted Sub Rosa error. */
export type PublicDiagnosticCategory =
  | "contract_error"
  | "preflight_error"
  | "transport_error"
  | "transaction_error"
  | "configuration_error"
  | "network_mismatch"
  | "malformed_response"
  | "unknown";

/** Safe, primitive context values only. */
export type PublicDiagnosticDetails = Readonly<
  Record<string, string | number | boolean | null>
>;

/**
 * Typed public diagnostic returned by {@link formatSubRosaError}.
 *
 * Serialization is allow-listed: only the fields declared here are written by
 * `JSON.stringify` / {@link serializeDiagnostic}. `cause` is non-enumerable so
 * the original error chain stays available to local callers while never
 * leaking raw requests, credentials, or RPC payloads into serialized output.
 */
export interface PublicDiagnostic {
  readonly category: PublicDiagnosticCategory;
  readonly code: string;
  readonly name: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly operation?: string;
  readonly contractErrorCode?: number;
  readonly contractErrorMessage?: string;
  readonly hash?: string;
  readonly status?: string;
  readonly field?: string;
  readonly fields?: readonly string[];
  readonly details?: PublicDiagnosticDetails;
  /** Local-only original error. Omitted from serialized diagnostics. */
  readonly cause?: unknown;
}

/** Plain, serialization-safe form of a {@link PublicDiagnostic}. */
export interface SerializedPublicDiagnostic {
  readonly category: PublicDiagnosticCategory;
  readonly code: string;
  readonly name: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly operation?: string;
  readonly contractErrorCode?: number;
  readonly contractErrorMessage?: string;
  readonly hash?: string;
  readonly status?: string;
  readonly field?: string;
  readonly fields?: readonly string[];
  readonly details?: PublicDiagnosticDetails;
}

const REDACTED = "[REDACTED]";

// Stellar secret seeds (S…), URL userinfo, auth headers, and common credential
// key/value pairs are always removed from diagnostic text.
const SECRET_SEED_RE = /\bS[A-Z2-7]{55}\b/g;
const URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const AUTH_HEADER_RE =
  /\b(authorization|proxy-authorization|x-api-key|api-key|cookie|set-cookie)\s*[:=]\s*("[^"]*"|'[^']*'|[^,;\s}]+)/gi;
const CREDENTIAL_PAIR_RE =
  /\b(secretKey|secret_key|secret|password|passwd|token|apiKey|api_key|accessToken|access_token|refreshToken|refresh_token|x-api-key)\b(\s*["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/gi;

/** Remove credentials and secret material from free-form diagnostic text. */
export function sanitizeDiagnosticText(input: string): string {
  return input
    .replace(SECRET_SEED_RE, REDACTED)
    .replace(URL_USERINFO_RE, `$1${REDACTED}@`)
    .replace(AUTH_SCHEME_RE, `$1 ${REDACTED}`)
    .replace(AUTH_HEADER_RE, `$1: ${REDACTED}`)
    .replace(CREDENTIAL_PAIR_RE, `$1$2${REDACTED}`);
}

function sanitizeDetails(
  details: Record<string, string | number | boolean | null | undefined>,
): PublicDiagnosticDetails {
  const clean: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(details)) {
    // Never copy raw request/credential containers.
    if (/secret|token|password|passwd|credential|authorization|request|headers?/i.test(key)) {
      continue;
    }
    if (typeof value === "string") {
      clean[key] = sanitizeDiagnosticText(value);
    } else if (
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    ) {
      clean[key] = value;
    }
  }
  return Object.freeze(clean);
}

function toScreamingSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toUpperCase();
}

interface DraftDiagnostic {
  readonly category: PublicDiagnosticCategory;
  readonly code: string;
  readonly name: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly operation?: string;
  readonly contractErrorCode?: number;
  readonly contractErrorMessage?: string;
  readonly hash?: string;
  readonly status?: string;
  readonly field?: string;
  readonly fields?: readonly string[];
  readonly details?: PublicDiagnosticDetails;
}

interface Classification {
  readonly draft: DraftDiagnostic;
  readonly priority: number;
}

function sanitizeFields(fields: readonly string[]): readonly string[] {
  return Object.freeze(fields.map((field) => sanitizeDiagnosticText(field)));
}

function textOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return String(error);
  } catch {
    return "Unknown error";
  }
}

function classifyOne(error: unknown): Classification {
  if (error instanceof SubRosaEscrowConservationError) {
    return {
      priority: 100,
      draft: {
        category: "contract_error",
        code: "CONTRACT_ESCROW_NOT_CONSERVED",
        name: error.name,
        message: error.message,
        retryable: false,
        operation: error.phase,
        contractErrorCode: 40,
        contractErrorMessage: "EscrowNotConserved",
        details: sanitizeDetails({
          roundId: error.roundId.toString(),
          phase: error.phase,
          held: error.report.escrowHeld.toString(),
          payable: error.report.payable.toString(),
          refundable: error.report.refundable.toString(),
          stranded: error.report.stranded.toString(),
        }),
      },
    };
  }

  if (error instanceof SubRosaPreflightError) {
    if (error.kind === "contract_error") {
      const spec =
        getRoundContractError(error.contractErrorCode) ??
        getRoundContractError(error.contractErrorMessage);
      if (spec) {
        return {
          priority: 100,
          draft: {
            category: "contract_error",
            code: `CONTRACT_${toScreamingSnake(spec.name)}`,
            name: error.name,
            message: error.message,
            retryable: error.retryable,
            operation: error.operation,
            contractErrorCode: spec.code,
            contractErrorMessage: spec.name,
          },
        };
      }
      return {
        priority: 45,
        draft: {
          category: "unknown",
          code: "UNKNOWN_CONTRACT_ERROR",
          name: error.name,
          message: error.message,
          retryable: error.retryable,
          operation: error.operation,
          ...(typeof error.contractErrorCode === "number"
            ? { contractErrorCode: error.contractErrorCode }
            : {}),
          ...(error.contractErrorMessage !== undefined
            ? { contractErrorMessage: sanitizeDiagnosticText(error.contractErrorMessage) }
            : {}),
        },
      };
    }
    if (error.kind === "malformed_response") {
      return {
        priority: 80,
        draft: {
          category: "malformed_response",
          code: "MALFORMED_RESPONSE",
          name: error.name,
          message: error.message,
          retryable: false,
          operation: error.operation,
        },
      };
    }
    return {
      priority: 55,
      draft: {
        category: "preflight_error",
        code: `PREFLIGHT_${toScreamingSnake(error.kind)}`,
        name: error.name,
        message: error.message,
        retryable: error.retryable,
        operation: error.operation,
        details: sanitizeDetails({
          kind: error.kind,
          ...(error.restoreMinResourceFee !== undefined
            ? { restoreMinResourceFee: error.restoreMinResourceFee.toString() }
            : {}),
        }),
      },
    };
  }

  if (error instanceof SubRosaTransactionError) {
    return {
      priority: 70,
      draft: {
        category: "transaction_error",
        code: "TRANSACTION_FAILED",
        name: error.name,
        message: error.message,
        retryable: error.retryable ?? false,
        hash: error.hash,
        status: error.status,
      },
    };
  }

  if (error instanceof SubRosaMissingReturnValueError) {
    return {
      priority: 80,
      draft: {
        category: "malformed_response",
        code: "MISSING_RETURN_VALUE",
        name: error.name,
        message: error.message,
        retryable: false,
        hash: error.hash,
      },
    };
  }

  if (error instanceof SubRosaTimeoutError) {
    return {
      priority: 40,
      draft: {
        category: "transport_error",
        code: "TRANSPORT_TIMEOUT",
        name: error.name,
        message: error.message,
        retryable: true,
        hash: error.hash,
        status: error.lastStatus,
        details: sanitizeDetails({
          submitter: error.submitter,
          timeoutMs: error.timeoutMs,
          pollIntervalMs: error.pollIntervalMs,
        }),
      },
    };
  }

  if (error instanceof SubRosaSubmitError) {
    return {
      priority: 40,
      draft: {
        category: "transport_error",
        code: "TRANSPORT_SUBMIT_ERROR",
        name: error.name,
        message: error.message,
        retryable: error.retryable ?? true,
      },
    };
  }

  if (error instanceof SubRosaSessionMismatchError) {
    return {
      priority: 60,
      draft: {
        category: "network_mismatch",
        code: "SESSION_MISMATCH",
        name: error.name,
        message: error.message,
        retryable: false,
        details: sanitizeDetails({ reason: error.reason }),
      },
    };
  }

  if (error instanceof SubRosaNetworkMismatchError) {
    return {
      priority: 60,
      draft: {
        category: "network_mismatch",
        code: "NETWORK_MISMATCH",
        name: error.name,
        message: error.message,
        retryable: false,
        details: sanitizeDetails({ reason: error.reason, contractId: error.contractId }),
      },
    };
  }

  if (error instanceof SubRosaAssetValidationError) {
    return {
      priority: 50,
      draft: {
        category: "configuration_error",
        code: "ASSET_VALIDATION_ERROR",
        name: error.name,
        message: error.message,
        retryable: false,
        field: sanitizeDiagnosticText(error.field),
      },
    };
  }

  if (error instanceof SubRosaManifestError) {
    return {
      priority: 50,
      draft: {
        category: "configuration_error",
        code: "MANIFEST_ERROR",
        name: error.name,
        message: error.message,
        retryable: false,
        ...(error.field !== undefined ? { field: sanitizeDiagnosticText(error.field) } : {}),
      },
    };
  }

  if (error instanceof SubRosaDeploymentMismatchError) {
    return {
      priority: 50,
      draft: {
        category: "configuration_error",
        code: "DEPLOYMENT_MISMATCH",
        name: error.name,
        message: error.message,
        retryable: false,
        fields: sanitizeFields(error.fields),
      },
    };
  }

  if (error instanceof SubRosaClientConfigError) {
    return {
      priority: 50,
      draft: {
        category: "configuration_error",
        code: "CONFIG_ERROR",
        name: error.name,
        message: error.message,
        retryable: false,
      },
    };
  }

  const name =
    error instanceof Error && error.name
      ? error.name
      : typeof error === "object" && error !== null && typeof (error as { name?: unknown }).name === "string"
        ? String((error as { name: string }).name)
        : "UnknownError";
  return {
    priority: 0,
    draft: {
      category: "unknown",
      code: "UNKNOWN_ERROR",
      name: sanitizeDiagnosticText(name),
      message: sanitizeDiagnosticText(textOf(error)),
      retryable: false,
    },
  };
}

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    chain.push(current);
    seen.add(current);
    if (typeof current === "object" && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return chain;
}

function buildDiagnostic(draft: DraftDiagnostic, cause: unknown): PublicDiagnostic {
  const diagnostic: Record<string, unknown> = {
    ...draft,
    message: sanitizeDiagnosticText(draft.message),
  };
  if (draft.details !== undefined) {
    diagnostic.details = sanitizeDetails(draft.details);
  }
  if (draft.fields !== undefined) {
    diagnostic.fields = sanitizeFields(draft.fields);
  }
  // Keep the original cause chain available locally but out of serialization.
  Object.defineProperty(diagnostic, "cause", {
    value: cause,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  Object.defineProperty(diagnostic, "toJSON", {
    value: () => serializeDiagnostic(diagnostic as unknown as PublicDiagnostic),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return diagnostic as unknown as PublicDiagnostic;
}

/**
 * Map a thrown value to a stable public diagnostic.
 *
 * Known contract and transport errors become typed categories. Unknown errors
 * and unmapped contract codes fall back to `unknown`. Nested causes are
 * inspected, and the most specific known error in the chain wins. The original
 * error stays reachable through the non-enumerable `cause` property, while
 * serialized output contains only allow-listed, sanitized fields.
 */
export function formatSubRosaError(error: unknown): PublicDiagnostic {
  let best: Classification | undefined;
  for (const link of errorChain(error)) {
    const classification = classifyOne(link);
    if (best === undefined || classification.priority > best.priority) {
      best = classification;
    }
  }
  return buildDiagnostic(best!.draft, error);
}

/** Produce a plain, credential-free copy of a diagnostic for logs or JSON. */
export function serializeDiagnostic(
  diagnostic: PublicDiagnostic,
): SerializedPublicDiagnostic {
  const out: Record<string, unknown> = {
    category: diagnostic.category,
    code: diagnostic.code,
    name: sanitizeDiagnosticText(diagnostic.name),
    message: sanitizeDiagnosticText(diagnostic.message),
    retryable: diagnostic.retryable,
  };
  if (diagnostic.operation !== undefined) out.operation = diagnostic.operation;
  if (diagnostic.contractErrorCode !== undefined) {
    out.contractErrorCode = diagnostic.contractErrorCode;
  }
  if (diagnostic.contractErrorMessage !== undefined) {
    out.contractErrorMessage = sanitizeDiagnosticText(diagnostic.contractErrorMessage);
  }
  if (diagnostic.hash !== undefined) out.hash = sanitizeDiagnosticText(diagnostic.hash);
  if (diagnostic.status !== undefined) out.status = sanitizeDiagnosticText(diagnostic.status);
  if (diagnostic.field !== undefined) out.field = sanitizeDiagnosticText(diagnostic.field);
  if (diagnostic.fields !== undefined) out.fields = sanitizeFields(diagnostic.fields);
  if (diagnostic.details !== undefined) {
    out.details = sanitizeDetails({ ...diagnostic.details });
  }
  return out as unknown as SerializedPublicDiagnostic;
}
