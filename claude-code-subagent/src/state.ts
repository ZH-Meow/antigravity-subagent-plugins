import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { normalizeAnthropicBaseUrl } from "./modelFetcher.js";
import { scrubSecrets } from "./secrets.js";
import type {
  AuthMode, ClaudeSettingsDefault, CustomEndpointStored, ModelCatalogItem, PanelState,
  ProviderInfo, SharedConfigOverride, SubagentTask,
} from "./types.js";

const DEFAULT_PROVIDER = "settings_default";
const TASK_LIMIT = 50;

function readJson<Value>(file: string): Value | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Value;
  } catch {
    return undefined;
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

export function generateTaskId(): string {
  return randomUUID();
}

export function maskApiKey(key: string): string {
  return key.length <= 12 ? "****" : `${key.slice(0, 4)}****${key.slice(-4)}`;
}

type OverrideUpdate = Partial<Pick<SharedConfigOverride, "model" | "provider" | "effort" | "permissionMode">> & {
  addCustomModel?: string;
};

export type TaskRecord = SubagentTask & { cancelled?: boolean };

export class StateStore {
  private readonly settingsPath = path.join(os.homedir(), ".claude", "settings.json");
  private readonly outputsDir: string;
  private readonly configFile: string;
  private readonly tasksFile: string;
  private readonly override: SharedConfigOverride;
  private tasks: TaskRecord[];

  constructor(dataDir: string) {
    this.outputsDir = path.join(path.resolve(dataDir), "outputs");
    this.configFile = path.join(dataDir, "config.json");
    this.tasksFile = path.join(dataDir, "tasks.json");
    fs.mkdirSync(this.outputsDir, { recursive: true });
    this.override = {
      model: null, provider: null, effort: null, permissionMode: null,
      customModels: [], customEndpoints: [], updatedAt: null,
      ...readJson<Partial<SharedConfigOverride>>(this.configFile),
    };
    const tasks = readJson<TaskRecord[]>(this.tasksFile);
    this.tasks = Array.isArray(tasks) ? tasks.slice(0, TASK_LIMIT) : [];
  }

  private readSettings() {
    const parsed = readJson<{ model?: unknown; effortLevel?: unknown; env?: Record<string, unknown> }>(this.settingsPath);
    const env = parsed?.env ?? {};
    const model = text(parsed?.model);
    const aliases: Record<string, string> = {};
    for (const alias of ["fable", "opus", "sonnet", "haiku"]) {
      const mapped = text(env[`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`]);
      if (mapped) aliases[alias] = mapped;
    }
    const authToken = text(env.ANTHROPIC_AUTH_TOKEN);
    const apiKey = text(env.ANTHROPIC_API_KEY);
    const settings: ClaudeSettingsDefault = {
      model,
      resolvedModel: model && Object.hasOwn(aliases, model) ? aliases[model] : model,
      effort: text(parsed?.effortLevel),
      baseUrl: normalizeAnthropicBaseUrl(text(env.ANTHROPIC_BASE_URL) ?? "") || null,
      hasAuthToken: Boolean(authToken),
      hasApiKey: Boolean(apiKey),
      subagentModel: text(env.CLAUDE_CODE_SUBAGENT_MODEL),
      aliases,
      settingsPath: this.settingsPath,
      settingsExists: fs.existsSync(this.settingsPath),
    };
    return { settings, authToken, apiKey };
  }

  knownSecrets(): string[] {
    const { authToken, apiKey } = this.readSettings();
    return [authToken, apiKey, process.env.ANTHROPIC_AUTH_TOKEN, process.env.ANTHROPIC_API_KEY,
      ...this.override.customEndpoints.map((endpoint) => endpoint.apiKey)]
      .filter((value): value is string => Boolean(value));
  }

  private saveConfig(): void {
    this.override.updatedAt = new Date().toISOString();
    fs.writeFileSync(this.configFile, JSON.stringify(this.override, null, 2), "utf8");
  }

  findCustomEndpoint(id: string): CustomEndpointStored | undefined {
    return this.override.customEndpoints.find((endpoint) => endpoint.id === id);
  }

  saveCustomEndpoint(input: {
    id?: string; name?: string; baseUrl: string; apiKey?: string; authMode?: AuthMode; setActive?: boolean;
  }): CustomEndpointStored {
    const baseUrl = normalizeAnthropicBaseUrl(input.baseUrl);
    if (!baseUrl) throw new Error("无效的 Anthropic 接口 URL");
    const name = text(input.name);
    const slug = (input.id ?? name ?? new URL(baseUrl).host).toLowerCase().replace(/^panel_/, "")
      .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || generateTaskId();
    const id = `panel_${slug}`;
    const existing = this.findCustomEndpoint(id);
    const sameUrl = existing?.baseUrl === baseUrl;
    const endpoint: CustomEndpointStored = {
      id, name: name ?? existing?.name ?? new URL(baseUrl).host, baseUrl,
      apiKey: input.apiKey?.trim() || (sameUrl ? existing?.apiKey ?? "" : ""),
      authMode: input.authMode ?? existing?.authMode ?? "auth_token",
      fetchedModels: sameUrl ? existing?.fetchedModels ?? [] : [],
      fetchedAt: sameUrl ? existing?.fetchedAt ?? null : null,
    };
    this.override.customEndpoints = [...this.override.customEndpoints.filter((item) => item.id !== id), endpoint];
    if (input.setActive) this.override.provider = id;
    else if (input.setActive === false && this.override.provider === id) this.override.provider = null;
    this.saveConfig();
    return endpoint;
  }

  deleteCustomEndpoint(id: string): void {
    this.override.customEndpoints = this.override.customEndpoints.filter((endpoint) => endpoint.id !== id);
    if (this.override.provider === id) this.override.provider = null;
    this.saveConfig();
  }

  updateEndpointFetchedModels(endpoint: CustomEndpointStored, models: string[]): void {
    if (this.findCustomEndpoint(endpoint.id) !== endpoint) return;
    endpoint.fetchedModels = [...new Set(models)];
    endpoint.fetchedAt = new Date().toISOString();
    this.saveConfig();
  }

  updateOverride(input: OverrideUpdate): void {
    if (input.provider && input.provider !== DEFAULT_PROVIDER && !this.findCustomEndpoint(input.provider)) {
      throw new Error("找不到指定的接口");
    }
    if (input.model !== undefined) this.override.model = text(input.model);
    if (input.provider !== undefined) this.override.provider = text(input.provider);
    if (input.effort !== undefined) this.override.effort = input.effort;
    if (input.permissionMode !== undefined) this.override.permissionMode = input.permissionMode;
    const customModel = text(input.addCustomModel);
    if (customModel && !this.override.customModels.includes(customModel)) this.override.customModels.push(customModel);
    this.saveConfig();
  }

  resetOverride(): void {
    this.updateOverride({ model: null, provider: null, effort: null, permissionMode: null });
  }

  sanitizeTask(task: TaskRecord, secrets: Iterable<string> = this.knownSecrets()): TaskRecord {
    return {
      ...task,
      promptPreview: scrubSecrets(task.promptPreview, secrets),
      workdir: scrubSecrets(task.workdir, secrets),
      model: scrubSecrets(task.model, secrets),
      provider: scrubSecrets(task.provider, secrets),
      effort: scrubSecrets(task.effort, secrets),
      summary: task.summary === undefined ? undefined : scrubSecrets(task.summary, secrets),
      error: task.error === undefined ? undefined : scrubSecrets(task.error, secrets),
      outputFile: task.outputFile === undefined ? undefined : scrubSecrets(task.outputFile, secrets),
    };
  }

  private outputPath(taskId: string): string | undefined {
    return /^[a-z\d_-]+$/i.test(taskId) ? path.join(this.outputsDir, `${taskId}.txt`) : undefined;
  }

  private saveTask(task: TaskRecord): void {
    const index = this.tasks.findIndex((item) => item.taskId === task.taskId);
    if (index >= 0) this.tasks[index] = task;
    else this.tasks.unshift(task);
    this.removeOutputs(this.tasks.splice(TASK_LIMIT));
    fs.writeFileSync(this.tasksFile, JSON.stringify(this.tasks, null, 2), "utf8");
  }

  private removeOutputs(tasks: TaskRecord[]): void {
    for (const task of tasks) {
      const file = this.outputPath(task.taskId);
      if (file) fs.rmSync(file, { force: true });
    }
  }

  recordTaskStart(task: TaskRecord): void {
    this.saveTask(task);
  }

  recordTaskFinish(task: TaskRecord, output: string, secrets: Iterable<string> = this.knownSecrets()): TaskRecord {
    const file = this.outputPath(task.taskId);
    if (file) fs.writeFileSync(file, scrubSecrets(output, secrets), "utf8");
    const finished = { ...task, outputFile: file };
    this.saveTask(finished);
    return finished;
  }

  findTaskById(taskId: string): TaskRecord | undefined {
    return this.tasks.find((task) => task.taskId === taskId);
  }

  findTaskBySessionId(sessionId: string): TaskRecord | undefined {
    return this.tasks.find((task) => task.claudeSessionId === sessionId);
  }

  readTaskOutput(taskId: string): string | undefined {
    const file = this.outputPath(taskId);
    return file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  }

  clearFinishedTasks(): void {
    this.removeOutputs(this.tasks.filter((task) => task.status !== "running"));
    this.tasks = this.tasks.filter((task) => task.status === "running");
    fs.writeFileSync(this.tasksFile, JSON.stringify(this.tasks, null, 2), "utf8");
  }

  buildPanelState(claudeAvailable: boolean, claudeBinaryHint: string): PanelState {
    const { settings } = this.readSettings();
    const { customEndpoints, ...override } = this.override;
    const providers: ProviderInfo[] = [{
      id: DEFAULT_PROVIDER, name: "Claude 默认配置 (~/.claude/settings.json)", baseUrl: settings.baseUrl ?? undefined,
      authMode: settings.hasAuthToken ? "auth_token" : "api_key", isSettingsDefault: true,
      source: "settings", hasApiKey: settings.hasAuthToken || settings.hasApiKey,
    }, ...customEndpoints.map((endpoint): ProviderInfo => ({
      id: endpoint.id, name: endpoint.name, baseUrl: endpoint.baseUrl, authMode: endpoint.authMode,
      isSettingsDefault: false, source: "panel", hasApiKey: Boolean(endpoint.apiKey),
    }))];
    const provider = providers.find((item) => item.id === override.provider) ?? providers[0];
    const models = new Map<string, ModelCatalogItem>();
    const addModel = (value: unknown, source: ModelCatalogItem["source"], details?: Partial<ModelCatalogItem>) => {
      const slug = text(value);
      if (!slug) return;
      const existing = models.get(slug);
      if (existing) {
        if (!existing.alias && text(details?.alias)) existing.alias = text(details?.alias) ?? undefined;
        return;
      }
      models.set(slug, {
        slug, source, displayName: text(details?.displayName) ?? slug,
        description: text(details?.description) ?? "", alias: text(details?.alias) ?? undefined,
      });
    };
    for (const endpoint of customEndpoints) for (const model of endpoint.fetchedModels) addModel(model, "fetched");
    for (const [alias, model] of Object.entries(settings.aliases)) addModel(model, "settings", { alias });
    for (const model of [settings.resolvedModel, settings.model, settings.subagentModel]) addModel(model, "settings");
    const catalog = readJson<{ models?: unknown[] }>(path.join(os.homedir(), ".codex", "cc-switch-model-catalog.json"));
    if (Array.isArray(catalog?.models)) {
      for (const model of catalog.models) {
        const item = model as (Partial<ModelCatalogItem> & { id?: string; name?: string }) | null;
        addModel(typeof model === "string" ? model : item?.slug ?? item?.id ?? item?.name, "catalog", item ?? undefined);
      }
    }
    for (const model of override.customModels) addModel(model, "custom");
    const secrets = this.knownSecrets();
    return {
      effective: {
        model: override.model ?? settings.resolvedModel ?? settings.model ?? "sonnet",
        provider: provider.id, providerDisplayName: provider.name, providerSource: provider.source,
        baseUrl: provider.baseUrl, authMode: provider.authMode, effort: override.effort ?? settings.effort ?? "high",
        permissionMode: override.permissionMode ?? "acceptEdits",
        modelOverridden: Boolean(override.model), providerOverridden: Boolean(override.provider),
        effortOverridden: Boolean(override.effort), permissionOverridden: Boolean(override.permissionMode),
        isOverridden: Boolean(override.model || override.provider || override.effort || override.permissionMode),
      },
      override,
      claudeDefault: settings,
      providers,
      models: [...models.values()],
      customEndpoints: customEndpoints.map(({ apiKey, ...endpoint }) => ({
        ...endpoint, hasApiKey: Boolean(apiKey), apiKeyMasked: maskApiKey(apiKey),
      })),
      tasks: this.tasks.map((task) => this.sanitizeTask(task, secrets)),
      claudeAvailable, claudeBinaryHint: scrubSecrets(claudeBinaryHint, secrets), serverTime: new Date().toISOString(),
    };
  }
}
