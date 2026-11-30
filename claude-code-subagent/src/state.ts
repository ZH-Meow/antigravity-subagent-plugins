import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { normalizeAnthropicBaseUrl } from "./modelFetcher.js";
import { scrubSecrets } from "./secrets.js";
import type {
  AuthMode, ClaudeSettingsDefault, CustomEndpointStored, ModelCatalogItem, PanelState,
  ProviderInfo, SharedConfigOverride, SubagentTask,
} from "./types.js";

const DEFAULT_PROVIDER = "settings_default";
const TASK_LIMIT = 50;
const INSTANCE_ID = `${process.pid}_${randomUUID()}`;
export const API_KEY_ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const lockWait = new Int32Array(new SharedArrayBuffer(4));

type StoredConfig = SharedConfigOverride & { deletedCustomEndpointIds?: string[] };

function readJson<Value>(file: string, strict = false): Value | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Value;
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function pidExited(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 2_147_483_647) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

function staleLock(lockPath: string): boolean {
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs > 30_000
      && pidExited(Number(fs.readFileSync(lockPath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

function withFileLock<Result>(filePath: string, fn: () => Result, deadline = performance.now() + 1_500): Result {
  const lockPath = `${filePath}.lock`;
  let fd: number;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (performance.now() >= deadline) throw new Error(`等待文件锁超时：${path.basename(filePath)}`);
      if (staleLock(lockPath)) {
        withFileLock(lockPath, () => {
          if (staleLock(lockPath)) fs.unlinkSync(lockPath);
        }, deadline);
      }
      Atomics.wait(lockWait, 0, 0, Math.max(0, Math.min(20, deadline - performance.now())));
    }
  }
  try {
    fs.writeFileSync(fd, String(process.pid));
    return fn();
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lockPath);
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

export function resolveEndpointSecret(endpoint: Pick<CustomEndpointStored, "apiKey" | "apiKeyEnv">): string {
  if (!endpoint.apiKeyEnv) return endpoint.apiKey;
  const secret = process.env[endpoint.apiKeyEnv];
  if (!secret?.trim()) throw new Error(`缺少环境变量 ${endpoint.apiKeyEnv}，无法读取自定义接口密钥`);
  return secret;
}

type OverrideUpdate = Partial<Pick<SharedConfigOverride, "model" | "provider" | "effort" | "permissionMode">> & {
  addCustomModel?: string;
};

export type TaskRecord = SubagentTask & { cancelled?: boolean };

export class StateStore {
  readonly instanceId = INSTANCE_ID;
  readonly tmpDir: string;
  private readonly settingsPath = path.join(os.homedir(), ".claude", "settings.json");
  private readonly outputsDir: string;
  private readonly configFile: string;
  private readonly tasksFile: string;

  constructor(dataDir: string) {
    this.outputsDir = path.join(path.resolve(dataDir), "outputs");
    this.tmpDir = path.join(path.resolve(dataDir), "tmp");
    this.configFile = path.join(dataDir, "config.json");
    this.tasksFile = path.join(dataDir, "tasks.json");
    fs.mkdirSync(this.outputsDir, { recursive: true });
    fs.mkdirSync(this.tmpDir, { recursive: true, mode: 0o700 });
    for (const entry of fs.readdirSync(this.tmpDir, { withFileTypes: true })) {
      const match = /^settings-(\d+)-.+\.json$/.exec(entry.name);
      if (entry.isFile() && match && pidExited(Number(match[1]))) {
        fs.rmSync(path.join(this.tmpDir, entry.name), { force: true });
      }
    }
    this.readTasks();
  }

  private readConfig(): StoredConfig {
    return {
      model: null, provider: null, effort: null, permissionMode: null,
      customModels: [], customEndpoints: [], updatedAt: null,
      ...readJson<Partial<StoredConfig>>(this.configFile, true),
    };
  }

  private changeConfig<Result>(change: (config: StoredConfig) => Result): Result {
    return withFileLock(this.configFile, () => {
      const config = this.readConfig();
      const result = change(config);
      config.updatedAt = new Date().toISOString();
      writeJsonAtomic(this.configFile, config);
      return result;
    });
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
      ...this.readConfig().customEndpoints.flatMap((endpoint) => [
        endpoint.apiKey, endpoint.apiKeyEnv ? process.env[endpoint.apiKeyEnv] : undefined,
      ])]
      .filter((value): value is string => Boolean(value));
  }

  findCustomEndpoint(id: string): CustomEndpointStored | undefined {
    return this.readConfig().customEndpoints.find((endpoint) => endpoint.id === id);
  }

  saveCustomEndpoint(input: {
    id?: string; name?: string; baseUrl: string; apiKey?: string; apiKeyEnv?: string; authMode?: AuthMode; setActive?: boolean;
  }): CustomEndpointStored {
    const baseUrl = normalizeAnthropicBaseUrl(input.baseUrl);
    if (!baseUrl) throw new Error("无效的 Anthropic 接口 URL");
    const name = text(input.name);
    const requestedId = input.id?.trim();
    const slug = (name ?? new URL(baseUrl).host).toLowerCase().replace(/^panel_/, "")
      .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || generateTaskId();
    const baseId = `panel_${slug}`;
    const apiKey = text(input.apiKey);
    const apiKeyEnv = text(input.apiKeyEnv);
    if (apiKeyEnv && !API_KEY_ENV_PATTERN.test(apiKeyEnv)) throw new Error("无效的 API Key 环境变量名");
    return this.changeConfig((config) => {
      const existing = requestedId ? config.customEndpoints.find((endpoint) => endpoint.id === requestedId) : undefined;
      let id: string;
      if (existing) {
        id = existing.id;
      } else {
        const usedIds = new Set([
          ...config.customEndpoints.map((endpoint) => endpoint.id),
          ...(config.deletedCustomEndpointIds ?? []),
          ...this.loadTasks().map((task) => task.provider),
        ]);
        do {
          id = `${baseId}_${randomBytes(3).toString("hex")}`;
        } while (usedIds.has(id));
      }
      const sameUrl = existing?.baseUrl === baseUrl;
      const keepSecret = sameUrl && !apiKey && !apiKeyEnv;
      const endpoint: CustomEndpointStored = {
        id, name: name ?? existing?.name ?? new URL(baseUrl).host, baseUrl,
        apiKey: apiKeyEnv ? "" : apiKey ?? (keepSecret ? existing?.apiKey ?? "" : ""),
        apiKeyEnv: apiKeyEnv ?? (keepSecret ? existing?.apiKeyEnv : undefined),
        authMode: input.authMode ?? existing?.authMode ?? "auth_token",
        fetchedModels: sameUrl ? existing?.fetchedModels ?? [] : [],
        fetchedAt: sameUrl ? existing?.fetchedAt ?? null : null,
      };
      config.customEndpoints = [...config.customEndpoints.filter((item) => item.id !== id), endpoint];
      if (input.setActive) config.provider = id;
      else if (input.setActive === false && config.provider === id) config.provider = null;
      return endpoint;
    });
  }

  deleteCustomEndpoint(id: string): void {
    this.changeConfig((config) => {
      if (config.customEndpoints.some((endpoint) => endpoint.id === id)) {
        (config.deletedCustomEndpointIds ??= []).push(id);
      }
      config.customEndpoints = config.customEndpoints.filter((endpoint) => endpoint.id !== id);
      if (config.provider === id) config.provider = null;
    });
  }

  updateEndpointFetchedModels(endpoint: CustomEndpointStored, models: string[]): void {
    this.changeConfig((config) => {
      const current = config.customEndpoints.find((item) => item.id === endpoint.id);
      if (!current || current.baseUrl !== endpoint.baseUrl || current.authMode !== endpoint.authMode
        || current.apiKey !== endpoint.apiKey || current.apiKeyEnv !== endpoint.apiKeyEnv) return;
      current.fetchedModels = [...new Set(models)];
      current.fetchedAt = new Date().toISOString();
    });
  }

  updateOverride(input: OverrideUpdate): void {
    this.changeConfig((config) => {
      if (input.provider && input.provider !== DEFAULT_PROVIDER && !config.customEndpoints.some((endpoint) => endpoint.id === input.provider)) {
        throw new Error("找不到指定的接口");
      }
      if (input.model !== undefined) config.model = text(input.model);
      if (input.provider !== undefined) config.provider = text(input.provider);
      if (input.effort !== undefined) config.effort = input.effort;
      if (input.permissionMode !== undefined) config.permissionMode = input.permissionMode;
      const customModel = text(input.addCustomModel);
      if (customModel && !config.customModels.includes(customModel)) config.customModels.push(customModel);
    });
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

  private mutateTask(task: TaskRecord, output?: string, exclusiveSessionId?: string, allowTakeover = false): void {
    withFileLock(this.tasksFile, () => {
      const tasks = this.loadTasks();
      if (exclusiveSessionId) {
        const changed = this.markOrphanTasks(tasks);
        const conflict = tasks.find((item) => item.taskId !== task.taskId && item.status === "running"
          && (item.claudeSessionId === exclusiveSessionId || item.parentSessionId === exclusiveSessionId));
        if (conflict) {
          if (changed) writeJsonAtomic(this.tasksFile, tasks);
          throw new Error(`会话 ${exclusiveSessionId} 已有正在运行的任务（任务 ID: ${conflict.taskId}），请等待其完成或先取消后再续接`);
        }
        for (const lost of tasks) {
          if (lost.taskId === task.taskId || lost.status !== "lost" || lost.takenOverByTaskId
            || (lost.claudeSessionId !== exclusiveSessionId && lost.parentSessionId !== exclusiveSessionId)) continue;
          if (!allowTakeover) {
            if (changed) writeJsonAtomic(this.tasksFile, tasks);
            throw new Error(`会话 ${exclusiveSessionId} 存在已失去跟踪的失联任务（任务 ID: ${lost.taskId}），原后台进程可能仍在运行；请确认原进程已停止后传 allow_takeover: true 显式接管续接`);
          }
          lost.takenOverByTaskId = task.taskId;
        }
      }
      const index = tasks.findIndex((item) => item.taskId === task.taskId);
      if (index >= 0) tasks[index] = { ...tasks[index], ...task };
      else tasks.unshift(task);
      if (task.outputFile && output !== undefined) fs.writeFileSync(task.outputFile, output, { mode: 0o600 });
      let finishedCount = 0;
      const removed: TaskRecord[] = [];
      const retained = tasks.filter((item) => {
        if (item.status === "running" || item.status === "lost" || ++finishedCount <= TASK_LIMIT) return true;
        removed.push(item);
        return false;
      });
      writeJsonAtomic(this.tasksFile, retained);
      this.removeOutputs(removed);
    });
  }

  private loadTasks(): TaskRecord[] {
    return readJson<TaskRecord[]>(this.tasksFile, true) ?? [];
  }

  private isOrphan(task: TaskRecord) {
    return task.status === "running" && task.instanceId
      && pidExited(Number(task.instanceId.split("_", 1)[0]));
  }

  private markOrphanTasks(tasks: TaskRecord[]): boolean {
    const finishedAt = new Date().toISOString();
    let changed = false;
    for (const task of tasks) {
      if (!this.isOrphan(task)) continue;
      task.status = "lost";
      task.finishedAt = finishedAt;
      task.error = "负责运行任务的 MCP 服务进程已退出，已失去进程跟踪（后台子进程是否停止仍未知）";
      changed = true;
    }
    return changed;
  }

  private readTasks(): TaskRecord[] {
    const tasks = this.loadTasks();
    if (!tasks.some(this.isOrphan)) return tasks;
    return withFileLock(this.tasksFile, () => {
      const current = this.loadTasks();
      if (this.markOrphanTasks(current)) writeJsonAtomic(this.tasksFile, current);
      return current;
    });
  }

  private removeOutputs(tasks: TaskRecord[]): void {
    for (const task of tasks) {
      const file = this.outputPath(task.taskId);
      if (file) fs.rmSync(file, { force: true });
    }
  }

  recordTaskStart(task: TaskRecord, exclusiveSessionId?: string, allowTakeover = false): void {
    this.mutateTask(task, undefined, exclusiveSessionId, allowTakeover);
  }

  recordTaskFinish(task: TaskRecord, output: string, secrets: Iterable<string> = this.knownSecrets()): TaskRecord {
    const finished = { ...task, outputFile: this.outputPath(task.taskId) };
    this.mutateTask(finished, scrubSecrets(output, secrets));
    return finished;
  }

  findTaskById(taskId: string): TaskRecord | undefined {
    return this.readTasks().find((task) => task.taskId === taskId);
  }

  findTaskBySessionId(sessionId: string): TaskRecord | undefined {
    return this.readTasks().find((task) => task.claudeSessionId === sessionId);
  }

  readTaskOutput(taskId: string): string | undefined {
    const file = this.outputPath(taskId);
    return file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  }

  clearFinishedTasks(scope: "finished" | "lost" = "finished"): void {
    this.readTasks();
    withFileLock(this.tasksFile, () => {
      const tasks = this.loadTasks();
      const shouldRemove = (task: TaskRecord) =>
        scope === "lost"
          ? task.status === "lost"
          : task.status === "completed" || task.status === "failed";
      writeJsonAtomic(this.tasksFile, tasks.filter((task) => !shouldRemove(task)));
      this.removeOutputs(tasks.filter(shouldRemove));
    });
  }

  buildPanelState(claudeAvailable: boolean, claudeBinaryHint: string): PanelState {
    const { settings } = this.readSettings();
    const { customEndpoints, deletedCustomEndpointIds: _deletedCustomEndpointIds, ...override } = this.readConfig();
    const providers: ProviderInfo[] = [{
      id: DEFAULT_PROVIDER, name: "Claude 默认配置 (~/.claude/settings.json)", baseUrl: settings.baseUrl ?? undefined,
      authMode: settings.hasAuthToken ? "auth_token" : "api_key", isSettingsDefault: true,
      source: "settings", hasApiKey: settings.hasAuthToken || settings.hasApiKey,
    }, ...customEndpoints.map((endpoint): ProviderInfo => ({
      id: endpoint.id, name: endpoint.name, baseUrl: endpoint.baseUrl, authMode: endpoint.authMode,
      isSettingsDefault: false, source: "panel", hasApiKey: Boolean(endpoint.apiKeyEnv || endpoint.apiKey),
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
        ...endpoint, hasApiKey: Boolean(endpoint.apiKeyEnv || apiKey), apiKeyMasked: apiKey ? maskApiKey(apiKey) : "",
      })),
      tasks: this.readTasks().map((task) => this.sanitizeTask(task, secrets)),
      claudeAvailable, claudeBinaryHint: scrubSecrets(claudeBinaryHint, secrets), serverTime: new Date().toISOString(),
    };
  }
}
