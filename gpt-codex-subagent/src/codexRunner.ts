import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { CustomEndpointStored, SandboxMode, SubagentTask } from "./types.js";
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
  cancel: (reason?: string) => boolean;
  getRecentActivity: () => string[];
}

export interface RunCodexOptions {
  prompt: string;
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
    if (Array.isArray(item.content)) {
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

function summarizeActivityFromJsonEvent(ev: Record<string, unknown>): string | null {
  if ((ev.type === "item.completed" || ev.type === "item.started") && ev.item && typeof ev.item === "object") {
    const item = ev.item as Record<string, unknown>;
    const itemType = typeof item.type === "string" ? item.type : "";
    if (itemType === "command_execution" && typeof item.command === "string") {
      return `[cmd] ${item.command.trim().slice(0, 140)}`;
    }
    if (itemType === "file_change" && Array.isArray(item.changes)) {
      const paths = item.changes
        .map((c) => (c && typeof c === "object" && typeof (c as { path?: unknown }).path === "string" ? (c as { path: string }).path : ""))
        .filter(Boolean)
        .slice(0, 4);
      if (paths.length) return `[edit] ${paths.join(", ")}`;
    }
    if (itemType === "reasoning" && typeof item.text === "string" && item.text.trim()) {
      return `[think] ${item.text.trim().slice(0, 140)}`;
    }
    if ((itemType === "agent_message" || itemType === "message") && typeof item.text === "string" && item.text.trim()) {
      return `[msg] ${item.text.trim().slice(0, 140)}`;
    }
  }
  return null;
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
  const parentSessionId = options.resumeSessionId?.trim();
  const isResume = options.resumeSessionId !== undefined;
  let targetCodexSessionId: string | undefined;
  let previousTask: SubagentTask | undefined;
  if (isResume) {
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

  const sandbox = isResume
    ? previousTask?.sandbox ?? "read-only"
    : options.sandbox ?? "workspace-write";
  if (sandbox !== "read-only" && sandbox !== "workspace-write") {
    throw new Error("沙箱策略只允许 read-only 或 workspace-write");
  }
  const workdir = options.workdir ?? (isResume ? previousTask?.workdir ?? process.cwd() : "");
  const resolvedWorkdir = resolveWorkdir(workdir);

  const override = store.readOverride();
  const requestedModel = options.model?.trim();
  const requestedProvider = options.provider?.trim();
  const requestedEffort = options.reasoningEffort?.trim();
  const inheritModel = requestedModel === "inherit";
  const inheritProvider = requestedProvider === "inherit";
  const inheritEffort = requestedEffort === "inherit";

  if (isResume && previousTask) {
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
      if (isResume && previousTask && !requestedProvider) {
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
  const task: SubagentTask = {
    taskId,
    instanceId: store.instanceId,
    codexSessionId: targetCodexSessionId,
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
    parentSessionId,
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
    task.status = ok ? "completed" : "failed";
    task.finishedAt = new Date().toISOString();
    task.durationSec = Number(((Date.now() - startedAtMs) / 1000).toFixed(1));
    task.exitCode = code;
    task.summary = safeOutput ? safeOutput.slice(0, 600) : undefined;
    if (!ok) task.error = error ?? (safeStderr.slice(-600) || "Codex 退出码: " + code);
    store.finishTask(task, output, secrets);
    return { ok, task: store.sanitizeTask(task, secrets), output: safeOutput, stderr: safeStderr, exitCode: code };
  };

  if (!launchSpec.available) {
    store.registerTaskStart(task, launchSecrets, targetCodexSessionId, options.allowTakeover, legacyMigrationPatch);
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

  if (isResume && targetCodexSessionId) {
    args.push("resume");
    args.push("--json");
    if (options.skipGitRepoCheck !== false) {
      args.push("--skip-git-repo-check");
    }
    args.push("-c", "sandbox_mode=" + escapeTomlString(sandbox));
    appendModelAndProviderFlags();
    args.push("-o", lastMessageFile);
    args.push(targetCodexSessionId);
    args.push("-");
  } else {
    args.push("--json");
    if (options.skipGitRepoCheck !== false) {
      args.push("--skip-git-repo-check");
    }
    args.push("-C", resolvedWorkdir);
    args.push("-s", sandbox);
    appendModelAndProviderFlags();
    args.push("-o", lastMessageFile);
    args.push("-");
  }

  const timeoutMs = Math.max(30, options.timeoutSec ?? 600) * 1000;
  store.registerTaskStart(task, launchSecrets, targetCodexSessionId, options.allowTakeover, legacyMigrationPatch);

  return await new Promise<RunCodexResult>((resolve, reject) => {
    const launchError = (error: unknown) => "启动 Codex 进程失败: " +
      (error instanceof Error ? error.message : String(error));
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(launchSpec.command, args, {
        cwd: resolvedWorkdir,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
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
    const recentActivity: string[] = [];
    let timedOut = false;
    let cancelReason: string | undefined;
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

    options.onTaskStarted?.(store.sanitizeTask(task, launchSecrets), {
      cancel: (reason?: string) => {
        if (settled || child.pid === undefined) return false;
        if (cancelReason) return true;
        if (!terminating && (child.exitCode !== null || child.signalCode !== null)) return false;
        cancelReason = reason?.trim() || "已被中途叫停以便纠偏";
        terminateTree();
        return true;
      },
      getRecentActivity: () => [...recentActivity],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      terminateTree();
    }, timeoutMs);

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const ev = JSON.parse(trimmed) as Record<string, unknown>;
        if (ev.type === "turn.completed") sawTurnCompleted = true;
        const sid = extractSessionIdFromJsonEvent(ev);
        if (sid && task.codexSessionId !== sid) {
          task.codexSessionId = sid;
          store.upsertTask(task, launchSecrets);
        }
        const activity = summarizeActivityFromJsonEvent(ev);
        if (activity) {
          recentActivity.push(scrubSecrets(activity, launchSecrets));
          if (recentActivity.length > 8) recentActivity.shift();
        }
        const msg = extractTextFromJsonEvent(ev);
        if (msg) {
          agentMessages.push(msg);
        }
        const err = extractFatalErrorFromJsonEvent(ev);
        if (err) {
          jsonErrors.push(err);
        }
      } catch {
        // Non-JSON diagnostic line; keep in rawStdout
      }
    };

    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      if (settled) return;
      rawStdout = (rawStdout + text).slice(-MAX_TAIL);
      stdoutBuf += text;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        handleLine(line);
      }
    });

    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      if (!settled) rawStderr = (rawStderr + text).slice(-MAX_TAIL);
    });

    const settle = (code: number | null, processError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (stdoutBuf.trim()) handleLine(stdoutBuf);

      let lastMessage = "";
      try {
        lastMessage = fs.readFileSync(lastMessageFile, "utf8").trim();
        fs.unlinkSync(lastMessageFile);
      } catch {}
      const output = lastMessage || agentMessages.join("\n\n").trim();
      const stderr = rawStderr.trim() || processError || (code !== 0 ? rawStdout.trim() : "");
      let error = cancelReason
        ? cancelReason
        : timedOut
          ? "任务超时（超过 " + Math.round(timeoutMs / 1000) + " 秒）"
          : processError ?? (jsonErrors.join("; ") || undefined);
      if (code === 0 && error === undefined && !sawTurnCompleted) {
        error = "Codex 进程已退出但结果不完整（未收到 turn.completed 完成事件）";
      }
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

    child.stdin.end(options.prompt.endsWith("\n") ? options.prompt : options.prompt + "\n");
  });
}
