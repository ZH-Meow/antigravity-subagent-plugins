import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { generateTaskId, resolveEndpointSecret, type StateStore, type TaskRecord } from "./state.js";
import { scrubSecrets } from "./secrets.js";
import type { ClaudePermissionMode } from "./types.js";

const WINDOWS = process.platform === "win32";
const SYSTEM32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
const PERMISSION_MODES: readonly ClaudePermissionMode[] = ["plan", "acceptEdits", "auto", "dontAsk"];

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile() && (!WINDOWS || /\.exe$/i.test(file));
  } catch {
    return false;
  }
}

export function detectClaudeBinary(): { command: string; displayHint: string; available: boolean } {
  const configured = process.env.CLAUDE_BIN?.trim();
  const executable = WINDOWS ? "claude.exe" : "claude";
  let command = configured ? path.resolve(configured) : "";
  const bareConfigured = configured && path.basename(configured) === configured;
  if (configured && !isExecutable(command) && bareConfigured) command = "";
  if (!command && WINDOWS) {
    const npmBin = process.env.APPDATA && path.join(process.env.APPDATA, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", executable);
    if (!configured && npmBin && isExecutable(npmBin)) command = npmBin;
    if (!command) {
      const file = configured ?? executable;
      const found = !file.startsWith("-") && !file.startsWith("/")
        ? spawnSync(path.join(SYSTEM32, "where.exe"), [file], { shell: false, windowsHide: true, encoding: "utf8" }).stdout
        : undefined;
      command = found?.split(/\r?\n/).map((line) => line.trim()).find(isExecutable) ?? "";
    }
  } else if (!command) {
    command = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
      .map((dir) => path.resolve(dir, configured ?? executable)).find(isExecutable) ?? "";
  }
  return { command: command || configured || executable, displayHint: command || configured || executable, available: Boolean(command && isExecutable(command)) };
}

export interface RunningTaskControl {
  cancel: (reason?: string) => boolean;
  getRecentActivity: () => string[];
}

export interface RunClaudeOptions {
  prompt: string;
  workdir?: string;
  resumeSessionId?: string;
  allowTakeover?: boolean;
  model?: string;
  provider?: string;
  effort?: string;
  permissionMode?: ClaudePermissionMode;
  timeoutSec?: number;
  onTaskStarted?: (task: TaskRecord, control: RunningTaskControl) => void;
}

function validateWorkdir(workdir: string | undefined): string {
  if (!workdir || !path.isAbsolute(workdir) || (WINDOWS && path.parse(workdir).root.length === 1)) {
    throw new Error("workdir 必须是存在的绝对目录");
  }
  const resolved = fs.realpathSync(workdir);
  if (!fs.statSync(resolved).isDirectory()) throw new Error("workdir 必须是目录");
  const roots = process.env.CLAUDE_SUBAGENT_ALLOWED_ROOTS?.split(path.delimiter).map((root) => root.trim()).filter(Boolean);
  if (roots?.length && !roots.some((root) => {
    if (!path.isAbsolute(root) || !fs.existsSync(root)) return false;
    const relative = path.relative(fs.realpathSync(root), resolved);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  })) throw new Error("workdir 超出 CLAUDE_SUBAGENT_ALLOWED_ROOTS");
  return resolved;
}

function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    return process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

export async function executeClaudeTask(
  store: StateStore,
  launchSpec: ReturnType<typeof detectClaudeBinary>,
  options: RunClaudeOptions,
): Promise<{ task: TaskRecord; output: string }> {
  if (!launchSpec.available) throw new Error("找不到可执行的 Claude Code CLI，请检查 CLAUDE_BIN");
  const resume = options.resumeSessionId?.trim();
  const original = resume ? store.findTaskById(resume) : undefined;
  const sessionId = original ? original.claudeSessionId : resume;
  if (options.resumeSessionId !== undefined && (!sessionId || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(sessionId))) {
    throw new Error("续接需要有效的 Claude 会话 UUID，或已记录会话的任务 ID");
  }
  const parent = original ?? (sessionId ? store.findTaskBySessionId(sessionId) : undefined);
  const workdir = validateWorkdir(options.workdir ?? parent?.workdir);
  const { effective } = store.buildPanelState(launchSpec.available, launchSpec.displayHint);
  const model = options.model?.trim() || parent?.model || effective.model;
  const provider = options.provider ?? parent?.provider ?? effective.provider;
  const effort = options.effort ?? parent?.effort ?? effective.effort;
  const permissionMode = options.permissionMode ?? parent?.permissionMode ?? effective.permissionMode;
  if (!PERMISSION_MODES.includes(permissionMode)) throw new Error("无效的权限模式");

  const endpoint = provider === "settings_default" ? undefined : store.findCustomEndpoint(provider);
  if (provider !== "settings_default" && !endpoint) {
    if (sessionId) throw new Error(`原任务使用的自定义接口（${provider}）已删除，请在 claude_resume 中显式传入 provider 参数指定新接口`);
    throw new Error("找不到指定的接口");
  }
  const env = { ...process.env };
  const endpointSecret = endpoint ? resolveEndpointSecret(endpoint) : "";
  const taskId = generateTaskId();
  const settingsEnv: Record<string, string> = {};
  let overrideSettingsFile: string | undefined;
  if (endpoint) {
    env.ANTHROPIC_BASE_URL = endpoint.baseUrl;
    settingsEnv.ANTHROPIC_BASE_URL = endpoint.baseUrl;
    if (endpoint.authMode === "api_key") {
      env.ANTHROPIC_API_KEY = endpointSecret;
      delete env.ANTHROPIC_AUTH_TOKEN;
      settingsEnv.ANTHROPIC_API_KEY = endpointSecret;
      settingsEnv.ANTHROPIC_AUTH_TOKEN = "";
    } else {
      env.ANTHROPIC_AUTH_TOKEN = endpointSecret;
      delete env.ANTHROPIC_API_KEY;
      settingsEnv.ANTHROPIC_AUTH_TOKEN = endpointSecret;
      settingsEnv.ANTHROPIC_API_KEY = "";
    }
    overrideSettingsFile = path.join(store.tmpDir, `settings-${process.pid}-${taskId}.json`);
  }
  function cleanupSettings(): void {
    if (!overrideSettingsFile) return;
    try {
      fs.rmSync(overrideSettingsFile, { force: true });
    } catch {
      return;
    }
    overrideSettingsFile = undefined;
    process.off("exit", cleanupSettings);
  }

  const args = ["-p", "--output-format", "stream-json", "--verbose"];
  if (overrideSettingsFile) args.push("--settings", overrideSettingsFile);
  if (sessionId) args.push("--resume", sessionId);
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  args.push("--permission-mode", permissionMode);

  const secrets = store.knownSecrets();
  if (endpointSecret) secrets.push(endpointSecret);
  const clean = (value: string) => scrubSecrets(value, secrets);
  const task: TaskRecord = {
    taskId, instanceId: store.instanceId, claudeSessionId: sessionId, status: "running",
    model, provider, effort, permissionMode, isResume: Boolean(sessionId), parentSessionId: sessionId,
    workdir, promptPreview: clean(options.prompt).slice(0, 240), startedAt: new Date().toISOString(),
  };
  let child: ChildProcessWithoutNullStreams;
  try {
    if (overrideSettingsFile) {
      process.once("exit", cleanupSettings);
      fs.writeFileSync(overrideSettingsFile, JSON.stringify({ env: settingsEnv }), { mode: 0o600 });
    }
    store.recordTaskStart(store.sanitizeTask(task, secrets), sessionId, options.allowTakeover);
    child = spawn(launchSpec.command, args, { cwd: workdir, env, shell: false, windowsHide: true, detached: !WINDOWS });
  } catch (error) {
    cleanupSettings();
    throw error;
  }
  const recentActivity: string[] = [];
  const assistantText: string[] = [];
  let result: string | undefined;
  let sawResultEvent = false;
  let resultError = false;
  let processError: string | undefined;
  let stderr = "";
  let stopReason: string | undefined;
  let wasCancelled = false;
  let forceKill: Promise<void> | undefined;
  const activity = (kind: string, value: string) => {
    recentActivity.push(`[${kind}] ${clean(value).replace(/\s+/g, " ").slice(0, 120)}`);
    if (recentActivity.length > 12) recentActivity.shift();
  };
  const stop = (reason: string, cancelled: boolean) => {
    if (stopReason !== undefined) return true;
    const pid = child.pid;
    if (!pid || child.exitCode !== null || child.signalCode !== null) return false;
    if (!WINDOWS) {
      if (!signalGroup(pid, "SIGTERM")) return false;
      forceKill = new Promise<void>((resolve) => {
        setTimeout(() => {
          try {
            signalGroup(pid, "SIGKILL");
          } catch (error) {
            processError = String(error);
          } finally {
            resolve();
          }
        }, 2_500);
      });
    } else {
      const killer = spawn(path.join(SYSTEM32, "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
        shell: false, windowsHide: true, stdio: "ignore",
      });
      killer.on("error", () => child.kill());
      killer.on("exit", (code) => { if (code !== 0) child.kill(); });
    }
    stopReason = clean(reason);
    wasCancelled = cancelled;
    return true;
  };

  child.on("error", (error) => { processError = error.message; });
  child.stdin.on("error", (error) => { processError ??= error.message; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8_192); });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.once("line", cleanupSettings);
  lines.on("line", (line) => {
    if (!line.startsWith("{")) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (typeof event.session_id === "string" && event.session_id !== task.claudeSessionId) {
      task.claudeSessionId = event.session_id;
      store.recordTaskStart(store.sanitizeTask(task, secrets));
    }
    if (event.type === "assistant" && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type === "tool_use") activity("tool", `${block.name}: ${JSON.stringify(block.input) ?? ""}`);
        if (block?.type === "thinking" && typeof block.thinking === "string") activity("think", block.thinking);
        if (block?.type === "text" && typeof block.text === "string") {
          assistantText.push(block.text);
          activity("msg", block.text);
        }
      }
    }
    if (event.type === "result") {
      sawResultEvent = true;
      if (typeof event.result === "string") result = event.result;
      resultError = event.is_error === true;
      if (typeof event.total_cost_usd === "number") task.costUsd = event.total_cost_usd;
      if (typeof event.num_turns === "number") task.numTurns = event.num_turns;
    }
  });

  const closed = new Promise<number | null>((resolve) => {
    child.once("close", (code) => {
      cleanupSettings();
      resolve(code);
    });
    child.once("error", () => {
      cleanupSettings();
      resolve(null);
    });
  });
  const timeout = options.timeoutSec === undefined ? undefined : setTimeout(
    () => {
      try {
        stop(`任务超过 ${options.timeoutSec} 秒`, false);
      } catch (error) {
        processError = String(error);
      }
    }, options.timeoutSec * 1_000,
  );
  options.onTaskStarted?.(task, {
    cancel: (reason) => stop(reason?.trim() || "任务已取消", true),
    getRecentActivity: () => [...recentActivity],
  });
  child.stdin.write(options.prompt);
  child.stdin.end();
  const exitCode = await closed;
  clearTimeout(timeout);
  await forceKill;
  const output = result?.trim() ? result : assistantText.join("\n\n");
  const incompleteResult = !sawResultEvent
    ? "Claude Code 进程已退出但结果不完整（未收到最终 result 完成事件）"
    : undefined;
  const failure = stopReason ?? (processError || resultError || exitCode !== 0
    ? processError ?? (stderr.trim() || result || `Claude Code 退出 (${exitCode ?? "signal"})`)
    : incompleteResult);
  const finished = store.recordTaskFinish(store.sanitizeTask({
    ...task, status: failure ? "failed" : "completed", exitCode, cancelled: wasCancelled || undefined,
    finishedAt: new Date().toISOString(), durationSec: Math.round(((Date.now() - Date.parse(task.startedAt)) / 1_000) * 10) / 10,
    summary: clean(output).slice(0, 500), error: failure,
  }, secrets), output, secrets);
  return { task: finished, output: clean(output) };
}
