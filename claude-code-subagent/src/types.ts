export type ClaudeEffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export type ClaudePermissionMode = "plan" | "acceptEdits" | "auto" | "dontAsk";

export type AuthMode = "auth_token" | "api_key";

export interface CustomEndpointStored {
  id: string;
  name: string;
  /** Anthropic base URL without trailing /v1 or /v1/messages (e.g. http://localhost:18088 or https://api.anthropic.com) */
  baseUrl: string;
  apiKey: string;
  apiKeyEnv?: string;
  authMode: AuthMode;
  fetchedModels: string[];
  fetchedAt: string | null;
}

export interface CustomEndpointView {
  id: string;
  name: string;
  baseUrl: string;
  authMode: AuthMode;
  hasApiKey: boolean;
  apiKeyMasked: string;
  apiKeyEnv?: string;
  fetchedModels: string[];
  fetchedAt: string | null;
}

export interface ProviderInfo {
  id: string;
  name: string;
  baseUrl?: string;
  authMode: AuthMode;
  isSettingsDefault: boolean;
  source: "settings" | "panel";
  hasApiKey?: boolean;
}

export interface ModelCatalogItem {
  slug: string;
  displayName: string;
  description: string;
  alias?: string;
  source: "fetched" | "settings" | "catalog" | "custom";
}

export interface SharedConfigOverride {
  model: string | null;
  provider: string | null;
  effort: ClaudeEffortLevel | null;
  permissionMode: ClaudePermissionMode | null;
  customModels: string[];
  customEndpoints: CustomEndpointStored[];
  updatedAt: string | null;
}

export interface ClaudeSettingsDefault {
  model: string | null;
  resolvedModel: string | null;
  effort: string | null;
  baseUrl: string | null;
  hasAuthToken: boolean;
  hasApiKey: boolean;
  subagentModel: string | null;
  aliases: Record<string, string>;
  settingsPath: string;
  settingsExists: boolean;
}

export interface EffectiveConfig {
  model: string;
  provider: string;
  providerDisplayName: string;
  providerSource: "settings" | "panel";
  baseUrl?: string;
  authMode: AuthMode;
  effort: string;
  permissionMode: ClaudePermissionMode;
  modelOverridden: boolean;
  providerOverridden: boolean;
  effortOverridden: boolean;
  permissionOverridden: boolean;
  isOverridden: boolean;
}

export interface SubagentTask {
  taskId: string;
  instanceId?: string;
  claudeSessionId?: string;
  status: "running" | "completed" | "failed" | "lost";
  takenOverByTaskId?: string;
  model: string;
  provider: string;
  effort: string;
  permissionMode: ClaudePermissionMode;
  isResume: boolean;
  parentSessionId?: string;
  workdir: string;
  promptPreview: string;
  startedAt: string;
  finishedAt?: string;
  durationSec?: number;
  costUsd?: number;
  numTurns?: number;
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
    effort: ClaudeEffortLevel | null;
    permissionMode: ClaudePermissionMode | null;
    customModels: string[];
    updatedAt: string | null;
  };
  customEndpoints: CustomEndpointView[];
  claudeDefault: ClaudeSettingsDefault;
  providers: ProviderInfo[];
  models: ModelCatalogItem[];
  tasks: SubagentTask[];
  claudeAvailable: boolean;
  claudeBinaryHint: string;
  serverTime: string;
}
