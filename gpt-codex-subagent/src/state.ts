import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { parse as parseToml } from "smol-toml";
import { normalizeBaseUrl } from "./modelFetcher.js";
import { scrubSecrets } from "./secrets.js";
import type {
  CodexDefaultConfig,
  CustomEndpointStored,
  CustomEndpointView,
  EffectiveConfig,
  ModelCatalogItem,
  PanelState,
  ProviderInfo,
  ReasoningEffort,
  ReviewStatus,
  ScopeCheckResult,
  ScopeConflictWarning,
  SharedConfigOverride,
  SubagentTask,
  TaskDetailPayload,
  TaskEvent,
  TaskHandoff,
  TaskPreset,
} from "./types.js";

const VALID_EFFORTS = new Set<string>([
  "low",
  "medium",
  "high",
  "xhigh",
  "ultra",
  "max",
]);

const MAX_TASKS = 200;
const MAX_EVENT_BYTES = 2 * 1024 * 1024;
const INSTANCE_ID = `${process.pid}_${crypto.randomUUID()}`;
const LOCK_MAX_AGE_MS = 30_000;
const LOCK_WAIT_MS = 750;
const LOCK_BACKOFF = new Int32Array(new SharedArrayBuffer(4));
const TASK_STATUSES = new Set(["running", "cancelling", "completed", "cancelled", "timed_out", "failed", "lost"]);
const isActive = (task: SubagentTask) => task.status === "running" || task.status === "cancelling";
const pendingReview = (task: SubagentTask) => task.status === "completed" &&
  (task.reviewStatus === "pending" || task.reviewStatus === "unreviewed");
const OPENAI_BASE_URL = "https://api.openai.com/v1";

export const BUILTIN_PRESETS: TaskPreset[] = [
  { id: "quick_fix", name: "快速小修", description: "小范围修复并验证", builtin: true,
    mode: "implement", reasoningEffort: "low", sandbox: "workspace-write", timeoutSec: 180, validation: "targeted" },
  { id: "daily_code", name: "日常编码", description: "实现功能并运行相关检查", builtin: true,
    mode: "implement", reasoningEffort: "medium", sandbox: "workspace-write", timeoutSec: 600, validation: "targeted" },
  { id: "deep_solve", name: "深度攻坚", description: "排查复杂问题并验证修复", builtin: true,
    mode: "implement", reasoningEffort: "xhigh", sandbox: "workspace-write", timeoutSec: 1200, validation: "targeted" },
  { id: "readonly_analysis", name: "只读分析", description: "分析代码与问题根因", builtin: true,
    mode: "research", reasoningEffort: "high", sandbox: "read-only", timeoutSec: 600, validation: "none" },
  { id: "code_review", name: "独立审查", description: "独立检查变更和回归风险", builtin: true,
    mode: "review", reasoningEffort: "high", sandbox: "read-only", timeoutSec: 600, validation: "none" },
  { id: "ephemeral_ask", name: "无痕咨询", description: "只读问答，不保存输出和事件", builtin: true,
    mode: "free", reasoningEffort: "medium", sandbox: "read-only", timeoutSec: 300, validation: "none", ephemeral: true },
];

export function getCodexHome(): string {
  return process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
}

function scrubData<Value>(value: Value, secrets: string[]): Value {
  return JSON.parse(JSON.stringify(value, (_key, entry) =>
    typeof entry === "string" ? scrubSecrets(entry, secrets) : entry));
}

function normalizedPath(value: string): string {
  const normalized = path.posix.normalize(value.replaceAll("\\", "/")).replace(/\/$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function readJson<T>(filePath: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new Error(`无法读取 ${path.basename(filePath)}（文件不可读或 JSON 无效）`);
  }
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    return readJson<T>(filePath) ?? null;
  } catch {
    return null;
  }
}

function writeAtomic(filePath: string, text: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(tmpPath, filePath);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  writeAtomic(filePath, JSON.stringify(data, null, 2));
}

function ownerIsAlive(instanceId?: string): boolean {
  const pid = Number(instanceId?.match(/^(\d+)_/)?.[1]);
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function recoverStaleLock(lockPath: string): void {
  try {
    const stat = fs.statSync(lockPath);
    if (Date.now() - stat.mtimeMs < LOCK_MAX_AGE_MS) return;
    const owner = fs.readFileSync(lockPath, "utf8");
    if (ownerIsAlive(owner)) return;

    const recoveryPath = `${lockPath}.${stat.mtimeMs}.recovering`;
    let recovery: number;
    try {
      recovery = fs.openSync(recoveryPath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      recoverStaleLock(recoveryPath);
      return;
    }
    try {
      fs.writeFileSync(recovery, INSTANCE_ID, "utf8");
      const current = fs.statSync(lockPath);
      if (current.mtimeMs === stat.mtimeMs && fs.readFileSync(lockPath, "utf8") === owner) {
        fs.unlinkSync(lockPath);
      }
    } finally {
      fs.closeSync(recovery);
      fs.unlinkSync(recoveryPath);
    }
  } catch (error) {
    if (!isMissing(error) && (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

function withFileLock<T>(filePath: string, operation: () => T): T {
  const lockPath = `${filePath}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd: number;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      recoverStaleLock(lockPath);
      if (Date.now() >= deadline) throw new Error(`状态文件正被其他实例使用：${path.basename(filePath)}`);
      Atomics.wait(LOCK_BACKOFF, 0, 0, 10 + Math.floor(Math.random() * 15));
    }
  }
  try {
    fs.writeFileSync(fd, INSTANCE_ID, "utf8");
    return operation();
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lockPath);
  }
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 12) return "****";
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-3)}`;
}

export function sanitizeEndpointId(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (cleaned) {
    return cleaned.startsWith("panel_") ? cleaned : `panel_${cleaned}`;
  }
  return `panel_${crypto.randomBytes(3).toString("hex")}`;
}

export function generateTaskId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    "_",
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("");
  const rand = crypto.randomBytes(3).toString("hex");
  return `${stamp}_${rand}`;
}

export class StateStore {
  readonly instanceId = INSTANCE_ID;
  private readonly dataDir: string;
  private readonly configPath: string;
  private readonly tasksPath: string;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.configPath = path.join(this.dataDir, "shared-config.json");
    this.tasksPath = path.join(this.dataDir, "tasks.json");
    fs.mkdirSync(this.dataDir, { recursive: true });
    try {
      this.cleanupStaleRunningTasks();
    } catch {
      console.error("无法清理历史运行状态。任务存储将保留原样，读取或写入错误会由 MCP 工具报告。");
    }
  }

  private cleanupStaleRunningTasks(): void {
    if (!this.readTasks().some((task) => isActive(task) && !ownerIsAlive(task.instanceId))) return;
    withFileLock(this.tasksPath, () => {
      const tasks = this.readTasks();
      const secrets = this.knownSecrets();
      if (this.markStaleRunningTasks(tasks, secrets)) this.writeTasks(tasks, secrets);
    });
  }

  private markStaleRunningTasks(tasks: SubagentTask[], secrets: string[]): boolean {
    const stale = tasks.filter((task) => isActive(task) && !ownerIsAlive(task.instanceId));
    const now = Date.now();
    for (const task of stale) {
      task.status = "lost";
      task.finishedAt = new Date(now).toISOString();
      task.durationSec = Math.max(0, (now - Date.parse(task.startedAt)) / 1000);
      task.error = "负责运行任务的 MCP 进程已退出，已失去进程跟踪（后台子进程是否停止仍未知）";
      if (task.ephemeral) continue;
      task.outputFile = this.taskOutputPath(task.taskId);
      fs.mkdirSync(path.dirname(task.outputFile), { recursive: true });
      try {
        fs.writeFileSync(task.outputFile, scrubSecrets(task.error, secrets), {
          encoding: "utf8", mode: 0o600, flag: "wx",
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    return stale.length > 0;
  }

  readCodexAuthKey(): string | null {
    const authPath = path.join(getCodexHome(), "auth.json");
    const parsed = readJsonSafe<Record<string, unknown>>(authPath);
    if (parsed && typeof parsed.OPENAI_API_KEY === "string" && parsed.OPENAI_API_KEY.trim()) {
      return parsed.OPENAI_API_KEY.trim();
    }
    return process.env.OPENAI_API_KEY?.trim() || null;
  }

  resolveCustomEndpointKey(endpoint: CustomEndpointStored): string {
    if (!endpoint.apiKeyEnv) return endpoint.apiKey.trim();
    const key = process.env[endpoint.apiKeyEnv]?.trim();
    if (!key) throw new Error(`接口 ${endpoint.name} 缺少凭证：请设置环境变量 ${endpoint.apiKeyEnv}`);
    return key;
  }

  resolveCodexProviderAuth(providerId: string): {
    baseUrl?: string;
    apiKey?: string;
    authHint?: string;
    error?: string;
    providerFound: boolean;
  } {
    const isOpenAI = providerId === "openai";
    let settings: Record<string, unknown> | undefined;
    try {
      const raw = fs.readFileSync(path.join(getCodexHome(), "config.toml"), "utf8");
      const providers = parseToml(raw).model_providers as Record<string, unknown> | undefined;
      const config = providers && Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
      if (config && typeof config === "object" && !Array.isArray(config)) {
        settings = config as Record<string, unknown>;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return {
          providerFound: isOpenAI,
          baseUrl: isOpenAI ? OPENAI_BASE_URL : undefined,
          error: "无法读取 ~/.codex/config.toml 中的提供商配置",
        };
      }
    }

    if (!settings && !isOpenAI) return { providerFound: false };
    const configuredUrl = typeof settings?.base_url === "string" ? settings.base_url.trim() : "";
    const baseUrl = configuredUrl || (isOpenAI ? OPENAI_BASE_URL : undefined);
    const provider = { providerFound: true, baseUrl };
    for (const field of ["env_key", "bearer_token_env_var"]) {
      const value = settings?.[field];
      if (typeof value !== "string" || !value.trim()) continue;
      const envName = value.trim();
      const apiKey = process.env[envName]?.trim();
      return apiKey
        ? { ...provider, apiKey, authHint: envName }
        : { ...provider, error: `提供商 ${providerId} 缺少凭证：请设置环境变量 ${envName} 或在面板中配置接口 Key` };
    }
    const bearerToken = settings?.experimental_bearer_token;
    if (typeof bearerToken === "string" && bearerToken.trim()) {
      return { ...provider, apiKey: bearerToken.trim(), authHint: "experimental_bearer_token" };
    }

    const normalizedUrl = isOpenAI && baseUrl ? normalizeBaseUrl(baseUrl) : "";
    if (normalizedUrl && new URL(normalizedUrl).origin === "https://api.openai.com") {
      const apiKey = this.readCodexAuthKey();
      return apiKey
        ? { ...provider, apiKey, authHint: "auth.json / OPENAI_API_KEY" }
        : { ...provider, error: "提供商 openai 缺少凭证：请设置 OPENAI_API_KEY 或在面板中配置接口 Key" };
    }
    return { ...provider, error: `提供商 ${providerId} 缺少凭证：请在提供商配置中设置凭证或在面板中配置接口 Key` };
  }

  knownSecrets(): string[] {
    const secrets = new Set<string>();
    const authKey = this.readCodexAuthKey();
    if (authKey) secrets.add(authKey);
    if (process.env.OPENAI_API_KEY?.trim()) secrets.add(process.env.OPENAI_API_KEY.trim());
    try {
      for (const endpoint of this.readOverride().customEndpoints) {
        if (endpoint.apiKey.trim()) secrets.add(endpoint.apiKey);
        const envKey = endpoint.apiKeyEnv && process.env[endpoint.apiKeyEnv]?.trim();
        if (envKey) secrets.add(envKey);
      }
    } catch {
      // Task storage and error reporting remain available if configuration is unreadable.
    }
    try {
      const raw = fs.readFileSync(path.join(getCodexHome(), "config.toml"), "utf8");
      const config = parseToml(raw);
      for (const provider of Object.values(config.model_providers ?? {})) {
        if (!provider || typeof provider !== "object") continue;
        const settings = provider as Record<string, unknown>;
        for (const field of ["env_key", "bearer_token_env_var"]) {
          const name = settings[field];
          const envKey = typeof name === "string" ? process.env[name.trim()]?.trim() : undefined;
          if (envKey) secrets.add(envKey);
        }
        if (typeof settings.experimental_bearer_token === "string") {
          secrets.add(settings.experimental_bearer_token);
        }
      }
    } catch {
      // Codex can also run without a config.toml file.
    }
    return [...secrets];
  }

  readOverride(): SharedConfigOverride {
    const parsed = readJson<Partial<SharedConfigOverride>>(this.configPath);
    if (parsed !== undefined && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) {
      throw new Error("shared-config.json 格式无效");
    }
    const effort =
      typeof parsed?.reasoningEffort === "string" &&
      VALID_EFFORTS.has(parsed.reasoningEffort)
        ? (parsed.reasoningEffort as ReasoningEffort)
        : null;

    const endpoints: CustomEndpointStored[] = [];
    if (Array.isArray(parsed?.customEndpoints)) {
      for (const raw of parsed.customEndpoints) {
        if (!raw || typeof raw !== "object") continue;
        const ep = raw as Partial<CustomEndpointStored>;
        if (typeof ep.id !== "string" || !ep.id.trim()) continue;
        if (typeof ep.baseUrl !== "string" || !ep.baseUrl.trim()) continue;
        let baseUrl: string;
        try {
          baseUrl = normalizeBaseUrl(ep.baseUrl);
        } catch {
          continue;
        }
        if (!baseUrl) continue;
        endpoints.push({
          id: ep.id.trim(),
          name:
            typeof ep.name === "string" && ep.name.trim()
              ? ep.name.trim()
              : ep.id.trim(),
          baseUrl,
          apiKey: typeof ep.apiKey === "string" ? ep.apiKey : "",
          apiKeyEnv: typeof ep.apiKeyEnv === "string" ? ep.apiKeyEnv.trim() || undefined : undefined,
          wireApi: "responses",
          fetchedModels: Array.isArray(ep.fetchedModels)
            ? ep.fetchedModels.filter(
                (m): m is string => typeof m === "string" && m.trim().length > 0,
              )
            : [],
          fetchedAt: typeof ep.fetchedAt === "string" ? ep.fetchedAt : null,
        });
      }
    }

    return {
      model:
        typeof parsed?.model === "string" && parsed.model.trim()
          ? parsed.model.trim()
          : null,
      provider:
        typeof parsed?.provider === "string" && parsed.provider.trim()
          ? parsed.provider.trim()
          : null,
      reasoningEffort: effort,
      activePresetId: typeof parsed?.activePresetId === "string" ? parsed.activePresetId.trim() || null : null,
      customPresets: Array.isArray(parsed?.customPresets)
        ? parsed.customPresets.filter((preset) => typeof preset?.id === "string" && preset.id.trim()) : [],
      customModels: Array.isArray(parsed?.customModels)
        ? parsed.customModels.filter(
            (m): m is string => typeof m === "string" && m.trim().length > 0,
          )
        : [],
      customEndpoints: endpoints,
      deletedEndpointIds: Array.isArray(parsed?.deletedEndpointIds)
        ? parsed.deletedEndpointIds.filter((id) => typeof id === "string")
        : [],
      updatedAt:
        typeof parsed?.updatedAt === "string" ? parsed.updatedAt : null,
    };
  }

  findCustomEndpoint(id?: string | null): CustomEndpointStored | undefined {
    if (!id) return undefined;
    const trimmed = id.trim();
    return this.readOverride().customEndpoints.find((ep) => ep.id === trimmed);
  }

  saveCustomEndpoint(input: {
    id?: string;
    name?: string;
    baseUrl: string;
    apiKey?: string;
    apiKeyEnv?: string;
    fetchedModels?: string[];
    setActive?: boolean;
  }): CustomEndpointStored {
    return withFileLock(this.configPath, () => this.saveEndpointLocked(input));
  }

  private saveEndpointLocked(input: Parameters<StateStore["saveCustomEndpoint"]>[0]): CustomEndpointStored {
    const current = this.readOverride();
    const normalizedUrl = normalizeBaseUrl(input.baseUrl);
    if (!normalizedUrl) {
      throw new Error("Base URL 不能为空");
    }

    const existing = input.id
      ? current.customEndpoints.find((ep) => ep.id === input.id!.trim())
      : undefined;

    const displayName =
      input.name?.trim() ||
      existing?.name ||
      (() => {
        try {
          return new URL(normalizedUrl).host;
        } catch {
          return "自定义 ChatGPT";
        }
      })();

    let finalId = existing?.id ?? "";
    if (!existing) {
      const baseId = sanitizeEndpointId(input.id || displayName);
      const usedIds = new Set(current.deletedEndpointIds);
      for (const endpoint of current.customEndpoints) usedIds.add(endpoint.id);
      for (const provider of this.readCodexToml().providers) usedIds.add(provider.id);
      do {
        finalId = `${baseId}_${crypto.randomBytes(3).toString("hex")}`;
      } while (usedIds.has(finalId));
    }

    const sameAddress = existing?.baseUrl === normalizedUrl;
    const apiKeyEnv = input.apiKeyEnv === undefined
      ? (sameAddress ? existing.apiKeyEnv : undefined)
      : input.apiKeyEnv.trim() || undefined;
    const nextApiKey = apiKeyEnv ? "" : input.apiKey?.trim() || (sameAddress ? existing.apiKey : "");

    const record: CustomEndpointStored = {
      id: finalId,
      name: displayName,
      baseUrl: normalizedUrl,
      apiKey: nextApiKey,
      apiKeyEnv,
      wireApi: "responses",
      fetchedModels:
        input.fetchedModels !== undefined
          ? input.fetchedModels
          : sameAddress ? existing.fetchedModels : [],
      fetchedAt:
        input.fetchedModels !== undefined
          ? new Date().toISOString()
          : sameAddress ? existing.fetchedAt : null,
    };

    const idx = current.customEndpoints.findIndex((ep) => ep.id === finalId);
    if (idx >= 0) {
      current.customEndpoints[idx] = record;
    } else {
      current.customEndpoints.unshift(record);
    }

    if (input.setActive) {
      current.provider = record.id;
    }
    current.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.configPath, current);
    return record;
  }

  updateEndpointFetchedModels(expected: CustomEndpointStored, models: string[], resolvedBaseUrl: string): void {
    withFileLock(this.configPath, () => {
      const current = this.readOverride();
      const ep = current.customEndpoints.find((item) => item.id === expected.id);
      if (!ep || ep.baseUrl !== expected.baseUrl || ep.apiKey !== expected.apiKey || ep.apiKeyEnv !== expected.apiKeyEnv) return;
      ep.baseUrl = resolvedBaseUrl;
      ep.fetchedModels = models;
      ep.fetchedAt = new Date().toISOString();
      current.updatedAt = ep.fetchedAt;
      writeJsonAtomic(this.configPath, current);
    });
  }

  deleteCustomEndpoint(id: string): boolean {
    return withFileLock(this.configPath, () => this.deleteEndpointLocked(id));
  }

  private deleteEndpointLocked(id: string): boolean {
    const current = this.readOverride();
    const before = current.customEndpoints.length;
    current.customEndpoints = current.customEndpoints.filter(
      (ep) => ep.id !== id,
    );
    if (current.customEndpoints.length === before) return false;
    current.deletedEndpointIds.push(id);
    if (current.provider === id) {
      current.provider = null;
    }
    current.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.configPath, current);
    return true;
  }

  getPresets(override = this.readOverride()): TaskPreset[] {
    return [...BUILTIN_PRESETS, ...(override.customPresets ?? [])];
  }

  findPreset(id: string): TaskPreset | undefined {
    return this.getPresets().find((preset) => preset.id === id.trim());
  }

  applyPreset(presetId: string): SharedConfigOverride {
    return withFileLock(this.configPath, () => {
      const preset = this.findPreset(presetId);
      if (!preset) throw new Error("未知预设：" + presetId);
      const { model, provider, reasoningEffort } = preset;
      return this.updateOverrideLocked({ model, provider, reasoningEffort, activePresetId: preset.id });
    });
  }

  updateOverride(patch: {
    activePresetId?: string | null;
    customPresets?: TaskPreset[];
    model?: string | null;
    provider?: string | null;
    reasoningEffort?: string | null;
    addCustomModel?: string;
  }): SharedConfigOverride {
    return withFileLock(this.configPath, () => this.updateOverrideLocked(patch));
  }

  private updateOverrideLocked(patch: Parameters<StateStore["updateOverride"]>[0]): SharedConfigOverride {
    const current = this.readOverride();
    if (patch.activePresetId !== undefined) current.activePresetId = patch.activePresetId?.trim() || null;
    if (patch.customPresets !== undefined) current.customPresets = patch.customPresets;
    if (patch.model !== undefined) {
      const m = patch.model ? patch.model.trim() : null;
      current.model = m || null;
      if (m && !current.customModels.includes(m)) {
        current.customModels = [m, ...current.customModels].slice(0, 30);
      }
    }
    if (patch.addCustomModel && patch.addCustomModel.trim()) {
      const cm = patch.addCustomModel.trim();
      if (!current.customModels.includes(cm)) {
        current.customModels = [cm, ...current.customModels].slice(0, 30);
      }
    }
    if (patch.provider !== undefined) {
      const p = patch.provider ? patch.provider.trim() : null;
      current.provider = p && p !== "codex_default" ? p : null;
    }
    if (patch.reasoningEffort !== undefined) {
      const e = patch.reasoningEffort ? patch.reasoningEffort.trim() : null;
      if (!e || e === "inherit" || e === "codex_default") {
        current.reasoningEffort = null;
      } else if (VALID_EFFORTS.has(e)) {
        current.reasoningEffort = e as ReasoningEffort;
      }
    }
    current.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.configPath, current);
    return current;
  }

  resetOverride(): SharedConfigOverride {
    return withFileLock(this.configPath, () => this.resetOverrideLocked());
  }

  private resetOverrideLocked(): SharedConfigOverride {
    const current = this.readOverride();
    const next: SharedConfigOverride = {
      model: null,
      provider: null,
      reasoningEffort: null,
      customModels: current.customModels,
      activePresetId: null,
      customPresets: current.customPresets,
      customEndpoints: current.customEndpoints,
      deletedEndpointIds: current.deletedEndpointIds,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(this.configPath, next);
    return next;
  }

  readCodexToml(): {
    codexDefault: CodexDefaultConfig;
    providers: ProviderInfo[];
  } {
    const codexConfigPath = path.join(getCodexHome(), "config.toml");
    const codexDefault: CodexDefaultConfig = {
      model: null,
      provider: null,
      reasoningEffort: null,
      configPath: codexConfigPath,
      configExists: false,
    };
    const providers: ProviderInfo[] = [];

    try {
      if (fs.existsSync(codexConfigPath)) {
        codexDefault.configExists = true;
        const raw = fs.readFileSync(codexConfigPath, "utf8");
        const parsed = parseToml(raw) as Record<string, unknown>;
        if (typeof parsed.model === "string" && parsed.model.trim()) {
          codexDefault.model = parsed.model.trim();
        }
        if (
          typeof parsed.model_provider === "string" &&
          parsed.model_provider.trim()
        ) {
          codexDefault.provider = parsed.model_provider.trim();
        }
        if (
          typeof parsed.model_reasoning_effort === "string" &&
          parsed.model_reasoning_effort.trim()
        ) {
          codexDefault.reasoningEffort = parsed.model_reasoning_effort.trim();
        }

        const mp = parsed.model_providers as
          | Record<string, Record<string, unknown>>
          | undefined;
        if (mp && typeof mp === "object") {
          for (const [id, cfg] of Object.entries(mp)) {
            if (!cfg || typeof cfg !== "object") continue;
            providers.push({
              id,
              name: typeof cfg.name === "string" ? cfg.name : id,
              wireApi: "responses",
              baseUrl: (typeof cfg.base_url === "string" && cfg.base_url.trim()) ||
                (id === "openai" ? OPENAI_BASE_URL : undefined),
              isCodexDefault: codexDefault.provider === id,
              source: "codex",
            });
          }
        }
      }
    } catch {
      // Fall back gracefully if config.toml has syntax issues
    }

    if (!providers.some((p) => p.id === "openai")) {
      providers.push({
        id: "openai",
        name: "openai (官方默认)",
        wireApi: "responses",
        baseUrl: OPENAI_BASE_URL,
        isCodexDefault: !codexDefault.provider || codexDefault.provider === "openai",
        source: "builtin",
      });
    }

    return { codexDefault, providers };
  }

  getAllProviders(
    codexProviders: ProviderInfo[],
    override: SharedConfigOverride,
  ): ProviderInfo[] {
    const panelProviders: ProviderInfo[] = override.customEndpoints.map((ep) => ({
      id: ep.id,
      name: ep.name,
      wireApi: ep.wireApi,
      baseUrl: ep.baseUrl,
      isCodexDefault: false,
      source: "panel",
      hasApiKey: Boolean(ep.apiKeyEnv ? process.env[ep.apiKeyEnv]?.trim() : ep.apiKey),
    }));
    return [...panelProviders, ...codexProviders];
  }

  readModelCatalog(
    codexDefault: CodexDefaultConfig,
    override: SharedConfigOverride,
    effectiveProviderId: string,
  ): ModelCatalogItem[] {
    const codexHome = getCodexHome();
    const seen = new Map<string, ModelCatalogItem>();

    const defaultId = codexDefault.provider || "openai";
    const addModel = (item: ModelCatalogItem) => {
      const slug = item.slug.trim();
      if (!slug) return;
      const endpointId = item.endpointId ?? (item.source === "custom" ? effectiveProviderId : defaultId);
      const endpointName = item.endpointName ?? override.customEndpoints.find((ep) => ep.id === endpointId)?.name ?? endpointId;
      const key = JSON.stringify([endpointId, slug]);
      const existing = seen.get(key);
      if (existing) {
        existing.supportedReasoningLevels ??= item.supportedReasoningLevels;
      } else {
        seen.set(key, { ...item, slug, endpointId, endpointName, isCurrentProvider: endpointId === effectiveProviderId });
      }
    };

    for (const ep of override.customEndpoints) {
      for (const m of ep.fetchedModels) {
        addModel({
          endpointId: ep.id,
          endpointName: ep.name,
          slug: m,
          displayName: m,
          description: `已缓存自「${ep.name}」`,
          source: "fetched",
        });
      }
    }

    // 3. Ensure codex config.toml default model is visible
    if (codexDefault.model) {
      addModel({
        slug: codexDefault.model,
        displayName: codexDefault.model,
        description: "当前 Codex config.toml 默认模型",
        defaultReasoningLevel: codexDefault.reasoningEffort ?? "medium",
        source: "config",
      });
    }

    // 4. Local Codex caches
    const readCatalogFile = (
      filePath: string,
      source: "cache" | "cc-switch",
    ) => {
      const data = readJsonSafe<unknown>(filePath);
      const list = Array.isArray(data)
        ? data
        : data &&
            typeof data === "object" &&
            Array.isArray((data as { models?: unknown[] }).models)
          ? (data as { models: unknown[] }).models
          : [];

      for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        const m = entry as Record<string, unknown>;
        if (m.visibility === "hide") continue;
        const slug =
          typeof m.slug === "string"
            ? m.slug
            : typeof m.id === "string"
              ? m.id
              : "";
        if (!slug) continue;
        const supportedRaw = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels
          : [];
        const supported = supportedRaw
          .map((x) => {
            if (typeof x === "string") return x;
            if (x && typeof x === "object" && "effort" in x) {
              return String((x as { effort: unknown }).effort);
            }
            return "";
          })
          .filter(Boolean);

        addModel({
          slug,
          displayName:
            typeof m.display_name === "string" && m.display_name.trim()
              ? m.display_name.trim()
              : slug,
          description:
            typeof m.description === "string" && m.description.trim()
              ? m.description.trim()
              : "Codex agentic coding model.",
          defaultReasoningLevel:
            typeof m.default_reasoning_level === "string"
              ? m.default_reasoning_level
              : undefined,
          supportedReasoningLevels: supported.length ? supported : undefined,
          source,
        });
      }
    };

    readCatalogFile(path.join(codexHome, "models_cache.json"), "cache");
    readCatalogFile(
      path.join(codexHome, "cc-switch-model-catalog.json"),
      "cc-switch",
    );

    // 5. User-saved custom models
    for (const cm of override.customModels) {
      addModel({
        slug: cm,
        displayName: cm,
        description: "自定义模型",
        defaultReasoningLevel: "medium",
        source: "custom",
      });
    }

    if (override.model) {
      addModel({
        slug: override.model,
        displayName: override.model,
        description: "面板覆盖模型",
        defaultReasoningLevel: "medium",
        source: "custom",
      });
    }

    return [...seen.values()].sort((left, right) => Number(right.isCurrentProvider) - Number(left.isCurrentProvider));
  }

  resolveEffective(
    override: SharedConfigOverride,
    codexDefault: CodexDefaultConfig,
    providers: ProviderInfo[],
  ): EffectiveConfig {
    const model = override.model || codexDefault.model || "gpt-5.5";
    const provider = override.provider || codexDefault.provider || "openai";
    const reasoningEffort =
      override.reasoningEffort || codexDefault.reasoningEffort || "medium";
    const providerObj = providers.find((p) => p.id === provider);
    const wireApi = providerObj?.wireApi || "responses";

    const modelOverridden = Boolean(override.model);
    const providerOverridden = Boolean(override.provider);
    const effortOverridden = Boolean(override.reasoningEffort);

    return {
      model,
      provider,
      providerDisplayName: providerObj?.name || provider,
      providerSource: providerObj?.source || "codex",
      baseUrl: providerObj?.baseUrl,
      wireApi,
      reasoningEffort,
      modelSource: modelOverridden ? "panel" : codexDefault.model ? "codex" : "fallback",
      providerConfigSource: providerOverridden ? "panel" : codexDefault.provider ? "codex" : "fallback",
      effortSource: effortOverridden ? "panel" : codexDefault.reasoningEffort ? "codex" : "fallback",
      modelOverridden,
      providerOverridden,
      effortOverridden,
      isOverridden: modelOverridden || providerOverridden || effortOverridden,
    };
  }

  readTasks(): SubagentTask[] {
    const parsed = readJson<SubagentTask[]>(this.tasksPath);
    if (parsed === undefined) return [];
    if (!Array.isArray(parsed) || parsed.some((task) =>
      !task || typeof task.taskId !== "string" || !/^[\w-]+$/.test(task.taskId) ||
      !TASK_STATUSES.has(task.status) || typeof task.startedAt !== "string" ||
      !Number.isFinite(Date.parse(task.startedAt)) ||
      (task.instanceId !== undefined && typeof task.instanceId !== "string")
    )) {
      throw new Error("tasks.json 包含无效的任务记录");
    }
    return parsed;
  }

  sanitizeTask(task: SubagentTask, secrets: string[]): SubagentTask {
    const safe = scrubData(task, secrets);
    return { ...safe, taskId: task.taskId, instanceId: task.instanceId, status: task.status,
      startedAt: task.startedAt, finishedAt: task.finishedAt };
  }

  findTaskById(taskId: string): SubagentTask | undefined {
    this.cleanupStaleRunningTasks();
    return this.readTasks().find((entry) => entry.taskId === taskId);
  }

  private writeTasks(tasks: SubagentTask[], secrets: string[]): void {
    let finished = 0;
    const removed: SubagentTask[] = [];
    const retained = tasks.filter((task) => {
      if (isActive(task) || task.status === "lost" || task.pinned || ++finished <= MAX_TASKS) return true;
      removed.push(task);
      return false;
    });
    writeJsonAtomic(this.tasksPath, retained.map((task) => {
      const safe = this.sanitizeTask(task, secrets);
      if (!safe.ephemeral) return safe;
      return { ...safe, promptPreview: "[无痕任务]", summary: undefined, outputFile: undefined,
        recentEvents: undefined, currentCommand: undefined, handoff: undefined, scopeCheck: undefined,
        validationCommand: undefined, acceptanceCriteria: undefined, error: safe.error ? "[无痕任务异常]" : undefined };
    }));
    for (const task of removed) this.removeTaskFiles(task.taskId);
  }

  private taskPaths(taskId: string) {
    if (!/^[\w-]+$/.test(taskId)) throw new Error("任务 ID 格式无效");
    return {
      output: path.join(this.dataDir, "outputs", taskId + ".txt"),
      events: path.join(this.dataDir, "events", taskId + ".jsonl"),
      artifacts: path.join(this.dataDir, "artifacts", taskId),
    };
  }

  private taskOutputPath(taskId: string): string {
    return this.taskPaths(taskId).output;
  }

  private removeTaskFiles(taskId: string): void {
    const files = this.taskPaths(taskId);
    for (const file of Object.values(files)) {
      try {
        fs.rmSync(file, { force: true, recursive: file === files.artifacts });
      } catch {}
    }
  }

  appendTaskEvent(taskId: string, event: TaskEvent, secrets = this.knownSecrets()): void {
    const { events } = this.taskPaths(taskId);
    if (this.readTasks().find((task) => task.taskId === taskId)?.ephemeral) return;
    const line = JSON.stringify(scrubData(event, secrets)) + "\n";
    fs.mkdirSync(path.dirname(events), { recursive: true });
    withFileLock(events, () => {
      const size = fs.statSync(events, { throwIfNoEntry: false })?.size ?? 0;
      if (size + Buffer.byteLength(line) <= MAX_EVENT_BYTES) fs.appendFileSync(events, line, { mode: 0o600 });
    });
  }

  readTaskEvents(taskId: string, sinceSeq = 0, limit = 200): TaskEvent[] {
    const { events } = this.taskPaths(taskId);
    const result: TaskEvent[] = [];
    if (limit <= 0) return result;
    try {
      for (const line of fs.readFileSync(events, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line) as TaskEvent;
          if (event.seq > sinceSeq) result.push(event);
        } catch { continue; }
        if (result.length >= limit) break;
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    return result;
  }

  writeTaskArtifacts(taskId: string, handoff?: TaskHandoff, scopeCheck?: ScopeCheckResult, secrets = this.knownSecrets()): void {
    const { artifacts } = this.taskPaths(taskId);
    if (this.readTasks().find((task) => task.taskId === taskId)?.ephemeral) return;
    if (handoff) writeJsonAtomic(path.join(artifacts, "handoff.json"), scrubData(handoff, secrets));
    if (scopeCheck) writeJsonAtomic(path.join(artifacts, "changes.json"), scrubData(scopeCheck, secrets));
  }

  readTaskArtifacts(taskId: string): { handoff: TaskHandoff | null; scopeCheck: ScopeCheckResult | null } {
    const { artifacts } = this.taskPaths(taskId);
    return {
      handoff: readJsonSafe<TaskHandoff>(path.join(artifacts, "handoff.json")),
      scopeCheck: readJsonSafe<ScopeCheckResult>(path.join(artifacts, "changes.json")),
    };
  }

  readTaskOutput(taskId: string): string | undefined {
    try {
      return fs.readFileSync(this.taskOutputPath(taskId), "utf8");
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  finishTask(task: SubagentTask, output: string, secrets = this.knownSecrets()): void {
    if (task.ephemeral) {
      this.removeTaskFiles(task.taskId);
      this.upsertTask(task, secrets);
      return;
    }
    if (task.handoff || task.scopeCheck) this.writeTaskArtifacts(task.taskId, task.handoff, task.scopeCheck, secrets);
    const outputFile = this.taskOutputPath(task.taskId);
    writeAtomic(outputFile, scrubSecrets(output, secrets));
    task.outputFile = outputFile;
    this.upsertTask(task, secrets);
  }

  registerTaskStart(
    task: SubagentTask,
    secrets: string[],
    exclusiveSessionId?: string,
    allowTakeover = false,
    legacyMigrationPatch?: { taskId: string; patch: Partial<SubagentTask> },
  ): void {
    withFileLock(this.tasksPath, () => {
      const tasks = this.readTasks();
      const cleaned = this.markStaleRunningTasks(tasks, secrets);
      if (exclusiveSessionId) {
        const conflict = tasks.find((existing) => isActive(existing) &&
          (existing.codexSessionId === exclusiveSessionId || existing.parentSessionId === exclusiveSessionId));
        if (conflict) {
          if (cleaned) this.writeTasks(tasks, secrets);
          throw new Error(`会话 ${exclusiveSessionId} 已有正在运行的任务（任务 ID: ${conflict.taskId}），请等待其完成或先取消后再续接`);
        }
        const lost = tasks.filter((existing) => existing.status === "lost" && !existing.takenOverByTaskId &&
          (existing.codexSessionId === exclusiveSessionId || existing.parentSessionId === exclusiveSessionId));
        if (lost.length && !allowTakeover) {
          if (cleaned) this.writeTasks(tasks, secrets);
          throw new Error(`会话 ${exclusiveSessionId} 存在已失去跟踪的失联任务（任务 ID: ${lost[0].taskId}），原后台进程可能仍在运行；请确认原进程已停止后传 allow_takeover: true 显式接管续接`);
        }
        for (const lostTask of lost) lostTask.takenOverByTaskId = task.taskId;
      }
      if (legacyMigrationPatch) {
        const target = tasks.find((existing) => existing.taskId === legacyMigrationPatch.taskId);
        if (target) Object.assign(target, legacyMigrationPatch.patch);
      }
      tasks.unshift(task);
      this.writeTasks(tasks, secrets);
    });
  }

  upsertTask(task: SubagentTask, secrets = this.knownSecrets()): void {
    withFileLock(this.tasksPath, () => {
      const tasks = this.readTasks();
      const idx = tasks.findIndex((existing) => existing.taskId === task.taskId);
      if (idx >= 0) {
        const previous = tasks[idx];
        tasks[idx] = { ...task, pinned: previous.pinned ?? task.pinned, archived: previous.archived ?? task.archived };
      }
      else tasks.unshift(task);
      this.writeTasks(tasks, secrets);
    });
  }

  findTaskByAnyId(id: string): SubagentTask | undefined {
    const trimmed = id.trim();
    this.cleanupStaleRunningTasks();
    const tasks = this.readTasks();
    return tasks.find(
      (t) => t.taskId === trimmed || t.codexSessionId === trimmed,
    );
  }

  findTaskByRequestId(requestId: string): SubagentTask | undefined {
    const id = requestId.trim();
    if (!id) return undefined;
    this.cleanupStaleRunningTasks();
    return this.readTasks().find((task) => task.requestId === id);
  }

  setReviewStatus(taskId: string, reviewStatus: ReviewStatus, reviewNote?: string): SubagentTask {
    return withFileLock(this.tasksPath, () => {
      const tasks = this.readTasks();
      const task = tasks.find((entry) => entry.taskId === taskId);
      if (!task) throw new Error("任务不存在：" + taskId);
      task.reviewStatus = reviewStatus;
      task.reviewNote = reviewNote?.trim() || undefined;
      const secrets = this.knownSecrets();
      this.writeTasks(tasks, secrets);
      return this.sanitizeTask(task, secrets);
    });
  }

  manageTask(taskId: string, action: "pin" | "unpin" | "archive" | "unarchive" | "delete"): boolean {
    return withFileLock(this.tasksPath, () => {
      const tasks = this.readTasks();
      const task = tasks.find((entry) => entry.taskId === taskId);
      if (!task) return false;
      if (action === "delete") {
        if (isActive(task)) return false;
        tasks.splice(tasks.indexOf(task), 1);
      } else if (action === "pin" || action === "unpin") {
        task.pinned = action === "pin";
      } else {
        task.archived = action === "archive";
      }
      this.writeTasks(tasks, this.knownSecrets());
      if (action === "delete") this.removeTaskFiles(taskId);
      return true;
    });
  }

  clearFinishedTasks(scope: "finished" | "lost" | "archived" = "finished", workdir?: string): number {
    return withFileLock(this.tasksPath, () => {
      const tasks = this.readTasks();
      const shouldRemove = (task: SubagentTask) => {
        if (isActive(task) || (workdir && normalizedPath(workdir) !== normalizedPath(task.workdir))) return false;
        if (scope === "archived") return task.archived;
        if (scope === "lost") return task.status === "lost";
        return !task.pinned && task.status !== "lost";
      };
      const removed: SubagentTask[] = [];
      const remaining = tasks.filter((task) => {
        if (!shouldRemove(task)) return true;
        removed.push(task);
        return false;
      });
      this.writeTasks(remaining, this.knownSecrets());
      for (const task of removed) this.removeTaskFiles(task.taskId);
      return removed.length;
    });
  }

  detectScopeConflicts(tasks = this.readTasks()): ScopeConflictWarning[] {
    const warnings: ScopeConflictWarning[] = [];
    const candidates = tasks.filter((task) => isActive(task) || (pendingReview(task) && !task.archived));
    for (const [index, first] of candidates.entries()) {
      for (const second of candidates.slice(index + 1)) {
        if (normalizedPath(first.workdir) !== normalizedPath(second.workdir)) continue;
        const report = (kind: ScopeConflictWarning["kind"], fileOrPattern: string) => {
          const label = kind === "declared_overlap" ? "声明范围重叠" : "实际修改冲突";
          warnings.push({ kind, fileOrPattern, workdir: first.workdir, taskIds: [first.taskId, second.taskId],
            groupId: first.groupId === second.groupId ? first.groupId : undefined, message: label + "：" + fileOrPattern });
        };
        if (isActive(first) && isActive(second)) {
          const patterns = (second.ownedFiles ?? []).map(normalizedPath);
          for (const file of new Set((first.ownedFiles ?? []).map(normalizedPath))) {
            const match = patterns.find((pattern) => file === pattern || file.startsWith(pattern + "/") ||
              pattern.startsWith(file + "/") || path.matchesGlob(file, pattern) || path.matchesGlob(pattern, file));
            if (match) report("declared_overlap", file);
          }
        }
        const observed = new Set((second.observedFiles ?? second.scopeCheck?.observedFiles ?? []).map(normalizedPath));
        for (const file of new Set((first.observedFiles ?? first.scopeCheck?.observedFiles ?? []).map(normalizedPath))) {
          if (observed.has(file)) report("observed_collision", file);
        }
      }
    }
    return warnings;
  }

  getTaskDetail(taskId: string, liveOverlay?: Partial<SubagentTask>, liveActive = false, canControl = false): TaskDetailPayload {
    const stored = this.findTaskById(taskId);
    if (!stored) throw new Error("任务不存在：" + taskId);
    const secrets = this.knownSecrets();
    const task = this.sanitizeTask({ ...stored, ...liveOverlay, taskId }, secrets);
    const artifacts = this.readTaskArtifacts(taskId);
    const events = new Map(this.readTaskEvents(taskId, 0, Infinity).map((event) => [event.seq, event]));
    for (const event of task.recentEvents ?? []) events.set(event.seq, event);
    return {
      task, liveActive, canControl,
      output: scrubSecrets(this.readTaskOutput(taskId) ?? "", secrets),
      events: [...events.values()].sort((left, right) => left.seq - right.seq),
      handoff: task.handoff ?? artifacts.handoff,
      scopeCheck: task.scopeCheck ?? artifacts.scopeCheck,
    };
  }

  buildPanelState(codexAvailable: boolean, codexBinaryHint: string, liveOverlay?: Map<string, Partial<SubagentTask>>): PanelState {
    const override = this.readOverride();
    const { codexDefault, providers: codexProviders } = this.readCodexToml();
    const providers = this.getAllProviders(codexProviders, override);
    const effective = this.resolveEffective(override, codexDefault, providers);
    const models = this.readModelCatalog(
      codexDefault,
      override,
      effective.provider,
    );
    const secrets = this.knownSecrets();
    this.cleanupStaleRunningTasks();
    const tasks = this.readTasks().map((stored) => {
      const task = this.sanitizeTask({ ...stored, ...liveOverlay?.get(stored.taskId) }, secrets);
      if (isActive(task)) {
        const elapsed = Math.max(0, (Date.now() - Date.parse(task.startedAt)) / 1000);
        task.durationSec = Number(elapsed.toFixed(1));
      }
      return task;
    });
    const usageTotals = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0, taskCount: 0 };
    for (const { usage } of tasks) {
      if (!usage) continue;
      usageTotals.taskCount++;
      usageTotals.inputTokens += usage.inputTokens ?? 0;
      usageTotals.cachedInputTokens += usage.cachedInputTokens ?? 0;
      usageTotals.outputTokens += usage.outputTokens ?? 0;
      usageTotals.totalTokens += usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    }

    const customEndpoints: CustomEndpointView[] = override.customEndpoints.map(
      (ep) => ({
        id: ep.id,
        name: ep.name,
        baseUrl: ep.baseUrl,
        hasApiKey: Boolean(ep.apiKeyEnv ? process.env[ep.apiKeyEnv]?.trim() : ep.apiKey),
        apiKeyMasked: ep.apiKeyEnv ? "" : maskApiKey(ep.apiKey),
        apiKeyEnv: ep.apiKeyEnv,
        wireApi: ep.wireApi,
        fetchedModels: ep.fetchedModels,
        fetchedAt: ep.fetchedAt,
      }),
    );

    return {
      effective,
      override: {
        activePresetId: override.activePresetId ?? null,
        model: override.model,
        provider: override.provider,
        reasoningEffort: override.reasoningEffort,
        customModels: override.customModels,
        updatedAt: override.updatedAt,
      },
      customEndpoints,
      codexDefault,
      providers,
      models,
      presets: this.getPresets(override),
      conflicts: this.detectScopeConflicts(tasks),
      stats: {
        runningCount: tasks.filter(isActive).length,
        pendingReviewCount: tasks.filter(pendingReview).length,
        attentionCount: tasks.filter((task) => ["failed", "timed_out", "lost"].includes(task.status) || task.reviewStatus === "rejected").length,
        completedCount: tasks.filter((task) => task.status === "completed").length,
        totalCount: tasks.length,
        usageTotals,
      },
      tasks,
      codexAvailable,
      codexBinaryHint,
      serverTime: new Date().toISOString(),
    };
  }
}
