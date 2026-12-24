// Copyright (c) 2026 Sub Rosa contributors
export {
  MANDATE_VERSION,
  MAX_APPRAISAL_BODY_BYTES,
  createSessionMandate,
  verifySessionMandate,
  assertAppraisalSpendAllowed,
  assertAppraisalQuoteAllowed,
  assertAppraisalRequestBodyAllowed,
  assertBidWithinMandate,
  bidFromAppraisal,
  remainingAppraisalSpend,
  mandateDigest,
  usdcToStroops,
  stroopsToUsdc,
  MandateError,
  MandateCapError,
  AppraisalQuoteRefusalError,
  type AppraisalQuoteRefusalCode,
  type AppraisalQuoteRefusalTrace,
  type MandateAppraisalQuote,
  type SessionMandate,
  type SessionMandatePayload,
  type CreateMandateParams,
} from "./mandate.js";

export {
  runBidderAgent,
  commitErrorCode,
  previewMandateScenarios,
  bidderOutcomeCode,
  type AgentCommitOutcome,
  type BidderAgentConfig,
  type BidderAgentResult,
  type MandateAppraisalResult,
  type MandateBindingRestriction,
  type MandateScenarioPreview,
  type PreviewMandateScenariosParams,
} from "./bidder.js";

export {
  BIDDER_STAGES,
  createConsoleProgressReporter,
  formatBidderProgress,
  type BidderOutcomeCode,
  type BidderProgressCallback,
  type BidderProgressEvent,
  type BidderStage,
  type BidderStageCompleted,
  type BidderStageFailed,
  type BidderStageStarted,
} from "./progress.js";

export {
  buildSpendingLedger,
  formatSpendingLedgerReport,
  serializeSpendingLedger,
  type AgentRoundSpendingEntry,
  type AppraisalAllowanceInput,
  type AppraisalLedgerRecord,
  type AppraisalOutcomeStatus,
  type BuildSpendingLedgerOptions,
  type LedgerBucket,
  type LedgerDiscrepancy,
  type LedgerDiscrepancyCode,
  type SpendingLedger,
} from "./spending-ledger.js";

export {
  BIDDER_STAGE_ORDER,
  PUBLIC_DECISION_EVENT_VERSION,
  PUBLIC_DECISION_TRACE_VERSION,
  RECORDED_BIDDER_RUN_VERSION,
  DecisionTraceError,
  assertNoPrivateFields,
  assertPublicDecisionTrace,
  buildPublicDecisionTrace,
  convertRecordedBidderRun,
  parseRecordedBidderRun,
  type BidderStage as DecisionTraceStage,
  type PublicDecisionEvent,
  type PublicDecisionTrace,
  type PublicDetailValue,
  type PublicEventStatus,
  type RecordedBidderRun,
  type RecordedBidderStage,
  type RecordedStageStatus,
} from "./decision-trace.js";

export {
  convertDecisionTraceFile,
  type ConvertDecisionTraceResult,
} from "./convert-decision-trace.js";
