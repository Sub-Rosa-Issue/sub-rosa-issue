// SPDX-License-Identifier: MIT
export {
  SubRosaClient,
  type SubRosaClientConfig,
  type CreateRoundParams,
  type CommitParams,
  type RevealParams,
  type ClearingRuleTag,
} from "./client.js";
export { normalizeRoundId, normalizeSorobanContractId } from "./ids.js";
export {
  type PreflightOperation,
  type PreflightResult,
  type PreflightSuccess,
  type PreflightFailureResult,
  type PreflightFeeEstimate,
  type PreflightResourceEstimate,
  evaluatePreflight,
  contractErrorCode,
} from "./preflight.js";
export {
  PREFLIGHT_COST_METRICS,
  PREFLIGHT_COST_REPORT_VERSION,
  PreflightCostInputError,
  summarizePreflightCosts,
  type PreflightCostFailure,
  type PreflightCostGroup,
  type PreflightCostInput,
  type PreflightCostMetric,
  type PreflightCostMetrics,
  type PreflightCostReport,
  type PreflightMetricSummary,
} from "./preflight-cost.js";
export {
  evaluatePreflightBudget,
  type PreflightBudgetLine,
  type PreflightBudgetReasonCode,
  type PreflightBudgetReport,
  type PreflightBudgetResource,
  type PreflightBudgetSource,
  type PreflightBudgetThresholds,
  type PreflightBudgetUnit,
} from "./preflight-budget.js";
export {
  createOzChannelsSubmitter,
  createOzChannelsSubmitterFromEnv,
  type OzChannelsSubmitterConfig,
  type SubmittedTransaction,
  type SubmitSignedTransactionParams,
  type TransactionSubmitter,
} from "./submitter.js";
export {
  TransactionProgressObserver,
  createTransactionProgressObserver,
  observeTransactionProgress,
  type PublicTransactionReference,
  type TransactionPublicPhase,
  type TransactionStatusSnapshot,
  type TransactionProgressObserverOptions,
  type TransactionStatusTransport,
  type TransactionProgressOutcome,
} from "./observer.js";
export {
  ROUND_CONTRACT_ERRORS,
  ROUND_CONTRACT_ERRORS_BY_NAME,
  getRoundContractError,
  isRoundContractErrorRetryable,
  diffContractErrorMapping,
  SubRosaClientConfigError,
  SubRosaDeploymentMismatchError,
  SubRosaManifestError,
  SubRosaMissingReturnValueError,
  SubRosaNetworkMismatchError,
  SubRosaPaginationError,
  SubRosaPreflightError,
  SubRosaSessionMismatchError,
  SubRosaSubmitError,
  SubRosaTimeoutError,
  SubRosaTransactionError,
  SubRosaAssetValidationError,
} from "./errors.js";
export type {
  DeploymentMismatchErrorParams,
  ManifestErrorParams,
  NetworkMismatchErrorParams,
  NetworkMismatchReason,
  PreflightFailureKind,
  SubRosaPreflightErrorParams,
  TimeoutErrorParams,
} from "./errors.js";
export {
  formatSubRosaError,
  serializeDiagnostic,
  sanitizeDiagnosticText,
  type PublicDiagnostic,
  type PublicDiagnosticCategory,
  type PublicDiagnosticDetails,
  type SerializedPublicDiagnostic,
} from "./diagnostics.js";

// Escrow conservation: the off-chain mirror of the contract's
// EscrowNotConserved guard (issue #374).
export {
  ESCROW_MAX_BIDDERS,
  ESCROW_PAGE_SIZE,
  evaluateEscrowConservation,
  isEscrowConserved,
  proveEscrowConservationFromPages,
  type EscrowConservationIssue,
  type EscrowConservationIssueCode,
  type EscrowConservationPhase,
  type EscrowConservationReport,
  type EscrowConservationSource,
  type EscrowConservationTotals,
  type ProveEscrowConservationOptions,
} from "./conservation.js";
// Operator-facing explanation of a conservation report (issue #722).
export {
  describeEscrowConservation,
  renderEscrowConservationText,
  type DescribeEscrowConservationOptions,
  type EscrowAmountView,
  type EscrowConservationVerdict,
  type EscrowConservationView,
  type EscrowIssueCategory,
  type EscrowIssueGroupView,
} from "./conservation-report.js";
export {
  MAINNET_NETWORK_PASSPHRASE,
  assertEndpointTransportSecurity,
  assertNoUrlCredentials,
  describeNetworkPassphraseMismatch,
  hasUrlCredentials,
  isLoopbackHost,
  isMainnetPassphrase,
  networkDisplayName,
  networkPassphrasesMatch,
  SubRosaNetworkPassphraseMismatchError,
  validateContractNetwork,
  validatePasskeySession,
  type ContractNetworkValidationConfig,
  type EndpointTransportSecurityOptions,
  type NetworkValidationServer,
  type PasskeySessionBinding,
  type SessionBindingTarget,
} from "./network.js";

export {
  validateEncryptedBlob,
  validateSealedBid,
  assertSealedBid,
  tryDecodeHex,
  tryDecodeBase64,
  MAX_CIPHERTEXT_BYTES,
  MAX_AUDITOR_BLOB_BYTES,
  type BlobContentType,
  type BlobValidationIssue,
  type BlobValidationResult,
  type SealedBidBinding,
} from "./encrypted-blob.js";
export {
  DEPLOYMENT_CHECK_IDS,
  DEPLOYMENT_FIELDS,
  DEPLOYMENT_FIELD_LABELS,
  MAINNET_ARTIFACTS,
  MAINNET_CONFIRM_PHRASE,
  MAINNET_DEPLOY_MIN_XLM_STROOPS,
  MAINNET_MANIFEST,
  MAINNET_MANIFEST_PATH,
  MAINNET_MICRO_MAX_ESCROW,
  MAINNET_MIN_FEE_RESERVE_STROOPS,
  MAINNET_XLM_SAC_ID,
  parseMainnetManifest,
  type DeploymentField,
  type MainnetManifest,
} from "./mainnet-artifacts.js";
export {
  AssetConfigError,
  validateAssetConfig,
  validateAssetConfigs,
  ASSET_FIXTURES,
  type AssetConfig,
  type AssetType,
} from "./asset-config.js";
export {
  reconcileAssetConfigs,
  normalizeNamedAssetFixtures,
  formatAssetReconciliationReport,
  type NamedAssetFixture,
  type CanonicalAssetDeclaration,
  type ReconciliationField,
  type AssetMissingFinding,
  type AssetConflictFinding,
  type InvalidAssetFixture,
  type AssetCodeReconciliationGroup,
  type AssetReconciliationStatus,
  type AssetReconciliationReport,
} from "./asset-reconcile.js";
export {
  assertDeploymentMatches,
  assertMainnetConfirmed,
  assertMicroAmounts,
  assertReadinessForExecute,
  compareDeployment,
  createSacBalanceReader,
  defaultMainnetReadinessInput,
  deploymentChecks,
  fetchContractWasmHash,
  fixtureDeployment,
  fixtureReader,
  formatReadinessReport,
  hasBlockingFailures,
  nativeXlmSacId,
  parseMainnetReadinessFixture,
  readLiveDeployment,
  runMainnetReadiness,
  summarizeDeploymentValue,
  verifySettledRoundProof,
  type DeploymentComparison,
  type DeploymentFieldComparison,
  type MainnetFixtureBid,
  type MainnetFixtureRound,
  type MainnetLiveDeployment,
  type MainnetReadinessDeps,
  type MainnetReadinessFixture,
  type MainnetReadinessInput,
  type MainnetReadinessReport,
  type ReadinessCheck,
  type ReadinessReader,
  type ReadinessStatus,
} from "./mainnet-readiness.js";

export {
  serializeReceipt,
  parseReceipt,
  networkFingerprint,
  type RoundReceipt,
  type RoundReceiptEvent,
  type BidReceiptEntry,
  RECEIPT_VERSION,
} from "./receipt.js";
export { truncateStrings, truncateError, type TruncateOptions } from "./truncate.js";
export {
  redactReceipt,
  type RedactOptions,
} from "./redact.js";
export {
  buildReceiptTimeline,
  verifyReceiptEvents,
  RECEIPT_EVENT_ERROR_CODES,
  createReceiptEventIterator,
  ReceiptEventConflictError,
  RepeatedReceiptCursorError,
  InvalidReceiptEventPageError,
  type ReceiptTimeline,
  type ReceiptTimelineLedgerGroup,
  type ReceiptTimelinePhaseGroup,
  type ReceiptEventIssue,
  type ReceiptEventErrorCode,
  type ReceiptEventsVerifyOptions,
  type ReceiptEventsVerifyResult,
  type ReceiptEventPageEntry,
  type ReceiptEventPage,
  type ReceiptEventPageFetcher,
  type ReceiptEventLimitReason,
  type ReceiptEventIteratorSummary,
  type ReceiptEventIteratorOptions,
  type ReceiptEventIterator,
} from "./receipt-events.js";
export {
  compareReceipts,
  type ReceiptChange,
  type ReceiptChangeCategory,
  type ReceiptChangeValue,
  type ReceiptComparisonRejection,
  type ReceiptComparisonResult,
  type ReceiptComparisonStatus,
} from "./receipt-compare.js";
export {
  verifyReceipt,
  type VerificationIssue,
  type VerificationResult,
  type VerifyOptions,
  type Severity,
} from "./verify.js";

// Round-status predicates and human-readable labels. Mirror
// services/keeper/src/status.ts status vocab.
export {
  ACTIVE_ROUND_STATUSES,
  TERMINAL_ROUND_STATUSES,
  ERROR_ROUND_STATUSES,
  type RoundStatusClass,
  classifyRoundStatus,
  isActiveRoundStatus,
  isTerminalRoundStatus,
  isErrorRoundStatus,
  roundStatusLabel,
  type RoundPhase,
  ROUND_PHASES,
  ROUND_PHASE_LABELS,
  roundPhaseLabel,
  isRoundPhase,
  isKeeperRoundActive,
  isKeeperRoundTerminal,
  isKeeperRoundSettlementPending,
  nextKeeperRoundDeadline,
  type KeeperDeadlinePhase,
  type KeeperRoundDeadline,
} from "./round-status.js";

// Keeper status-API response shapes. Mirror services/keeper/src/status.ts.
export {
  type RoundStatus,
  type SettlementIndicator,
  type KeeperHealthState,
  type KeeperRoundStatusView,
  type KeeperServiceHealth,
  type KeeperStatusResponse,
  type KeeperHealthResponse,
  type ApiError,
  type DashboardPhase,
  type DashboardSnapshot,
} from "./status.js";

// Pure diff between two keeper status snapshots (issue #716).
export {
  compareRoundIds,
  diffKeeperStatusSnapshots,
  type CommonRoundChange,
  type CompareStatusSnapshotsOptions,
  type HealthDiff,
  type MissingRound,
  type RoundMissingReason,
  type SideCounts,
  type StatusDiff,
  type StatusSnapshot,
} from "./status-diff.js";

// Fetch client for the keeper status API.
export {
  KeeperStatusClient,
  MAX_STATUS_RESPONSE_BYTES,
  StatusApiError,
  StatusJsonParseError,
  StatusRedirectError,
  StatusResponseTooLargeError,
  KeeperStatusTimeoutError,
  isHttpRedirectStatus,
  redactUrlUserinfo,
  type KeeperReadiness,
  type KeeperNotReadyReason,
  type StatusClientOptions,
  type GetRoundsOptions,
  type RoundStatusOutcome,
  fetchKeeperStatus,
} from "./status-client.js";

// Canonical Round contract event surface (generated-bindings event snapshot
// + lifecycle ordering), re-exported so consumers read the event knowledge
// from the bindings package rather than restating it.
export {
  expectedRoundEventSequence,
  ROUND_EVENT_LIFECYCLE_ORDER,
  ROUND_EVENT_PHASE_BY_NAME,
  ROUND_EVENT_PHASE_RANK,
} from "@sub-rosa/round-bindings/event-snapshot";

// Re-export the generated contract types so consumers get spec-accurate shapes
// from a single import surface.
export {
  Client as RoundContract,
  Errors as RoundErrors,
  type Round,
  type BidState,
  type BiddersPage,
  type Seal,
  type GlobalConfig,
  type ClearingRule,
  type Status,
  type DataKey,
} from "@sub-rosa/round-bindings";
