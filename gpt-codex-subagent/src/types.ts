export type ReasoningEffort =
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "ultra"
  | "max";

export type WireApiType = "responses";
export type SandboxMode = "read-only" | "workspace-write";

export type TaskStatus =
  | "running"
  | "cancelling"
  | "completed"
  | "cancelled"
  | "timed_out"
  | "failed"
  | "lost";

export type ReviewStatus =
  | "unreviewed"
  | "pending"
  | "approved"
  | "rejected";

export type TaskKind = "run" | "resume" | "fork" | "review";
export type TaskMode = "implement" | "review" | "research" | "free";
export type ValidationStrategy = "none" | "targeted" | "specified";
export type OutputDetailLevel = "compact" | "normal" | "full";
export type WaitUntilMode = "any" | "all" | "attention" | "change";

export type TaskErrorCode =
  | "CLI_UNAVAILABLE"
  | "AUTH_FAILED"
  | "MODEL_NOT_FOUND"
  | "EFFORT_UNSUPPORTED"
  | "RATE_LIMITED"
  | "NETWORK_ERROR"
  | "SANDBOX_DENIED"
  | "TIMED_OUT"
  | "CANCELLED"
  | "SESSION_CONFLICT"
  | "TRACKING_LOST"
  | "INCOMPLETE_OUTPUT"
  | "SCHEMA_FAILED"
  | "UNKNOWN";

export interface TaskErrorMeta {
  errorCode: TaskErrorCode;
  retryable: boolean;
  resumable: boolean;
  suggestedAction: string;
  message: string;
}

export interface TaskEvent {
  seq: number;
  timestamp: string;
  taskId: string;
  itemId?: string;
  kind: "command" | "edit" | "message" | "usage" | "error" | "system";
  phase?: "started" | "completed" | "failed";
  summary: string;
  detail?: string;
  paths?: string[];
  durationMs?: number;
  exitCode?: number;
}

export interface TaskUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface TaskHandoffCheck {
  name: string;
  status: string;
  detail?: string;
}

export interface TaskHandoff {
  outcome: string;
  summary: string;
  changedFiles: string[];
  checks: TaskHandoffCheck[];
  unverified: string[];
  risks: string[];
  needsDecision: string[];
  nextStep?: string;
}

export interface GitFileStat {
  path: string;
  status: string;
  added?: number;
  deleted?: number;
}

export interface ScopeCheckResult {
  ownedFiles: string[];
  forbiddenFiles: string[];
  observedFiles: string[];
  outOfScopeFiles: string[];
  forbiddenTouched: string[];
  workspaceChanges?: GitFileStat[];
  isGitRepo?: boolean;
  gitBranch?: string;
  discrepancies: string[];
}

export interface ScopeConflictWarning {
  groupId?: string;
  workdir: string;
  fileOrPattern: string;
  taskIds: string[];
  kind: "declared_overlap" | "observed_collision";
  message: string;
}

export interface TaskPreset {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  mode: TaskMode;
  model?: string | null;
  provider?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  sandbox: SandboxMode;
  timeoutSec: number;
  validation: ValidationStrategy;
  ephemeral?: boolean;
  useOutputSchema?: boolean;
  cliProfile?: string;
}

export interface EndpointHealthResult {
  ok: boolean;
  endpointTried: string;
  resolvedBaseUrl?: string;
  modelsOk: boolean;
  modelsCount?: number;
  responsesOk?: boolean;
  ttfbMs?: number;
  statusCode?: number;
  error?: string;
  checkedAt: string;
}

export interface CustomEndpointStored {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  apiKeyEnv?: string;
  wireApi: WireApiType;
  fetchedModels: string[];
  fetchedAt: string | null;
}

export interface CustomEndpointView {
  id: string;
  name: string;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  apiKeyEnv?: string;
  wireApi: WireApiType;
  fetchedModels: string[];
  fetchedAt: string | null;
}

export interface ProviderInfo {
  id: string;
  name: string;
  wireApi: string;
  baseUrl?: string;
  isCodexDefault: boolean;
  source: "codex" | "panel" | "builtin";
  hasApiKey?: boolean;
}

export interface ModelCatalogItem {
  slug: string;
  displayName: string;
  description: string;
  defaultReasoningLevel?: string;
  supportedReasoningLevels?: string[];
  source: "fetched" | "cache" | "cc-switch" | "config" | "custom";
  endpointId?: string;
  endpointName?: string;
  isCurrentProvider?: boolean;
}

export interface SharedConfigOverride {
  model: string | null;
  provider: string | null;
  reasoningEffort: ReasoningEffort | null;
  activePresetId?: string | null;
  customModels: string[];
  customEndpoints: CustomEndpointStored[];
  customPresets?: TaskPreset[];
  deletedEndpointIds: string[];
  updatedAt: string | null;
}

export interface CodexDefaultConfig {
  model: string | null;
  provider: string | null;
  reasoningEffort: string | null;
  configPath: string;
  configExists: boolean;
}

export interface EffectiveConfig {
  model: string;
  provider: string;
  providerDisplayName: string;
  providerSource: "codex" | "panel" | "builtin";
  baseUrl?: string;
  wireApi: string;
  reasoningEffort: string;
  modelSource: "panel" | "codex" | "fallback";
  providerConfigSource: "panel" | "codex" | "fallback";
  effortSource: "panel" | "codex" | "fallback";
  modelOverridden: boolean;
  providerOverridden: boolean;
  effortOverridden: boolean;
  isOverridden: boolean;
}

export interface SubagentTask {
  taskId: string;
  instanceId?: string;
  codexSessionId?: string;
  status: TaskStatus;
  takenOverByTaskId?: string;
  title?: string;
  groupId?: string;
  taskKind?: TaskKind;
  mode?: TaskMode;
  presetId?: string;
  profile?: string;
  model: string;
  provider: string;
  providerId?: string;
  providerSource?: "codex" | "panel" | "builtin" | "inherit";
  reasoningEffort: string;
  modelExplicit?: boolean;
  providerExplicit?: boolean;
  effortExplicit?: boolean;
  isResume: boolean;
  sandbox?: SandboxMode;
  worktree?: boolean;
  worktreePath?: string;
  addDirs?: string[];
  images?: string[];
  ephemeral?: boolean;
  useOutputSchema?: boolean;
  ownedFiles?: string[];
  forbiddenFiles?: string[];
  acceptanceCriteria?: string[];
  validation?: ValidationStrategy;
  validationCommand?: string;
  requestId?: string;
  parentSessionId?: string;
  parentTaskId?: string;
  rootTaskId?: string;
  workdir: string;
  promptPreview: string;
  startedAt: string;
  finishedAt?: string;
  durationSec?: number;
  timeoutSec?: number;
  timeoutAt?: string;
  lastEventAt?: string;
  lastEventSeq?: number;
  currentCommand?: string;
  currentCommandStartedAt?: string;
  reconnectCount?: number;
  observedFiles?: string[];
  usage?: TaskUsage;
  reviewStatus?: ReviewStatus;
  reviewNote?: string;
  terminationReason?: string;
  cancelledBy?: "user" | "agent" | "timeout";
  errorCode?: TaskErrorCode;
  retryable?: boolean;
  resumable?: boolean;
  suggestedAction?: string;
  summary?: string;
  error?: string;
  outputFile?: string;
  exitCode?: number | null;
  handoff?: TaskHandoff;
  scopeCheck?: ScopeCheckResult;
  pinned?: boolean;
  archived?: boolean;
  recentEvents?: TaskEvent[];
}

export interface TaskDetailPayload {
  task: SubagentTask;
  output: string;
  events: TaskEvent[];
  handoff: TaskHandoff | null;
  scopeCheck: ScopeCheckResult | null;
  liveActive: boolean;
  canControl: boolean;
}

export interface UsageTotals {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  taskCount: number;
}

export interface PanelStats {
  runningCount: number;
  pendingReviewCount: number;
  attentionCount: number;
  completedCount: number;
  totalCount: number;
  usageTotals: UsageTotals;
}

export interface PanelState {
  effective: EffectiveConfig;
  override: {
    model: string | null;
    provider: string | null;
    reasoningEffort: ReasoningEffort | null;
    activePresetId: string | null;
    customModels: string[];
    updatedAt: string | null;
  };
  customEndpoints: CustomEndpointView[];
  codexDefault: CodexDefaultConfig;
  providers: ProviderInfo[];
  models: ModelCatalogItem[];
  presets: TaskPreset[];
  tasks: SubagentTask[];
  conflicts: ScopeConflictWarning[];
  stats: PanelStats;
  codexAvailable: boolean;
  codexBinaryHint: string;
  serverTime: string;
}
