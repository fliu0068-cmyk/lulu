export {
  ComputeClient,
  type ComputeClientOptions,
  type ComputeDiagnostics,
  type ComputeFailureResult,
  type ComputeHealth,
  type ComputeOkResult,
  type ComputeRequest,
  type ComputeResult,
  type ComputeStartResult,
  type ComputeState,
} from "./client.ts";
export {
  OPERATIONS,
  INTEREST_STAGES, INTEREST_KINDS, CLAIM_STATUSES, GAP_KINDS, ATTEMPT_OUTCOMES, EVIDENCE_VERDICTS,
  EXPERIENCE_STAGES, COMPARISON_OUTCOMES, TIMING_ACTIVITIES, RESEARCH_ACTIONS, RESEARCH_GAINS,
  RESEARCH_EXIT_CONDITIONS, EXPERIENCE_REASONS,
  isComputeOperation, operationSuppliedRoots, validateOperationOutput, validateOperationPayload,
  type ComputeOperation, type OperationInput, type OperationOutput,
  type InterestReduceInput, type InterestReduceOutput, type InterestSignal,
  type ResearchPlanInput, type ResearchPlanOutput, type ResearchClaim, type ResearchGap, type ResearchAttempt,
  type EvidenceReviewInput, type EvidenceReviewOutput, type EvidenceItem, type EvidenceSnippet,
  type EvidenceDependency, type EvidenceItemVerdict,
  type ExperienceReduceInput, type ExperienceReduceOutput, type ExperienceComparison,
  type TimingFeaturesInput, type TimingFeaturesOutput, type TimingWindow, type TimingInvitation,
  type TimingWindowView, type TimingAcceptance,
} from "./operations.ts";
export {
  PROTOCOL, PROTOCOL_MAJOR, MAX_FRAME_BYTES, HANDSHAKE_TIMEOUT_MS, TASK_TIMEOUT_MS, IDLE_EXIT_MS,
  MODULE_ID, MODULE_VERSION,
  buildHelloRequest, buildTaskRequest, decodeFrameLine, encodeFrame, errorFrameReason,
  matchTaskReply, validateHelloResponse, validateRequestInput, FrameTooLargeError,
  type ComputeHelloInfo, type HelloRequestFrame, type HelloResult, type TaskReply, type TaskRequest,
} from "./protocol.ts";
export { COMPUTE_REASONS, isComputeReason, type ComputeReason } from "./reasons.ts";
export {
  fallbackCompute, interestReduceFallback, researchPlanFallback, evidenceReviewFallback,
  experienceReduceFallback, timingFeaturesFallback,
  type FallbackResult,
} from "./fallback.ts";
export {
  PINNED_PYTHON, PINNED_WORKER_SHA256, COMPUTE_ENTRY, WORKER_ARGUMENTS, WORKER_ENV_KEYS,
  buildWorkerSpawnSpec, createPrivateWorkdir, defaultBaseDir, interpreterCandidates,
  loadComputeBundle, removeWorkdir, resolveInterpreter,
  type ComputeBundle, type ComputeManifest, type InterpreterResolution, type WorkerSpawnSpec,
} from "./runtime.ts";
export {
  emptyWorkerDiagnostics,
  type WorkerDiagnostics, type WorkerExitReason, type StderrFault,
} from "./worker.ts";
export {
  ComputeRuntime,
  createComputeRuntime,
  COMPUTE_FALLBACK_REASONS,
  type ComputeAdviceSource,
  type ComputeFallbackMode,
  type ComputeRuntimeBootstrapDiagnostics,
  type ComputeRuntimeDiagnostics,
  type ComputeRuntimeHealth,
  type ComputeRuntimeOptions,
  type ComputeRuntimeStart,
  type ComputeRuntimeState,
  type HostComputeAdvice,
  type HostComputePort,
  type HostComputeRequest,
} from "./factory.ts";
