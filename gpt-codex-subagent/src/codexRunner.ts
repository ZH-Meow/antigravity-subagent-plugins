import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { CustomEndpointStored, SandboxMode, SubagentTask, TaskErrorMeta, TaskEvent, TaskHandoff, TaskKind, TaskMode, ValidationStrategy } from "./types.js";
import { inspectWorkspaceAndScope } from "./gitInspector.js";
import { scrubSecrets } from "./secrets.js";
import { generateTaskId, type StateStore } from "./state.js";

const INHERIT_LABEL = "继承 CLI";

export interface CodexLaunchSpec {
  command: string;
  baseArgs: string[];
  displayHint: string;
  available: boolean;
}

function isNativeExecutable(binary: string): boolean {
  if (process.platform === "win32") return path.extname(binary).toLowerCase() === ".exe";

  fs.accessSync(binary, fs.constants.X_OK);
  const file = fs.openSync(binary, "r");
  const header = Buffer.alloc(4);
  try {
    if (fs.readSync(file, header, 0, header.length, 0) !== header.length) return false;
  } finally {
    fs.closeSync(file);
  }
  const magic = header.readUInt32BE();
  if (magic === 0x7f454c46) return true;
  return process.platform === "darwin" && [
    0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe,
    0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
  ].includes(magic);
}

function resolveLaunchSpec(candidate: string): CodexLaunchSpec | undefined {
  if (!path.isAbsolute(candidate)) return undefined;
  try {
    const extension = path.extname(candidate).toLowerCase();
    if (!fs.statSync(candidate).isFile()) return undefined;
    if (extension === ".cmd") {
      return resolveLaunchSpec(path.join(path.dirname(candidate), "node_modules", "@openai", "codex", "bin", "codex.js"));
    }
    if (extension === ".bat") return undefined;

    const binary = fs.realpathSync(candidate);
    if (path.basename(binary).toLowerCase() === "codex.js") {
      return { command: process.execPath, baseArgs: [binary], displayHint: binary, available: true };
    }
    if (!isNativeExecutable(binary)) return undefined;
    return { command: binary, baseArgs: [], displayHint: binary, available: true };
  } catch {
    return undefined;
  }
}

function windowsSystemExecutable(name: "where.exe" | "taskkill.exe"): string {
  return path.join(process.env.SystemRoot || "C:\\Windows", "System32", name);
}

export function detectCodexBinary(): CodexLaunchSpec {
  const envBin = process.env.CODEX_BIN?.trim();
  if (envBin) {
    return resolveLaunchSpec(envBin) ?? {
      command: "",
      baseArgs: [],
      displayHint: "CODEX_BIN 未指向可直接启动的 Codex CLI",
      available: false,
    };
  }

  if (process.platform === "win32") {
    const appData =
      process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    const npmCodex = resolveLaunchSpec(path.join(
      appData, "npm", "node_modules", "@openai", "codex", "bin", "codex.js",
    ));
    if (npmCodex) return npmCodex;
    const whereRes = spawnSync(windowsSystemExecutable("where.exe"), ["$PATH:codex"], {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    });
    if (whereRes.status === 0) {
      for (const candidate of whereRes.stdout.split(/\r?\n/)) {
        const spec = resolveLaunchSpec(candidate.trim());
        if (spec) return spec;
      }
    }
  } else {
    for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
      if (!path.isAbsolute(directory)) continue;
      const spec = resolveLaunchSpec(path.join(directory, "codex"));
      if (spec) return spec;
    }
  }

  return {
    command: "",
    baseArgs: [],
    displayHint: "未检测到 codex CLI（请先 npm i -g @openai/codex）",
    available: false,
  };
}

export interface RunningTaskControl {
  cancel: (reason?: string, cancelledBy?: "user" | "agent") => boolean;
  extendTimeout: (extraSec: number) => { ok: boolean; timeoutAt?: string; timeoutSec?: number };
  getRecentActivity: () => string[];
  getRecentEvents: (sinceSeq?: number) => TaskEvent[];
  getLiveSnapshot: () => Partial<SubagentTask>;
  waitForNextEvent: (sinceSeq: number, timeoutMs: number) => Promise<boolean>;
}

export interface RunCodexOptions {
  prompt: string;
  taskKind?: TaskKind;
  title?: string;
  groupId?: string;
  mode?: TaskMode;
  presetId?: string;
  profile?: string;
  images?: string[];
  addDirs?: string[];
  worktree?: boolean;
  ephemeral?: boolean;
  useOutputSchema?: boolean;
  ownedFiles?: string[];
  forbiddenFiles?: string[];
  acceptanceCriteria?: string[];
  validation?: ValidationStrategy;
  validationCommand?: string;
  requestId?: string;
  reviewTarget?: { kind: "uncommitted" | "base" | "commit" | "custom"; baseBranch?: string; commitSha?: string; title?: string };
  workdir?: string;
  model?: string;
  provider?: string;
  reasoningEffort?: string;
  sandbox?: SandboxMode;
  skipGitRepoCheck?: boolean;
  timeoutSec?: number;
  resumeSessionId?: string;
  allowTakeover?: boolean;
  onTaskStarted?: (task: SubagentTask, control?: RunningTaskControl) => void;
}

export interface RunCodexResult {
  ok: boolean;
  task: SubagentTask;
  output: string;
  stderr: string;
  exitCode: number | null;
}

function escapeTomlString(value: string): string {
  return JSON.stringify(value);
}

function canonicalDirectory(value: string, label: string): string {
  const directory = value.trim();
  if (!directory || !path.isAbsolute(directory)) {
    throw new Error(label + "必须是非空的绝对路径");
  }
  try {
    const canonical = fs.realpathSync(directory);
    if (fs.statSync(canonical).isDirectory()) return canonical;
  } catch {
    throw new Error(label + "不存在或无法访问：" + directory);
  }
  throw new Error(label + "不是目录：" + directory);
}

function resolveWorkdir(workdir: string): string {
  const canonical = canonicalDirectory(workdir, "工作目录");
  const configuredRoots = process.env.GPT_CODEX_ALLOWED_ROOTS?.trim();
  if (configuredRoots) {
    const roots = configuredRoots.split(path.delimiter).filter((root) => root.trim())
      .map((root) => canonicalDirectory(root, "允许的根目录"));
    const allowed = roots.some((root) => {
      const relative = path.relative(root, canonical);
      return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
    });
    if (!allowed) throw new Error("工作目录不在 GPT_CODEX_ALLOWED_ROOTS 允许的范围内");
  }
  return canonical;
}

function extractTextFromJsonEvent(ev: Record<string, unknown>): string | null {
  if (ev.type === "item.completed" && ev.item && typeof ev.item === "object") {
    const item = ev.item as Record<string, unknown>;
    if (
      (item.type === "agent_message" || item.type === "message") &&
      typeof item.text === "string"
    ) {
      return item.text;
    }
    if ((item.type === "message" || item.type === "agent_message") && Array.isArray(item.content)) {
      const parts = item.content
        .map((p) => {
          if (
            p &&
            typeof p === "object" &&
            typeof (p as { text?: unknown }).text === "string"
          ) {
            return (p as { text: string }).text;
          }
          return "";
        })
        .filter(Boolean);
      if (parts.length) return parts.join("\n");
    }
  }
  if (ev.type === "agent_message" && typeof ev.message === "string") {
    return ev.message;
  }
  return null;
}

function extractSessionIdFromJsonEvent(
  ev: Record<string, unknown>,
): string | null {
  if (typeof ev.thread_id === "string" && ev.thread_id.trim()) {
    return ev.thread_id.trim();
  }
  if (typeof ev.session_id === "string" && ev.session_id.trim()) {
    return ev.session_id.trim();
  }
  if (ev.thread && typeof ev.thread === "object") {
    const id = (ev.thread as { id?: unknown }).id;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  return null;
}

function extractFatalErrorFromJsonEvent(
  ev: Record<string, unknown>,
): string | null {
  if (ev.type === "turn.failed") {
    if (typeof ev.error === "string") return ev.error;
    if (
      ev.error &&
      typeof ev.error === "object" &&
      typeof (ev.error as { message?: unknown }).message === "string"
    ) {
      return (ev.error as { message: string }).message;
    }
  }
  if (ev.type === "error" && typeof ev.message === "string") {
    // Ignore transient reconnect notices; Codex emits turn.failed if retries exhaust
    if (!/^Reconnecting\.\.\./i.test(ev.message.trim())) {
      return ev.message;
    }
  }
  return null;
}

export function classifyCodexError(message: string, flags: {
  cancelled?: boolean; timedOut?: boolean; cliUnavailable?: boolean; incomplete?: boolean;
}): TaskErrorMeta {
  const meta = (errorCode: TaskErrorMeta["errorCode"], retryable: boolean, resumable: boolean, suggestedAction: string) =>
    ({ errorCode, retryable, resumable, suggestedAction, message });
  if (flags.cancelled) return meta("CANCELLED", false, true, "确认后继续会话");
  if (flags.timedOut) return meta("TIMED_OUT", true, true, "增加超时后继续会话");
  if (flags.cliUnavailable || /未找到本地 Codex CLI|spawn .*ENOENT|codex: command not found/i.test(message)) return meta("CLI_UNAVAILABLE", false, false, "检查 Codex CLI 安装和路径");
  if (flags.incomplete) return meta("INCOMPLETE_OUTPUT", true, true, "继续会话补全交付");
  if (/401|unauthorized|authentication|invalid.api.key|not logged in|登录|认证失败/i.test(message)) return meta("AUTH_FAILED", false, false, "检查登录和接口凭证");
  if (/429|rate.limit|too many requests|quota|usage limit/i.test(message)) return meta("RATE_LIMITED", true, true, "等待额度恢复后重试");
  if (/reasoning.effort|unsupported effort/i.test(message)) return meta("EFFORT_UNSUPPORTED", false, true, "调整推理强度");
  if (/model.*(not.found|does not exist|not supported|unavailable)|unknown model|unsupported model/i.test(message)) return meta("MODEL_NOT_FOUND", false, true, "选择可用模型");
  if (/schema|response_format/i.test(message)) return meta("SCHEMA_FAILED", true, true, "检查结构化交付格式");
  if (/sandbox|permission denied|read.only file|access denied|权限不足/i.test(message)) return meta("SANDBOX_DENIED", false, true, "检查沙箱和目录权限");
  if (/session.*(busy|locked|conflict|in use|running)|会话.*(占用|冲突|运行)/i.test(message)) return meta("SESSION_CONFLICT", true, true, "等待原会话结束或分叉");
  if (/tracking.lost|失去跟踪|跟踪丢失/i.test(message)) return meta("TRACKING_LOST", false, true, "检查进程和会话状态");
  if (/network|reconnecting|connection|ECONN|ENOTFOUND|ETIMEDOUT|timed out|stream disconnected|fetch failed|50[234]/i.test(message)) return meta("NETWORK_ERROR", true, true, "检查网络后重试");
  return meta("UNKNOWN", false, false, "检查错误日志");
}

const textSchema = { type: "string" };
const listSchema = { type: "array", items: textSchema };
const strictObject = (properties: Record<string, unknown>) => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});
const handoffSchema = strictObject({
  outcome: textSchema, summary: textSchema, changed_files: listSchema,
  checks: { type: "array", items: strictObject({ name: textSchema, status: textSchema, detail: textSchema }) },
  unverified: listSchema, risks: listSchema, needs_decision: listSchema, next_step: textSchema,
});

function parseHandoff(output: string): TaskHandoff | undefined {
  if (!output.trimStart().startsWith("{")) return;
  try {
    const data = JSON.parse(output);
    const { outcome, summary, changed_files: changedFiles, checks, unverified, risks, needs_decision: needsDecision, next_step: nextStep } = data;
    if (typeof outcome !== "string" || typeof summary !== "string" || (nextStep != null && typeof nextStep !== "string")) return;
    if (![changedFiles, unverified, risks, needsDecision].every(list => Array.isArray(list) && list.every(value => typeof value === "string"))) return;
    if (!Array.isArray(checks) || !checks.every(check => typeof check?.name === "string" && typeof check.status === "string" && (check.detail === undefined || typeof check.detail === "string"))) return;
    return { outcome, summary, changedFiles, checks, unverified, risks, needsDecision, nextStep: nextStep ?? undefined };
  } catch { return; }
}

function buildPrompt(options: RunCodexOptions): string {
  const lines = [
    options.ownedFiles?.length && `仅允许修改：${options.ownedFiles.join("、")}`,
    options.forbiddenFiles?.length && `禁止修改：${options.forbiddenFiles.join("、")}`,
    options.acceptanceCriteria?.length && `验收条件：${options.acceptanceCriteria.join("；")}`,
    options.validation && `验证策略：${options.validation}`,
    options.validationCommand && `验证命令：${options.validationCommand}`,
  ].filter(Boolean);
  return lines.length ? `【任务约束】\n${lines.join("\n")}\n\n${options.prompt}` : options.prompt;
}

function appendCustomEndpointConfigArgs(
  args: string[],
  ep: CustomEndpointStored,
  childEnv: NodeJS.ProcessEnv,
): void {
  // Ensure safe TOML bare key
  const safeId = ep.id.replace(/[^a-zA-Z0-9_]/g, "_");
  const prefix = `model_providers.${safeId}`;
  args.push("-c", `model_provider=${escapeTomlString(safeId)}`);
  args.push("-c", `${prefix}.name=${escapeTomlString(ep.name)}`);
  args.push("-c", `${prefix}.base_url=${escapeTomlString(ep.baseUrl)}`);
  args.push("-c", `${prefix}.wire_api=${escapeTomlString(ep.wireApi)}`);
  if (ep.apiKeyEnv) {
    if (!process.env[ep.apiKeyEnv]?.trim()) {
      throw new Error(`接口 ${ep.name} 缺少凭证：请设置环境变量 ${ep.apiKeyEnv}`);
    }
    args.push("-c", `${prefix}.env_key=${escapeTomlString(ep.apiKeyEnv)}`);
  } else if (ep.apiKey && ep.apiKey.trim()) {
    args.push("-c", `${prefix}.env_key="GPT_CODEX_PANEL_API_KEY"`);
    childEnv.GPT_CODEX_PANEL_API_KEY = ep.apiKey.trim();
  }
}

export async function executeCodexTask(
  store: StateStore,
  launchSpec: CodexLaunchSpec,
  options: RunCodexOptions,
): Promise<RunCodexResult> {
  const preset = options.presetId ? store.findPreset(options.presetId) : undefined;
  if (preset) {
    options = {
      ...options, mode: options.mode ?? preset.mode, model: options.model ?? preset.model ?? undefined,
      provider: options.provider ?? preset.provider ?? undefined,
      reasoningEffort: options.reasoningEffort ?? preset.reasoningEffort ?? undefined,
      sandbox: options.sandbox ?? preset.sandbox, timeoutSec: options.timeoutSec ?? preset.timeoutSec,
      validation: options.validation ?? preset.validation, ephemeral: options.ephemeral ?? preset.ephemeral,
      useOutputSchema: options.useOutputSchema ?? preset.useOutputSchema, profile: options.profile ?? preset.cliProfile,
    };
  }
  const taskKind = options.taskKind ?? (options.resumeSessionId !== undefined ? "resume" : "run");
  const isResume = taskKind === "resume";
  const hasParent = isResume || taskKind === "fork";
  const parentSessionId = options.resumeSessionId?.trim();
  let targetCodexSessionId: string | undefined;
  let previousTask: SubagentTask | undefined;
  if (hasParent) {
    if (!parentSessionId || parentSessionId.startsWith("-")) {
      throw new Error("会话 ID 不能为空或以 '-' 开头");
    }
    previousTask = store.findTaskByAnyId(parentSessionId);
    targetCodexSessionId = previousTask?.codexSessionId?.trim();
    if (!targetCodexSessionId && (previousTask || /^\d{8}_\d{6}_[0-9a-f]{6}$/i.test(parentSessionId))) {
      throw new Error("插件任务尚未绑定 Codex 会话 ID");
    }
    targetCodexSessionId ??= parentSessionId;
    if (targetCodexSessionId.startsWith("-")) {
      throw new Error("会话 ID 不能以 '-' 开头");
    }
  }

  const sandbox = taskKind === "review" ? "read-only" : options.sandbox ?? previousTask?.sandbox ?? (hasParent ? "read-only" : "workspace-write");
  if (sandbox !== "read-only" && sandbox !== "workspace-write") {
    throw new Error("沙箱策略只允许 read-only 或 workspace-write");
  }
  const workdir = options.workdir ?? (hasParent ? previousTask?.workdir ?? process.cwd() : "");
  const resolvedWorkdir = resolveWorkdir(workdir);
  const addDirs = options.addDirs?.map(resolveWorkdir);
  for (const image of options.images ?? []) {
    if (!path.isAbsolute(image) || !fs.existsSync(image)) throw new Error(`图片必须是存在的绝对路径：${image}`);
    const stat = fs.statSync(image);
    if (!stat.isFile() || stat.size > 20 * 1024 * 1024) throw new Error(`图片必须为不超过 20 MB 的文件：${image}`);
  }

  const override = store.readOverride();
  const requestedModel = options.model?.trim();
  const requestedProvider = options.provider?.trim();
  const requestedEffort = options.reasoningEffort?.trim();
  const inheritModel = requestedModel === "inherit";
  const inheritProvider = requestedProvider === "inherit";
  const inheritEffort = requestedEffort === "inherit";

  if (hasParent && previousTask) {
    const missingProvider = !requestedProvider && (!previousTask.providerId || previousTask.providerExplicit === undefined);
    const missingModel = !requestedModel && previousTask.modelExplicit === undefined;
    const missingEffort = !requestedEffort && previousTask.effortExplicit === undefined;
    const missingFields: string[] = [];
    if (missingProvider) missingFields.push(`provider（原记录：${previousTask.provider}）`);
    if (missingModel) missingFields.push(`model（原记录：${previousTask.model}）`);
    if (missingEffort) missingFields.push(`reasoning_effort（原记录：${previousTask.reasoningEffort}）`);
    if (missingFields.length) {
      throw new Error(`旧任务记录（${previousTask.taskId}）缺少以下字段的来源：${missingFields.join("、")}。请在 codex_resume 中为这些字段传入 "inherit" 沿用 CLI 默认，或传入具体值。确认一次后将永久记住，无需重复确认。`);
    }
  }

  const shouldPassModel = !inheritModel && (Boolean(requestedModel) ||
    (previousTask ? previousTask.modelExplicit === true : override.model !== null));
  const shouldPassProvider = !inheritProvider && (Boolean(requestedProvider) ||
    (previousTask ? previousTask.providerExplicit === true : override.provider !== null));
  const shouldPassEffort = !inheritEffort && (Boolean(requestedEffort) ||
    (previousTask ? previousTask.effortExplicit === true : override.reasoningEffort !== null));

  const cliModel = requestedModel || previousTask?.model || override.model || "";
  const cliProviderId = requestedProvider || previousTask?.providerId || override.provider || "";
  const cliEffort = requestedEffort || previousTask?.reasoningEffort || override.reasoningEffort || "";
  let customEndpoint: CustomEndpointStored | undefined;
  let providerSource: SubagentTask["providerSource"] = "inherit";
  if (shouldPassProvider) {
    const { providers: codexProviders } = store.readCodexToml();
    const providers = store.getAllProviders(codexProviders, override);
    customEndpoint = store.findCustomEndpoint(cliProviderId);
    const providerInfo = providers.find((provider) => provider.id === cliProviderId);
    const isDeletedCustom = override.deletedEndpointIds.includes(cliProviderId);
    if (!customEndpoint) {
      if (hasParent && previousTask && !requestedProvider) {
        const source = previousTask.providerSource;
        if (source === "panel" || (isDeletedCustom && source !== "codex" && source !== "builtin")) {
          throw new Error(`原任务使用的自定义接口（${cliProviderId}）已删除，请在 codex_resume 中显式传入 provider 参数指定新接口`);
        }
        if (!providerInfo) {
          throw new Error(`原任务使用的接口（${cliProviderId}）当前不存在，请在 codex_resume 中显式传入 provider 参数指定新接口`);
        }
      } else if (!providerInfo) {
        if (isDeletedCustom) {
          throw new Error(`自定义接口（${cliProviderId}）已删除，请重新选择有效的 provider`);
        }
        throw new Error(`未找到提供商（${cliProviderId}），请检查 ~/.codex/config.toml 或在面板中配置该接口`);
      }
    }
    providerSource = customEndpoint ? "panel" : (providerInfo?.source ?? "codex");
  }

  const launchSecrets = [
    ...store.knownSecrets(),
    customEndpoint?.apiKey.trim() ?? "",
    process.env.GPT_CODEX_PANEL_API_KEY ?? "",
  ];
  const taskId = generateTaskId();
  const startedAtMs = Date.now();
  const effectiveEffort = shouldPassEffort ? cliEffort : store.readCodexToml().codexDefault.reasoningEffort;
  const defaultTimeout = /^(xhigh|ultra|max)$/i.test(effectiveEffort ?? "") ? 900 : 600;
  let timeoutSec = Math.min(3600, Math.max(30, options.timeoutSec ?? defaultTimeout));
  const mode = options.mode ?? (taskKind === "review" ? "review" : "free");
  const useOutputSchema = options.useOutputSchema === true && (mode === "implement" || mode === "review");
  const exclusiveSessionId = isResume ? targetCodexSessionId : undefined;
  const task: SubagentTask = {
    taskId,
    instanceId: store.instanceId,
    codexSessionId: exclusiveSessionId,
    taskKind, mode, title: options.title ?? options.reviewTarget?.title, groupId: options.groupId,
    presetId: options.presetId, profile: options.profile, worktree: options.worktree,
    ephemeral: options.ephemeral, useOutputSchema, addDirs, images: options.images,
    ownedFiles: options.ownedFiles, forbiddenFiles: options.forbiddenFiles,
    acceptanceCriteria: options.acceptanceCriteria, validation: options.validation,
    validationCommand: options.validationCommand, requestId: options.requestId,
    timeoutSec, timeoutAt: new Date(startedAtMs + timeoutSec * 1000).toISOString(),
    lastEventSeq: 0, reconnectCount: 0, observedFiles: [], reviewStatus: "unreviewed",
    status: "running",
    model: shouldPassModel ? cliModel : INHERIT_LABEL,
    provider: shouldPassProvider ? (customEndpoint?.name ?? cliProviderId) : INHERIT_LABEL,
    providerId: shouldPassProvider ? cliProviderId : "inherit",
    providerSource,
    reasoningEffort: shouldPassEffort ? cliEffort : INHERIT_LABEL,
    modelExplicit: shouldPassModel,
    providerExplicit: shouldPassProvider,
    effortExplicit: shouldPassEffort,
    isResume,
    sandbox,
    parentSessionId: targetCodexSessionId,
    parentTaskId: previousTask?.taskId,
    rootTaskId: previousTask?.rootTaskId ?? previousTask?.taskId ?? taskId,
    workdir: resolvedWorkdir,
    promptPreview: scrubSecrets(options.prompt.trim(), launchSecrets).slice(0, 220),
    startedAt: new Date(startedAtMs).toISOString(),
  };

  let legacyMigrationPatch: { taskId: string; patch: Partial<SubagentTask> } | undefined;
  if (isResume && previousTask) {
    const patch: Partial<SubagentTask> = {};
    if (!previousTask.providerId || previousTask.providerExplicit === undefined) {
      patch.provider = task.provider;
      patch.providerId = task.providerId;
      patch.providerSource = task.providerSource;
      patch.providerExplicit = shouldPassProvider;
    }
    if (previousTask.modelExplicit === undefined) {
      patch.model = task.model;
      patch.modelExplicit = shouldPassModel;
    }
    if (previousTask.effortExplicit === undefined) {
      patch.reasoningEffort = task.reasoningEffort;
      patch.effortExplicit = shouldPassEffort;
    }
    if (Object.keys(patch).length) legacyMigrationPatch = { taskId: previousTask.taskId, patch };
  }

  let timedOut = false;
  let cancelReason: string | undefined;
  const finish = (
    output: string,
    stderr: string,
    code: number | null,
    error?: string,
  ): RunCodexResult => {
    const secrets = [...launchSecrets, ...store.knownSecrets()];
    const safeOutput = scrubSecrets(output, secrets);
    const safeStderr = scrubSecrets(stderr, secrets);
    const ok = error === undefined && code === 0;
    task.status = ok ? "completed" : cancelReason ? "cancelled" : timedOut ? "timed_out" : "failed";
    task.currentCommand = undefined;
    task.currentCommandStartedAt = undefined;
    task.finishedAt = new Date().toISOString();
    task.durationSec = Number(((Date.now() - startedAtMs) / 1000).toFixed(1));
    task.exitCode = code;
    task.handoff = parseHandoff(safeOutput);
    task.summary = task.handoff?.summary ?? (safeOutput ? safeOutput.slice(0, 600) : undefined);
    if (!ok) {
      task.error = scrubSecrets(error ?? (safeStderr.slice(-600) || "Codex 退出码: " + code), secrets);
      const meta = classifyCodexError(task.error, {
        cancelled: !!cancelReason, timedOut, cliUnavailable: !launchSpec.available || code === -1,
        incomplete: code === 0 && task.error.includes("未收到 turn.completed"),
      });
      task.errorCode = meta.errorCode;
      task.retryable = meta.retryable;
      task.resumable = meta.resumable && !!task.codexSessionId && !task.ephemeral;
      task.suggestedAction = meta.suggestedAction;
      if (cancelReason || timedOut) task.terminationReason = task.error;
    } else {
      if (task.observedFiles?.length || task.handoff?.changedFiles.length) task.reviewStatus = "pending";
      if (!task.ephemeral && (sandbox === "workspace-write" || mode === "implement" || mode === "review" || taskKind === "review")) {
        task.scopeCheck = inspectWorkspaceAndScope({
          workdir: task.worktreePath ?? resolvedWorkdir, ownedFiles: task.ownedFiles, forbiddenFiles: task.forbiddenFiles,
          observedFiles: task.observedFiles, handoffChangedFiles: task.handoff?.changedFiles,
        });
        task.observedFiles = task.scopeCheck.observedFiles;
        store.writeTaskArtifacts(taskId, task.handoff, task.scopeCheck, launchSecrets);
      }
    }
    store.finishTask(task, output, secrets);
    return { ok, task: store.sanitizeTask(task, secrets), output: safeOutput, stderr: safeStderr, exitCode: code };
  };

  if (!launchSpec.available) {
    store.registerTaskStart(task, launchSecrets, exclusiveSessionId, options.allowTakeover, legacyMigrationPatch);
    options.onTaskStarted?.(store.sanitizeTask(task, launchSecrets));
    const error = "未找到本地 Codex CLI (" + launchSpec.displayHint + ")";
    return finish("", error, -1, error);
  }

  const lastMessageFile = path.join(
    os.tmpdir(),
    `gpt-codex-lastmsg-${taskId}.txt`,
  );

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NO_COLOR: "1",
  };

  const args: string[] = [...launchSpec.baseArgs, "exec"];

  const appendModelAndProviderFlags = () => {
    if (shouldPassModel) {
      args.push("-m", cliModel);
    }
    if (shouldPassProvider) {
      if (customEndpoint) {
        appendCustomEndpointConfigArgs(args, customEndpoint, childEnv);
      } else {
        args.push("-c", `model_provider=${escapeTomlString(cliProviderId)}`);
      }
    }
    if (shouldPassEffort) {
      args.push(
        "-c",
        `model_reasoning_effort=${escapeTomlString(cliEffort)}`,
      );
    }
  };

  if (taskKind !== "run") args.push(taskKind);
  args.push("--json");
  if (options.skipGitRepoCheck !== false) args.push("--skip-git-repo-check");
  if (taskKind === "run") {
    args.push("-C", resolvedWorkdir, "-s", sandbox);
    if (options.profile) args.push("-p", options.profile);
  } else {
    args.push("-c", "sandbox_mode=" + escapeTomlString(sandbox));
  }
  const target = options.reviewTarget;
  if (taskKind === "review") {
    if (target?.kind === "uncommitted") args.push("--uncommitted");
    if (target?.kind === "base" || target?.kind === "commit") {
      const value = (target.kind === "base" ? target.baseBranch : target.commitSha)?.trim();
      if (!value || value.startsWith("-")) throw new Error("审查目标缺少有效的分支或提交 ID");
      args.push(`--${target.kind}`, value);
    }
    if (target?.title) args.push("--title", target.title);
  }
  if (options.worktree) args.push("--worktree");
  if (options.ephemeral) args.push("--ephemeral");
  if (taskKind === "run") for (const dir of addDirs ?? []) args.push("--add-dir", dir);
  if (taskKind !== "review") for (const image of options.images ?? []) args.push("-i", image);
  const schemaFile = useOutputSchema ? path.join(os.tmpdir(), `gpt-codex-schema-${taskId}.json`) : undefined;
  if (schemaFile) args.push("--output-schema", schemaFile);
  appendModelAndProviderFlags();
  args.push("-o", lastMessageFile);
  if (targetCodexSessionId) args.push(targetCodexSessionId);
  const sendPrompt = taskKind !== "review" || !!options.prompt.trim();
  if (sendPrompt) args.push("-");
  store.registerTaskStart(task, launchSecrets, exclusiveSessionId, options.allowTakeover, legacyMigrationPatch);

  return await new Promise<RunCodexResult>((resolve, reject) => {
    const launchError = (error: unknown) => "启动 Codex 进程失败: " +
      (error instanceof Error ? error.message : String(error));
    let child: ChildProcessWithoutNullStreams;
    let schemaCreated = false;
    const cleanupSchema = () => {
      if (schemaCreated && schemaFile) {
        try { fs.unlinkSync(schemaFile); } catch {}
      }
    };
    try {
      if (schemaFile) {
        fs.writeFileSync(schemaFile, JSON.stringify(handoffSchema), { flag: "wx", mode: 0o600 });
        schemaCreated = true;
      }
      child = spawn(launchSpec.command, args, {
        cwd: resolvedWorkdir,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      cleanupSchema();
      options.onTaskStarted?.(store.sanitizeTask(task, launchSecrets));
      const message = launchError(error);
      resolve(finish("", message, -1, message));
      return;
    }

    const MAX_TAIL = 16_384;
    let stdoutBuf = "";
    let rawStdout = "";
    let rawStderr = "";
    let sawTurnCompleted = false;
    const agentMessages: string[] = [];
    const jsonErrors: string[] = [];
    let settled = false;
    let terminating = false;
    let groupTermination: Promise<void> | undefined;

    const killChild = (signal: NodeJS.Signals) => {
      if (!settled && child.exitCode === null && child.signalCode === null) child.kill(signal);
    };

    const terminateTree = () => {
      const pid = child.pid;
      if (terminating || pid === undefined) return;
      terminating = true;
      if (process.platform === "win32") {
        const killer = spawn(windowsSystemExecutable("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        });
        killer.on("error", () => killChild("SIGKILL"));
        killer.on("close", (code) => {
          if (code !== 0) killChild("SIGKILL");
        });
      } else {
        const signalGroup = (signal: NodeJS.Signals) => {
          try {
            process.kill(-pid, signal);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
              rawStderr = (rawStderr + "\n" + String(error)).slice(-MAX_TAIL);
            }
          }
        };
        signalGroup("SIGTERM");
        groupTermination = new Promise((resolveGroup) => {
          setTimeout(() => {
            signalGroup("SIGKILL");
            resolveGroup();
          }, 3000);
        });
      }
    };

    let seq = 0;
    const events: TaskEvent[] = [];
    const commandStartMap = new Map<string, { time: number; command: string }>();
    const observedFilesSet = new Set<string>();
    const eventWaiters = new Set<() => void>();
    const clean = (text: string) => scrubSecrets(text, launchSecrets);
    const emit = (entry: Omit<TaskEvent, "taskId" | "seq" | "timestamp">) => {
      const timestamp = new Date().toISOString();
      const event: TaskEvent = {
        ...entry, taskId, timestamp, seq: ++seq, summary: clean(entry.summary).slice(0, 600),
        itemId: entry.itemId && clean(entry.itemId), paths: entry.paths?.map(clean),
      };
      task.lastEventAt = timestamp;
      task.lastEventSeq = seq;
      if (event.itemId && (event.kind === "command" || event.kind === "edit")) {
        const index = events.findIndex(old => old.kind === event.kind && old.itemId === event.itemId);
        if (index >= 0) events.splice(index, 1);
      }
      events.push(event);
      if (events.length > 80) events.shift();
      if (!task.ephemeral && !(event.kind === "command" && event.phase === "started" && event.itemId)) {
        store.appendTaskEvent(taskId, event, launchSecrets);
      }
      for (const wake of eventWaiters) wake();
    };
    const scheduleTimeout = () => setTimeout(() => {
      if (settled || terminating || child.exitCode !== null || child.signalCode !== null) return;
      timedOut = true;
      task.cancelledBy = "timeout";
      terminateTree();
    }, Math.max(0, startedAtMs + timeoutSec * 1000 - Date.now()));
    let timer = scheduleTimeout();
    options.onTaskStarted?.(store.sanitizeTask(task, launchSecrets), {
      cancel: (reason, cancelledBy = "user") => {
        if (settled || timedOut || child.pid === undefined) return false;
        if (cancelReason) return true;
        if (child.exitCode !== null || child.signalCode !== null) return false;
        clearTimeout(timer);
        cancelReason = clean(reason?.trim() || "已被中途叫停以便纠偏");
        task.status = "cancelling";
        task.cancelledBy = cancelledBy;
        task.terminationReason = cancelReason;
        terminateTree();
        emit({ kind: "system", summary: cancelReason });
        return true;
      },
      extendTimeout: extraSec => {
        if (settled || terminating || child.exitCode !== null || child.signalCode !== null ||
          !Number.isFinite(extraSec) || extraSec <= 0 || timeoutSec >= 3600) return { ok: false };
        timeoutSec = Math.min(3600, timeoutSec + extraSec);
        task.timeoutSec = timeoutSec;
        task.timeoutAt = new Date(startedAtMs + timeoutSec * 1000).toISOString();
        clearTimeout(timer);
        timer = scheduleTimeout();
        emit({ kind: "system", summary: `任务超时已延长至 ${timeoutSec} 秒` });
        store.upsertTask(task, launchSecrets);
        return { ok: true, timeoutSec, timeoutAt: task.timeoutAt };
      },
      getRecentActivity: () => events.slice(-8).map(event => event.summary),
      getRecentEvents: (sinceSeq = 0) => structuredClone(events.filter(event => event.seq > sinceSeq)),
      getLiveSnapshot: () => structuredClone(store.sanitizeTask({ ...task, recentEvents: events }, launchSecrets)),
      waitForNextEvent: (sinceSeq, timeoutMs) => new Promise<boolean>(done => {
        if (seq > sinceSeq || settled || timeoutMs <= 0) return done(seq > sinceSeq);
        const wake = () => {
          if (!settled && seq <= sinceSeq) return;
          clearTimeout(waitTimer);
          eventWaiters.delete(wake);
          done(seq > sinceSeq);
        };
        const waitTimer = setTimeout(() => {
          eventWaiters.delete(wake);
          done(false);
        }, timeoutMs);
        eventWaiters.add(wake);
      }),
    });

    const reconnect = (message: string) => {
      task.reconnectCount = (task.reconnectCount ?? 0) + 1;
      emit({ kind: "system", summary: message });
    };
    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev: Record<string, unknown>;
      try { ev = JSON.parse(trimmed); } catch {
        if (/^Reconnecting\.\.\./i.test(trimmed)) reconnect(trimmed);
        else rawStdout = (rawStdout + trimmed + "\n").slice(-MAX_TAIL);
        return;
      }
      if (!ev || typeof ev !== "object") return;
      task.lastEventAt = new Date().toISOString();
      const item = ev.item as Record<string, unknown> | undefined;
      if (item?.type === "reasoning" || ev.type === "reasoning") return;
      const sid = extractSessionIdFromJsonEvent(ev);
      if (sid && task.codexSessionId !== sid) {
        task.codexSessionId = sid;
        store.upsertTask(task, launchSecrets);
      }
      if (typeof ev.message === "string" && /^Reconnecting\.\.\./i.test(ev.message.trim())) {
        reconnect(ev.message);
        return;
      }
      if (ev.type === "turn.completed") {
        sawTurnCompleted = true;
        if (ev.usage && typeof ev.usage === "object") {
          const usage = ev.usage as Record<string, number>;
          const inputTokens = usage.input_tokens ?? 0;
          const outputTokens = usage.output_tokens ?? 0;
          task.usage = { inputTokens, cachedInputTokens: usage.cached_input_tokens ?? 0, outputTokens, totalTokens: inputTokens + outputTokens };
          emit({ kind: "usage", summary: `输入 ${inputTokens}，缓存 ${task.usage.cachedInputTokens}，输出 ${outputTokens}` });
        }
      }
      const itemId = typeof item?.id === "string" ? item.id : undefined;
      const started = ev.type === "item.started";
      if (item && (started || ev.type === "item.completed")) {
        if (item.type === "command_execution") {
          const previous = itemId ? commandStartMap.get(itemId) : undefined;
          const command = typeof item.command === "string" ? clean(item.command) : previous?.command ?? "命令";
          const exitCode = typeof item.exit_code === "number" ? item.exit_code : undefined;
          if (started && itemId) commandStartMap.set(itemId, { time: Date.now(), command });
          if (!started && itemId) commandStartMap.delete(itemId);
          const active = [...commandStartMap.values()].at(-1);
          task.currentCommand = active?.command;
          task.currentCommandStartedAt = active && new Date(active.time).toISOString();
          emit({ kind: "command", itemId, summary: `[cmd] ${command}`, exitCode,
            phase: started ? "started" : exitCode || item.status === "failed" ? "failed" : "completed",
            durationMs: previous && Date.now() - previous.time });
        } else if (item.type === "file_change" && Array.isArray(item.changes)) {
          const paths: string[] = [];
          for (const change of item.changes) {
            if (typeof change?.path !== "string" || !change.path) continue;
            paths.push(change.path);
            observedFilesSet.add(change.path);
          }
          task.observedFiles = [...observedFilesSet];
          if (paths.length) emit({ kind: "edit", itemId, paths, summary: `[edit] ${paths.join(", ")}`,
            phase: started ? "started" : item.status === "failed" ? "failed" : "completed" });
        }
      }
      const message = extractTextFromJsonEvent(ev);
      if (message) {
        agentMessages.push(message);
        emit({ kind: "message", itemId, summary: `[msg] ${message}` });
      }
      const error = extractFatalErrorFromJsonEvent(ev);
      if (error) {
        jsonErrors.push(error);
        emit({ kind: "error", phase: "failed", summary: error });
      }
    };

    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      if (settled) return;
      stdoutBuf += text;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        handleLine(line);
      }
    });

    let stderrBuf = "";
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      if (settled) return;
      rawStderr = (rawStderr + text).slice(-MAX_TAIL);
      const lines = (stderrBuf + text).split(/\r?\n/);
      stderrBuf = (lines.pop() ?? "").slice(-MAX_TAIL);
      for (const line of lines) if (/^Reconnecting\.\.\./i.test(line.trim())) reconnect(line);
    });

    const settle = (code: number | null, processError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSchema();
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      if (/^Reconnecting\.\.\./i.test(stderrBuf.trim())) reconnect(stderrBuf);
      for (const wake of eventWaiters) wake();

      let lastMessage = "";
      try {
        lastMessage = fs.readFileSync(lastMessageFile, "utf8").trim();
        fs.unlinkSync(lastMessageFile);
      } catch {}
      const output = lastMessage || (useOutputSchema ? agentMessages.at(-1) : agentMessages.join("\n\n"))?.trim() || "";
      const stderr = rawStderr.trim() || processError || (code !== 0 ? rawStdout.trim() : "");
      let error = cancelReason
        ? cancelReason
        : timedOut
          ? "任务超时（超过 " + timeoutSec + " 秒）"
          : processError ?? (jsonErrors.join("; ") || undefined);
      if (code === 0 && error === undefined && !sawTurnCompleted) {
        error = "Codex 进程已退出但结果不完整（未收到 turn.completed 完成事件）";
      }
      if (code === 0 && !error && useOutputSchema && !parseHandoff(output)) error = "JSON Schema 交付格式无效";
      try {
        resolve(finish(output, stderr, code, error));
      } catch (error) {
        reject(error);
      }
    };

    child.on("error", (error) => settle(-1, launchError(error)));
    child.on("close", (code) => {
      if (groupTermination) {
        clearTimeout(timer);
        void groupTermination.then(() => settle(code)).catch(reject);
      } else {
        settle(code);
      }
    });
    child.stdin.on("error", () => {});

    const prompt = buildPrompt(options);
    if (sendPrompt) child.stdin.end(prompt.endsWith("\n") ? prompt : prompt + "\n");
    else child.stdin.end();
  });
}
