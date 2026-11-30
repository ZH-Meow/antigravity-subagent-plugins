import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { detectClaudeBinary, executeClaudeTask, type RunClaudeOptions, type RunningTaskControl } from "./claudeRunner.js";
import { fetchModelsFromAnthropicEndpoint, normalizeAnthropicBaseUrl } from "./modelFetcher.js";
import { scrubSecrets } from "./secrets.js";
import { API_KEY_ENV_PATTERN, resolveEndpointSecret, StateStore, type TaskRecord } from "./state.js";

declare const __PANEL_HTML__: string;

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const APP_URI = "ui://claude-code/panel.html";
const PANEL_TITLE = "Claude Code 子代理";
const appMeta = { ui: { visibility: ["app" as const] } };
const waitSchema = z.number().int().min(0).max(150).default(120);
const effortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
const permissionSchema = z.enum(["plan", "acceptEdits", "auto", "dontAsk"]);
const authSchema = z.enum(["auth_token", "api_key"]);
const apiKeyEnvSchema = z.string().trim().regex(API_KEY_ENV_PATTERN, "无效的 API Key 环境变量名").optional();
const nonempty = z.string().trim().min(1);
const launchSchema = {
  prompt: z.string().min(1), model: nonempty.optional(), provider: nonempty.optional(),
  effort: effortSchema.optional(), permission_mode: permissionSchema.optional(),
  timeout_sec: z.number().int().min(1).max(2_147_483).optional(), wait_sec: waitSchema,
};

function dataDir(): string {
  const args = process.argv.slice(2);
  for (const [index, arg] of args.entries()) {
    const value = arg === "--data-dir" ? args[index + 1] : arg.startsWith("--data-dir=") ? arg.slice(11) : undefined;
    if (value?.trim()) return value.trim();
  }
  return process.env.CLAUDE_SUBAGENT_DATA_DIR?.trim() || path.join(rootDir, ".data");
}

const store = new StateStore(path.resolve(dataDir()));
const launchSpec = detectClaudeBinary();
const server = new McpServer({ name: "claude-code-subagent", version: "1.1.4" });
const runningTasks = new Map<string, { pending: Promise<TaskRecord>; control: RunningTaskControl }>();

function panelState() {
  return store.buildPanelState(launchSpec.available, launchSpec.displayHint);
}

function reply(text: string, structuredContent: Record<string, unknown>, isError = false): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent, isError };
}

function guardTool<Args>(handler: (args: Args) => CallToolResult | Promise<CallToolResult>) {
  return async (args: Args): Promise<CallToolResult> => {
    const { apiKey, apiKeyEnv } = (args as { apiKey?: string; apiKeyEnv?: string } | undefined) ?? {};
    const envKey = apiKeyEnv ? process.env[apiKeyEnv] : undefined;
    const secrets = [apiKey, apiKey?.trim(), envKey].filter((value): value is string => Boolean(value));
    try {
      secrets.push(...store.knownSecrets());
      return await handler(args);
    } catch (error) {
      const message = scrubSecrets(error instanceof Error ? error.message : String(error), secrets);
      return reply(message, { ok: false, error: message }, true);
    }
  };
}

function taskById(taskId: string): TaskRecord {
  const task = store.findTaskById(taskId);
  if (!task) throw new Error("找不到指定任务");
  return task;
}

function taskResult(task: TaskRecord, recentActivity: string[] = []): CallToolResult {
  const safe = store.sanitizeTask(task);
  if (safe.status === "running") {
    const nextStep = `用 claude_wait 等待任务 ${safe.taskId}。如果执行偏离目标，用 claude_cancel 急刹，再用 claude_resume 续接并纠偏。`;
    return reply([nextStep, ...recentActivity].join("\n"), { ...safe, ok: true, recentActivity, nextStep });
  }
  const output = scrubSecrets(store.readTaskOutput(safe.taskId) ?? safe.summary ?? "", store.knownSecrets());
  if (safe.status === "lost") {
    return reply(["任务已失去跟踪（后台子进程是否停止仍未知）", output].filter(Boolean).join("\n"), {
      ...safe, ok: false, trackingLost: true, output,
    }, true);
  }
  const ok = safe.status === "completed";
  const nextStep = safe.cancelled && safe.claudeSessionId
    ? `可用 claude_resume 续接会话 ${safe.claudeSessionId} 并提供纠偏指令。` : undefined;
  return reply([safe.error, output, nextStep].filter(Boolean).join("\n") || "任务已结束", {
    ...safe, ok, output, nextStep,
  }, !ok);
}

async function waitForTask(taskId: string, seconds: number): Promise<CallToolResult> {
  const deadline = performance.now() + seconds * 1_000;
  const running = runningTasks.get(taskId);
  if (running && seconds > 0) {
    const timer = new AbortController();
    try {
      await Promise.race([running.pending, delay(deadline - performance.now(), undefined, { signal: timer.signal })]);
    } finally {
      timer.abort();
    }
  }
  for (;;) {
    const task = taskById(taskId);
    if (task.status !== "running") return taskResult(task);
    const timeLeft = deadline - performance.now();
    if (seconds === 0 || timeLeft <= 0) return taskResult(task, running?.control.getRecentActivity());
    await delay(Math.min(timeLeft, 500));
  }
}

function startTask(options: RunClaudeOptions, waitSec: number): Promise<CallToolResult> {
  let started: { taskId: string; control: RunningTaskControl } | undefined;
  const pending = executeClaudeTask(store, launchSpec, {
    ...options,
    onTaskStarted: (task, control) => { started = { taskId: task.taskId, control }; },
  }).then(({ task }) => task);
  if (!started) return pending.then((task) => taskResult(task));
  const { taskId, control } = started;
  runningTasks.set(taskId, { pending, control });
  const forget = () => { runningTasks.delete(taskId); };
  void pending.then(forget, forget);
  return waitForTask(taskId, waitSec);
}

registerAppResource(server, "Claude Code 子代理面板", APP_URI, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
  contents: [{ uri: APP_URI, mimeType: RESOURCE_MIME_TYPE, text: __PANEL_HTML__ }],
}));

registerAppTool(server, "open_claude_panel", {
  title: PANEL_TITLE,
  description: "打开 Claude Code 子代理配置与任务面板。",
  inputSchema: {},
  _meta: {
    ui: { resourceUri: APP_URI },
    "com.google.antigravity/ui": { entrypoints: [{ type: "aux_pane", title: PANEL_TITLE }, { type: "global", title: PANEL_TITLE }] },
  },
}, guardTool(() => reply("已打开 Claude Code 子代理面板", { ...panelState() })));

server.registerTool("claude_run", {
  description: "在绝对工作目录中运行 Claude Code。等待到期时返回任务 ID 和最近动态，可继续等待或急刹。",
  inputSchema: { ...launchSchema, workdir: nonempty },
}, guardTool(({ permission_mode, timeout_sec, wait_sec, ...args }) =>
  startTask({ ...args, permissionMode: permission_mode, timeoutSec: timeout_sec }, wait_sec)));

server.registerTool("claude_resume", {
  description: "通过任务 ID 或 Claude 会话 UUID 续接任务并提供新指令。已有任务默认沿用其工作目录和权限模式。",
  inputSchema: {
    ...launchSchema, session_id: nonempty, workdir: nonempty.optional(),
    allow_takeover: z.boolean().optional().default(false)
      .describe("同会话存在 lost 失联任务时默认拒绝续接。确认原后台进程已停止后传 true 显式接管。"),
  },
}, guardTool(({ session_id, allow_takeover, permission_mode, timeout_sec, wait_sec, ...args }) =>
  startTask({ ...args, resumeSessionId: session_id, allowTakeover: allow_takeover, permissionMode: permission_mode, timeoutSec: timeout_sec }, wait_sec)));

server.registerTool("claude_wait", {
  description: "等待任务完成，单次 0 至 150 秒，默认 120 秒。",
  inputSchema: { task_id: nonempty, wait_sec: waitSchema },
}, guardTool(({ task_id, wait_sec }) => waitForTask(task_id, wait_sec)));

server.registerTool("claude_cancel", {
  description: "急刹正在运行的任务。已记录的会话可用于 claude_resume 纠偏。",
  inputSchema: { task_id: nonempty, reason: z.string().optional() },
}, guardTool(async ({ task_id, reason }) => {
  const task = taskById(task_id);
  const running = runningTasks.get(task_id);
  const safe = store.sanitizeTask(task);
  if (task.status === "completed" || task.status === "failed") {
    return reply("任务已结束。", { ...safe, ok: true, cancelState: "already_finished" });
  }
  if (task.status === "running" && !running) {
    return reply("该任务正在由另一个活跃窗口运行，请在启动该任务的窗口中取消。", {
      ...safe, ok: false, cancelState: "other_instance",
    }, true);
  }
  if (task.status === "lost" || !running || !running.control.cancel(reason)) {
    return reply("已失去该任务的进程控制权，后台子进程是否已停止仍未知。", {
      ...safe, ok: false, cancelState: "lost",
    }, true);
  }
  const timer = new AbortController();
  let finished: TaskRecord | undefined;
  try {
    finished = await Promise.race([running.pending, delay(3_000, undefined, { signal: timer.signal })]);
  } finally {
    timer.abort();
  }
  const recentActivity = running.control.getRecentActivity();
  if (!finished) {
    return reply("已发送终止信号，进程仍在退出中，请稍后检查。", {
      ...store.sanitizeTask(taskById(task_id)), ok: true, cancelState: "cancelling", recentActivity,
    });
  }
  const current = store.sanitizeTask(finished);
  const nextStep = current.claudeSessionId ? `可用 claude_resume 续接 ${current.claudeSessionId} 并纠偏。` : undefined;
  return reply(["已确认终止任务。", nextStep].filter(Boolean).join(" "), {
    ...current, ok: true, cancelState: "cancelled", recentActivity, nextStep,
  });
}));

server.registerTool("claude_status", {
  description: "查看 Claude Code 可用状态、当前配置和近期任务。",
  inputSchema: { limit: z.number().int().min(1).max(50).default(10) },
}, guardTool(({ limit }) => {
  const { tasks, effective, claudeAvailable, claudeBinaryHint } = panelState();
  const recent = tasks.slice(0, limit).map((task) => ({
    ...task, recentActivity: runningTasks.get(task.taskId)?.control.getRecentActivity() ?? [],
  }));
  const lostCount = tasks.filter((task) => task.status === "lost").length;
  const lostSummary = lostCount ? `已记录 ${lostCount} 条失去跟踪的任务。` : "";
  return reply(`Claude Code ${claudeAvailable ? "可用" : "不可用"}，显示 ${recent.length} 条任务。${lostSummary}`, {
    ok: true, tasks: recent, effective, claudeAvailable, claudeBinaryHint,
  });
}));

registerAppTool(server, "claude_panel_get_state", {
  description: "读取配置面板状态。", inputSchema: {}, _meta: appMeta,
}, guardTool(() => reply("已读取面板状态", { ...panelState() })));

registerAppTool(server, "claude_panel_update_config", {
  description: "更新面板覆盖配置。",
  inputSchema: {
    model: z.string().nullable().optional(), provider: z.string().nullable().optional(),
    effort: effortSchema.nullable().optional(), permissionMode: permissionSchema.nullable().optional(),
    addCustomModel: nonempty.optional(),
  }, _meta: appMeta,
}, guardTool((args) => {
  store.updateOverride(args);
  return reply("已更新配置", { ...panelState() });
}));

registerAppTool(server, "claude_panel_reset_config", {
  description: "重置面板覆盖配置。", inputSchema: {}, _meta: appMeta,
}, guardTool(() => {
  store.resetOverride();
  return reply("已重置配置", { ...panelState() });
}));

registerAppTool(server, "claude_panel_save_endpoint", {
  description: "保存自定义 Anthropic 接口，可同时拉取模型。",
  inputSchema: {
    id: nonempty.optional(), name: z.string().optional(), baseUrl: nonempty, apiKey: z.string().optional(),
    apiKeyEnv: apiKeyEnvSchema,
    authMode: authSchema.optional(), setActive: z.boolean().optional(), fetchModels: z.boolean().optional().default(true),
  }, _meta: appMeta,
}, guardTool(async ({ fetchModels, ...args }) => {
  const endpoint = store.saveCustomEndpoint(args);
  let fetchResult: Awaited<ReturnType<typeof fetchModelsFromAnthropicEndpoint>> | undefined;
  if (fetchModels) {
    try {
      fetchResult = await fetchModelsFromAnthropicEndpoint(endpoint.baseUrl, resolveEndpointSecret(endpoint), endpoint.authMode);
    } catch (error) {
      fetchResult = { ok: false, models: [], endpointTried: "", error: scrubSecrets(String(error), store.knownSecrets()) };
    }
  }
  if (fetchResult?.ok) store.updateEndpointFetchedModels(endpoint, fetchResult.models);
  return reply(fetchResult?.error ? `已保存接口。${fetchResult.error}` : "已保存接口", {
    ...panelState(), savedEndpointId: endpoint.id, fetchResult,
  });
}));

registerAppTool(server, "claude_panel_fetch_models", {
  description: "从自定义或临时 Anthropic 接口拉取模型。",
  inputSchema: {
    endpointId: nonempty.optional(), baseUrl: nonempty.optional(), apiKey: z.string().optional(),
    apiKeyEnv: apiKeyEnvSchema, authMode: authSchema.optional(),
  },
  _meta: appMeta,
}, guardTool(async ({ endpointId, baseUrl, apiKey, apiKeyEnv, authMode }) => {
  const endpoint = endpointId ? store.findCustomEndpoint(endpointId) : undefined;
  if (endpointId && !endpoint) throw new Error("找不到指定的接口");
  const targetUrl = normalizeAnthropicBaseUrl(baseUrl ?? endpoint?.baseUrl ?? "");
  if (!targetUrl) throw new Error("无效的 Anthropic 接口 URL");
  const matchingEndpoint = endpoint?.baseUrl === targetUrl ? endpoint : undefined;
  const effectiveKey = apiKeyEnv
    ? resolveEndpointSecret({ apiKey: "", apiKeyEnv })
    : apiKey?.trim() || (matchingEndpoint ? resolveEndpointSecret(matchingEndpoint) : undefined);
  const fetchResult = await fetchModelsFromAnthropicEndpoint(targetUrl, effectiveKey, authMode ?? endpoint?.authMode);
  if (fetchResult.ok && matchingEndpoint) store.updateEndpointFetchedModels(matchingEndpoint, fetchResult.models);
  return reply(fetchResult.error ?? "已拉取模型", { ...panelState(), fetchResult }, !fetchResult.ok);
}));

registerAppTool(server, "claude_panel_delete_endpoint", {
  description: "删除自定义接口。", inputSchema: { id: nonempty }, _meta: appMeta,
}, guardTool(({ id }) => {
  store.deleteCustomEndpoint(id);
  return reply("已删除接口", { ...panelState() });
}));

registerAppTool(server, "claude_panel_clear_tasks", {
  description: "默认仅清理 completed/failed 任务及输出（保留 running 与 lost）；传入 scope='lost' 时单独清理失联记录。",
  inputSchema: { scope: z.enum(["finished", "lost"]).optional().default("finished") },
  _meta: appMeta,
}, guardTool(({ scope }) => {
  store.clearFinishedTasks(scope);
  return reply(scope === "lost" ? "已清除失联任务记录" : "已清除已完成/失败任务", { ...panelState() });
}));

await server.connect(new StdioServerTransport());
