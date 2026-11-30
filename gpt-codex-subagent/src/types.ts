export type ReasoningEffort =
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "ultra"
  | "max";

export type WireApiType = "responses";
export type SandboxMode = "read-only" | "workspace-write";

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
}

export interface SharedConfigOverride {
  model: string | null;
  provider: string | null;
  reasoningEffort: ReasoningEffort | null;
  customModels: string[];
  customEndpoints: CustomEndpointStored[];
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
  modelOverridden: boolean;
  providerOverridden: boolean;
  effortOverridden: boolean;
  isOverridden: boolean;
}

export interface SubagentTask {
  taskId: string;
  instanceId?: string;
  codexSessionId?: string;
  status: "running" | "completed" | "failed" | "lost";
  takenOverByTaskId?: string;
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
  parentSessionId?: string;
  workdir: string;
  promptPreview: string;
  startedAt: string;
  finishedAt?: string;
  durationSec?: number;
  summary?: string;
  error?: string;
  outputFile?: string;
  exitCode?: number | null;
}

export interface PanelState {
  effective: EffectiveConfig;
  override: {
    model: string | null;
    provider: string | null;
    reasoningEffort: ReasoningEffort | null;
    customModels: string[];
    updatedAt: string | null;
  };
  customEndpoints: CustomEndpointView[];
  codexDefault: CodexDefaultConfig;
  providers: ProviderInfo[];
  models: ModelCatalogItem[];
  tasks: SubagentTask[];
  codexAvailable: boolean;
  codexBinaryHint: string;
  serverTime: string;
}
