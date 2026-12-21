// Copyright (c) 2026 Sub Rosa contributors
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rpc, StrKey } from "@stellar/stellar-sdk";
import { SubRosaClient } from "./client.js";
import {
  formatSubRosaError,
  sanitizeDiagnosticText,
  serializeDiagnostic,
} from "./diagnostics.js";
import {
  SubRosaClientConfigError,
  SubRosaMissingReturnValueError,
  SubRosaPreflightError,
  SubRosaSubmitError,
  SubRosaTimeoutError,
  SubRosaTransactionError,
} from "./errors.js";

describe("formatSubRosaError categories", () => {
  it("maps known contract errors to stable public diagnostics", () => {
    const error = new SubRosaPreflightError({
      kind: "contract_error",
      operation: "settle",
      message: "Contract rejected call: NotCleared",
      contractErrorCode: 17,
      contractErrorMessage: "NotCleared",
    });

    const diagnostic = formatSubRosaError(error);

    assert.equal(diagnostic.category, "contract_error");
    assert.equal(diagnostic.code, "CONTRACT_NOT_CLEARED");
    assert.equal(diagnostic.retryable, true);
    assert.equal(diagnostic.operation, "settle");
    assert.equal(diagnostic.contractErrorCode, 17);
    assert.equal(diagnostic.contractErrorMessage, "NotCleared");
  });

  it("maps transport errors and preserves explicit retryable flags", () => {
    const transport = formatSubRosaError(new SubRosaSubmitError("direct RPC submission failed"));
    assert.equal(transport.category, "transport_error");
    assert.equal(transport.code, "TRANSPORT_SUBMIT_ERROR");
    assert.equal(transport.retryable, true);

    const permanent = formatSubRosaError(
      new SubRosaSubmitError("not signed", { retryable: false }),
    );
    assert.equal(permanent.retryable, false);

    const timeout = formatSubRosaError(
      new SubRosaTimeoutError({
        hash: "abc",
        submitter: "rpc",
        lastStatus: "NOT_FOUND",
        timeoutMs: 10_000,
        pollIntervalMs: 500,
      }),
    );
    assert.equal(timeout.category, "transport_error");
    assert.equal(timeout.code, "TRANSPORT_TIMEOUT");
    assert.equal(timeout.retryable, true);
    assert.equal(timeout.details?.timeoutMs, 10_000);
  });

  it("uses an unknown fallback for unknown errors and unknown contract codes", () => {
    const generic = formatSubRosaError(new Error("something broke"));
    assert.equal(generic.category, "unknown");
    assert.equal(generic.code, "UNKNOWN_ERROR");
    assert.equal(generic.retryable, false);

    const unknownCode = formatSubRosaError(
      new SubRosaPreflightError({
        kind: "contract_error",
        operation: "commit",
        message: "Contract rejected call: CustomUnknownTrap",
        contractErrorCode: 888,
        contractErrorMessage: "CustomUnknownTrap",
      }),
    );
    assert.equal(unknownCode.category, "unknown");
    assert.equal(unknownCode.code, "UNKNOWN_CONTRACT_ERROR");
    assert.equal(unknownCode.contractErrorCode, 888);
    assert.equal(unknownCode.contractErrorMessage, "CustomUnknownTrap");
  });

  it("maps malformed responses to a dedicated diagnostic", () => {
    const missingSimulation = formatSubRosaError(
      new SubRosaPreflightError({
        kind: "malformed_response",
        operation: "settle",
        message: "Simulation response missing after transaction assembly",
      }),
    );
    assert.equal(missingSimulation.category, "malformed_response");
    assert.equal(missingSimulation.code, "MALFORMED_RESPONSE");
    assert.equal(missingSimulation.retryable, false);

    const missingReturn = formatSubRosaError(new SubRosaMissingReturnValueError("0xdead"));
    assert.equal(missingReturn.category, "malformed_response");
    assert.equal(missingReturn.code, "MISSING_RETURN_VALUE");
  });

  it("classifies configuration errors without leaking configuration values", () => {
    const diagnostic = formatSubRosaError(new SubRosaClientConfigError("rpcTimeoutMs: bad"));
    assert.equal(diagnostic.category, "configuration_error");
    assert.equal(diagnostic.code, "CONFIG_ERROR");
    assert.equal(diagnostic.retryable, false);
  });
});

describe("formatSubRosaError nested causes and serialization", () => {
  it("selects the most specific known error from a nested cause chain", () => {
    const inner = new SubRosaPreflightError({
      kind: "contract_error",
      operation: "settle",
      message: "Contract rejected call: NotCleared",
      contractErrorCode: 17,
    });
    const middle = new SubRosaTransactionError("0xhash", "FAILED", { cause: inner });
    const outer = new SubRosaSubmitError("direct RPC submission failed", { cause: middle });

    const diagnostic = formatSubRosaError(outer);

    assert.equal(diagnostic.category, "contract_error");
    assert.equal(diagnostic.code, "CONTRACT_NOT_CLEARED");
    // Original chain stays available locally.
    assert.equal(diagnostic.cause, outer);
    assert.equal((diagnostic.cause as Error).cause, middle);
    assert.equal((middle.cause as Error), inner);
  });

  it("handles cyclic cause chains and picks a deeper transaction error", () => {
    const outer = new Error("wrapper");
    const inner = new SubRosaTransactionError("0xhash", "FAILED");
    (outer as Error & { cause?: unknown }).cause = inner;
    (inner as Error & { cause?: unknown }).cause = outer;

    const diagnostic = formatSubRosaError(outer);
    assert.equal(diagnostic.category, "transaction_error");
    assert.equal(diagnostic.code, "TRANSACTION_FAILED");
    assert.equal(diagnostic.status, "FAILED");
  });

  it("omits raw requests and credentials from serialized diagnostics", () => {
    const secretSeed = "S" + "A".repeat(55);
    const rawError = new Error(
      `rpc failed for https://user:super-secret@rpc.example/auth?token=abc123 ` +
        `Authorization: Bearer token-value-123 key=${secretSeed} secretKey="top-secret"`,
    ) as Error & { request?: unknown; headers?: unknown };
    rawError.request = {
      method: "POST",
      body: JSON.stringify({ signedTransactionXdr: "AAAA-signed-xdr", apiKey: "raw-request-key" }),
    };
    rawError.headers = { Authorization: "Bearer raw-header-token" };

    const diagnostic = formatSubRosaError(rawError);
    const serialized = serializeDiagnostic(diagnostic);
    const fromJsonStringify = JSON.parse(JSON.stringify(diagnostic));

    assert.deepEqual(fromJsonStringify, serialized);
    const json = JSON.stringify(diagnostic);
    for (const forbidden of [
      secretSeed,
      "super-secret",
      "token-value-123",
      "abc123",
      "top-secret",
      "AAAA-signed-xdr",
      "raw-request-key",
      "raw-header-token",
      "signedTransactionXdr",
      "request",
    ]) {
      assert.equal(json.includes(forbidden), false, `serialized diagnostic must omit ${forbidden}`);
    }
    assert.equal(diagnostic.cause, rawError, "original error stays available locally");
    assert.equal("cause" in serialized, false);
    assert.equal("request" in serialized, false);
  });

  it("sanitizes diagnostic text directly", () => {
    const text = sanitizeDiagnosticText(
      `token=abc S${"B".repeat(55)} https://u:p@example.com/x Authorization: Bearer xyz`,
    );
    assert.equal(text.includes("abc"), false);
    assert.equal(text.includes("u:p"), false);
    assert.equal(text.includes("xyz"), false);
    assert.match(text, /\[REDACTED\]/);
  });
});

describe("equivalent error handling in two client flows", () => {
  const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32));
  const BASE_CONFIG = {
    rpcUrl: "https://example.com",
    networkPassphrase: "Test SDF Network ; September 2015",
    contractId: CONTRACT_ID,
    _server: {
      getNetwork: async () => ({
        passphrase: "Test SDF Network ; September 2015",
        protocolVersion: "23",
      }),
      getLedgerEntries: async () => ({ entries: [{}], latestLedger: 123 }),
    } as unknown as rpc.Server,
  };

  it("preflight failures and thrown submit errors format to the same diagnostic shape", async () => {
    const preflightClient = new SubRosaClient(BASE_CONFIG);
    preflightClient.contract.settle = (async () => {
      throw new SubRosaPreflightError({
        kind: "contract_error",
        operation: "settle",
        message: "Contract rejected call: NotCleared",
        contractErrorCode: 17,
        contractErrorMessage: "NotCleared",
      });
    }) as typeof preflightClient.contract.settle;

    const preflight = await preflightClient.preflightSettle(1n);
    assert.equal(preflight.ok, false);
    if (preflight.ok) throw new Error("expected preflight failure");
    const preflightDiagnostic = preflight.diagnostic;
    assert.equal(preflightDiagnostic.category, "contract_error");
    assert.equal(preflightDiagnostic.code, "CONTRACT_NOT_CLEARED");
    assert.equal(preflightDiagnostic.operation, "settle");

    const submitClient = new SubRosaClient(BASE_CONFIG);
    submitClient.contract.settle = (async () => ({
      signAndSend: async () => {
        throw new Error("RPC connection reset");
      },
    })) as unknown as typeof submitClient.contract.settle;

    let thrown: unknown;
    try {
      await submitClient.settle(1n);
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof SubRosaSubmitError);
    const submitDiagnostic = submitClient.formatError(thrown);
    assert.equal(submitDiagnostic.category, "transport_error");
    assert.equal(submitDiagnostic.code, "TRANSPORT_SUBMIT_ERROR");

    const expectedKeys = ["category", "code", "name", "message", "retryable"].sort();
    for (const diagnostic of [preflightDiagnostic, submitDiagnostic]) {
      const serialized = serializeDiagnostic(diagnostic);
      for (const key of expectedKeys) {
        assert.ok(key in serialized, `serialized diagnostic must include ${key}`);
      }
      assert.equal("cause" in serialized, false);
    }
  });
});
