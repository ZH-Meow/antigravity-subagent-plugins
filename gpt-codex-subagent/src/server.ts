import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { StateStore } from "./state.js";
import { classifyCodexError, detectCodexBinary, executeCodexTask, type RunCodexOptions, type RunningTaskControl } from "./codexRunner.js";
import { fetchModelsFromEndpoint, normalizeBaseUrl, probeEndpointHealth } from "./modelFetcher.js";
import { scrubSecrets } from "./secrets.js";
import type { CustomEndpointStored, OutputDetailLevel, SubagentTask, WaitUntilMode } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = "ui://gpt-codex/panel.html";
const waitSecSchema = z.number().int().min(0).max(150).optional().default(120)
  .describe("单次等待秒数，范围 0–150，默认 120。填 0 立即返回任务状态，可用 codex_wait 续等。");

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function parseDataDirArg(): string {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--data-dir=")) {
      const v = arg.slice("--data-dir=".length).trim();
      if (v) return v;
    } else if (arg === "--data-dir" && argv[i + 1]) {
      return argv[i + 1].trim();
    }
  }
  if (process.env.GPT_CODEX_DATA_DIR?.trim()) {
    return process.env.GPT_CODEX_DATA_DIR.trim();
  }
  return path.resolve(__dirname, "..", ".data");
}

function loadPanelHtml(): string {
  const customPath = process.env.GPT_CODEX_PANEL_HTML?.trim();
  const htmlPath = customPath || path.resolve(__dirname, "panel.html");
  if (fs.existsSync(htmlPath)) {
    return fs.readFileSync(htmlPath, "utf8");
  }
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>GPT 子代理工作台</title></head>
<body style="background:#0d0f12;color:#e5e7eb;font-family:system-ui;padding:20px;">
  <h3>面板尚未构建</h3>
  <p>未找到 ${escapeHtml(htmlPath)}，请在插件目录运行 <code>npm run build</code>。</p>
</body></html>`;
}

const dataDir = parseDataDirArg();
const store = new StateStore(dataDir);
const launchSpec = detectCodexBinary();
interface ActiveTaskEntry {
  pending: Promise<SubagentTask>;
  control?: RunningTaskControl;
}
const runningTasks = new Map<string, ActiveTaskEntry>();

function toolError(error: unknown, extraSecrets: string[] = []): CallToolResult {
  const message = scrubSecrets(error instanceof Error ? error.message : String(error), [
    ...extraSecrets, ...store.knownSecrets(),
  ]);
  return { isError: true, content: [{ type: "text", text: message }], structuredContent: { ...classifyCodexError(message, {}), error: message } };
}

function guardTool<Args>(handler: (args: Args) => CallToolResult | Promise<CallToolResult>) {
  return async (args: Args): Promise<CallToolResult> => {
    const apiKey = (args as { apiKey?: string } | undefined)?.apiKey?.trim();
    const secrets = [...store.knownSecrets(), ...(apiKey ? [apiKey] : [])];
    try {
      return await handler(args);
    } catch (error) {
      return toolError(error, secrets);
    }
  };
}

const server = new McpServer({ name: "gpt-codex-subagent", version: "2.0.0" });

function reply(text: string, data: object, isError = false): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent: { ...data }, isError };
}

function buildLiveOverlay(): Map<string, Partial<SubagentTask>> {
  const overlay = new Map<string, Partial<SubagentTask>>();
  for (const [id, entry] of runningTasks) {
    if (entry.control) overlay.set(id, entry.control.getLiveSnapshot());
  }
  return overlay;
}

function panelState() {
  return store.buildPanelState(launchSpec.available, launchSpec.displayHint, buildLiveOverlay());
}

function taskDetail(id: string, since = 0) {
  const live = buildLiveOverlay().get(id);
  const payload = store.getTaskDetail(id, live, runningTasks.has(id), !!live);
  payload.events = payload.events.filter(event => event.seq > since);
  return payload;
}

function active(task: SubagentTask) {
  return task.status === "running" || task.status === "cancelling";
}

function current(id: string): SubagentTask {
  const stored = store.findTaskById(id);
  if (!stored) throw new Error(`找不到任务：${id}`);
  return { ...stored, ...runningTasks.get(id)?.control?.getLiveSnapshot() };
}

function eventsAfter(task: SubagentTask, since: number) {
  const events = new Map(store.readTaskEvents(task.taskId, since, Infinity).map(event => [event.seq, event]));
  for (const event of task.recentEvents ?? []) if (event.seq > since) events.set(event.seq, event);
  return [...events.values()].sort((first, second) => first.seq - second.seq);
}

function overview(task: SubagentTask) {
  return `[${task.status}] ${task.taskId} ${task.title ?? task.model} #${task.lastEventSeq ?? 0}` +
    (task.currentCommand ? ` | ${task.currentCommand}` : "");
}

function finishedResult(task: SubagentTask, detail: OutputDetailLevel): CallToolResult {
  const secrets = store.knownSecrets();
  task = store.sanitizeTask(task, secrets);
  const { taskId, status, codexSessionId, model, provider, reasoningEffort, durationSec, workdir, handoff, scopeCheck } = task;
  const ok = status === "completed";
  const summary = (handoff?.summary || task.summary || task.error || "").slice(0, 800);
  const changedFiles = [...new Set([...(handoff?.changedFiles ?? []), ...(scopeCheck?.observedFiles ?? task.observedFiles ?? [])])];
  const warnings = [...(scopeCheck?.outOfScopeFiles ?? []), ...(scopeCheck?.forbiddenTouched ?? []), ...(scopeCheck?.discrepancies ?? [])];
  const raw = detail === "compact" ? "" : scrubSecrets(store.readTaskOutput(taskId) ?? task.summary ?? "", secrets);
  const truncated = detail === "normal" && raw.length > 12000;
  const output = truncated ? raw.slice(0, 12000) : raw;
  const fallback = classifyCodexError(task.error ?? status, { cancelled: status === "cancelled", timedOut: status === "timed_out" });
  const failure = ok ? {} : {
    error: task.error ?? status, errorCode: task.errorCode ?? (status === "lost" ? "TRACKING_LOST" : fallback.errorCode),
    retryable: task.retryable ?? fallback.retryable, resumable: task.resumable ?? (!!codexSessionId && fallback.resumable),
    suggestedAction: task.suggestedAction ?? (status === "lost" ? "确认后台进程已停止再接管" : fallback.suggestedAction),
    trackingLost: status === "lost",
  };
  const text = [overview(task), `会话 ${codexSessionId ?? "-"} | ${model} | ${provider} | ${reasoningEffort} | ${durationSec ?? 0}s | ${workdir}`,
    status === "lost" && "已失去跟踪，后台是否停止仍未知", failure.error, summary !== output && summary,
    changedFiles.length && `改动：${changedFiles.join("、")}`, warnings.length && `范围告警：${warnings.join("、")}`,
    output, truncated && `已截断，请用 codex_result({ task_id: "${taskId}", detail: "full" }) 查看全文。`,
  ].filter(Boolean).join("\n");
  return reply(text, {
    ...(detail === "compact" ? { taskId, status, title: task.title, groupId: task.groupId, model, provider, reasoningEffort,
      workdir, durationSec, summary, outcome: handoff?.outcome, reviewStatus: task.reviewStatus } : { ...task, recentEvents: undefined, output, truncated }),
    ok, codexSessionId: codexSessionId ?? null, changedFiles, warnings, ...failure,
  }, !ok);
}

async function waitForTask(ids: string[], waitSec: number, detail: OutputDetailLevel, until: WaitUntilMode = "any", since = 0, batch = false) {
  const deadline = performance.now() + waitSec * 1000;
  for (;;) {
    const rows = ids.map(id => {
      const task = current(id);
      return { task, events: eventsAfter(task, since) };
    });
    const live = rows.filter(row => active(row.task));
    const ready = !live.length || (until === "any" && live.length < ids.length) ||
      (until === "attention" && rows.some(({ task, events }) => ["failed", "timed_out", "lost"].includes(task.status) || events.some(event => event.kind === "error"))) ||
      (until === "change" && rows.some(({ task, events }) => !active(task) || events.length || (task.lastEventSeq ?? 0) > since));
    const remaining = deadline - performance.now();
    if (ready || remaining <= 0) {
      const results = rows.map(({ task, events }) => {
        const recent = detail === "full" ? events : events.slice(detail === "compact" ? -2 : -8);
        const recentActivity = recent.map(event => `#${event.seq} ${event.summary}`);
        const result = active(task) ? reply(overview(task), {
          ok: true, taskId: task.taskId, status: task.status, codexSessionId: task.codexSessionId ?? null,
          elapsedSec: Math.round((Date.now() - Date.parse(task.startedAt)) / 1000), currentCommand: task.currentCommand,
          timeoutAt: task.timeoutAt, nextStep: `codex_wait({ task_id: "${task.taskId}" })`,
        }) : finishedResult(task, batch && detail === "normal" ? "compact" : detail);
        const header = result.content[0];
        return reply([header.type === "text" ? header.text : "", ...recentActivity].join("\n"), {
          ...result.structuredContent, recentActivity, lastEventSeq: task.lastEventSeq ?? 0,
        }, result.isError);
      });
      if (!batch) return results[0];
      return reply(results.flatMap(result => result.content.map(block => block.type === "text" ? block.text : "")).join("\n\n"),
        { until, runningCount: live.length, tasks: results.map(result => result.structuredContent) });
    }
    const interval = Math.min(remaining, 500);
    await Promise.race(live.map(({ task }) => {
      const control = runningTasks.get(task.taskId)?.control;
      return control ? control.waitForNextEvent(Math.max(since, task.lastEventSeq ?? 0), interval) : delay(interval);
    }));
  }
}

const reviewTargets = new Map<string, RunCodexOptions["reviewTarget"]>();
async function launch(options: RunCodexOptions) {
  let id: string | undefined;
  let control: RunningTaskControl | undefined;
  const pending = executeCodexTask(store, launchSpec, {
    ...options, onTaskStarted(task, handle) { id = task.taskId; control = handle; },
  }).then(result => result.task);
  if (!id) return (await pending).taskId;
  const taskId = id;
  runningTasks.set(taskId, { pending, control });
  if (options.reviewTarget) reviewTargets.set(taskId, options.reviewTarget);
  const forget = () => runningTasks.delete(taskId);
  void pending.then(forget, forget);
  return taskId;
}

async function startTask(options: RunCodexOptions, waitSec: number, detail: OutputDetailLevel) {
  const existing = options.requestId && store.findTaskByRequestId(options.requestId);
  if (existing) return active(existing) ? waitForTask([existing.taskId], waitSec, detail) : finishedResult(existing, detail);
  const conflicts = options.ownedFiles?.length ? store.detectScopeConflicts([
    { ...options, taskId: "new", status: "running", workdir: options.workdir ?? store.findTaskByAnyId(options.resumeSessionId ?? "")?.workdir ?? "",
      model: "", provider: "", reasoningEffort: "", isResume: false, promptPreview: "", startedAt: "" },
    ...store.readTasks().filter(active),
  ]).filter(conflict => conflict.taskIds.includes("new")) : [];
  const result = await waitForTask([await launch(options)], waitSec, detail);
  if (conflicts.length) result.content.push({ type: "text", text: `⚠ 范围冲突：${conflicts.map(item => `${item.taskIds[1]} ${item.fileOrPattern}`).join("、")}` });
  return result;
}

async function cancelTask(id: string, reason: string | undefined, by: "user" | "agent") {
  let task = current(id);
  const entry = runningTasks.get(id);
  let cancelState = task.status === "lost" ? "lost" : active(task) ? "other_instance" : "already_finished";
  if (active(task) && entry?.control) {
    const sent = entry.control.cancel(reason, by);
    const timer = new AbortController();
    try {
      task = await Promise.race([entry.pending, delay(5000, undefined, { signal: timer.signal })]) ?? current(id);
    } finally { timer.abort(); }
    cancelState = task.status === "cancelled" ? "cancelled" : task.status === "lost" ? "lost" : !active(task) ? "already_finished" : sent ? "cancelling" : "cancel_failed";
  }
  return { taskId: id, status: task.status, cancelled: cancelState === "cancelled", cancelState, codexSessionId: task.codexSessionId ?? null };
}

const title = "GPT 子代理工作台";
registerAppResource(server, title, APP_URI, { mimeType: RESOURCE_MIME_TYPE, _meta: { ui: { prefersBorder: false } } }, async () => ({
  contents: [{ uri: APP_URI, mimeType: RESOURCE_MIME_TYPE, text: loadPanelHtml(), _meta: { ui: { prefersBorder: false } } }],
}));
registerAppTool(server, "open_gpt_panel", {
  title, description: "打开 GPT 子代理工作台，配置模型、接口与任务。", inputSchema: {},
  _meta: { ui: { resourceUri: APP_URI }, "com.google.antigravity/ui": { entrypoints: [
    { type: "aux_pane", title }, { type: "global", title },
  ] } },
}, guardTool(() => {
  const state = panelState();
  const { effective, stats } = state;
  return reply([`生效模型：${effective.model}`, `提供商：${effective.providerDisplayName}`, `强度：${effective.reasoningEffort}`,
    `运行中：${stats.runningCount}`, `待验收：${stats.pendingReviewCount}`, `异常：${stats.attentionCount}`].join("\n"), state);
}));

const id = z.string().trim().min(1);
const optionalText = z.string().optional();
const flag = z.boolean().optional();
const paths = z.array(id).optional();
const effort = z.enum(["inherit", "low", "medium", "high", "xhigh", "ultra", "max"]).optional();
const sandbox = z.enum(["read-only", "workspace-write"]).optional();
const level = z.enum(["compact", "normal", "full"]);
const reviewStatus = z.enum(["unreviewed", "pending", "approved", "rejected"]);
const since = z.number().int().nonnegative().optional();
const extra = z.number().int().min(1).max(1800);
const filters = { task_id: id.optional(), task_ids: z.array(id).min(1).optional() };
const common = {
  title: optionalText, model: optionalText, provider: optionalText, reasoning_effort: effort,
  worktree: flag, ephemeral: flag, use_output_schema: flag, timeout_sec: z.number().int().min(30).max(3600).optional(),
  wait_sec: waitSecSchema, detail: level.default("normal"),
};
const scope = { group_id: optionalText, sandbox, owned_files: paths, forbidden_files: paths };
const continuation = { ...common, session_id: id, prompt: z.string().min(1), workdir: id.optional(), images: paths };

function dispatch(args: z.infer<z.ZodObject<typeof common>> & { prompt?: string; workdir?: string; images?: string[] }, options: Partial<RunCodexOptions>) {
  return startTask({ prompt: args.prompt ?? "", title: args.title, workdir: args.workdir, model: args.model, provider: args.provider,
    reasoningEffort: args.reasoning_effort, images: args.images, worktree: args.worktree, ephemeral: args.ephemeral,
    useOutputSchema: args.use_output_schema, timeoutSec: args.timeout_sec, ...options }, args.wait_sec, args.detail);
}

server.registerTool("codex_run", {
  description: "启动新任务。workdir 填项目绝对路径，request_id 防止重复派单，wait_sec 为 0 时立即返回。",
  inputSchema: { ...common, ...scope, prompt: z.string().min(1), workdir: id, skip_git_repo_check: z.boolean().default(true),
    mode: z.enum(["implement", "review", "research", "free"]).optional(), preset: id.optional(), profile: optionalText,
    images: paths, add_dirs: paths, acceptance_criteria: paths, validation: z.enum(["none", "targeted", "specified"]).optional(),
    validation_command: optionalText, request_id: id.optional() },
}, guardTool(args => dispatch(args, {
  taskKind: "run", groupId: args.group_id, sandbox: args.sandbox, skipGitRepoCheck: args.skip_git_repo_check,
  mode: args.mode, presetId: args.preset ?? store.readOverride().activePresetId ?? undefined, profile: args.profile,
  addDirs: args.add_dirs, ownedFiles: args.owned_files, forbiddenFiles: args.forbidden_files,
  acceptanceCriteria: args.acceptance_criteria, validation: args.validation, validationCommand: args.validation_command, requestId: args.request_id,
})));

server.registerTool("codex_resume", {
  description: "按任务 ID 或 Codex UUID 续接。仅在确认失联进程停止后使用 allow_takeover。",
  inputSchema: { ...continuation, allow_takeover: z.boolean().default(false) },
}, guardTool(args => dispatch(args, { taskKind: "resume", resumeSessionId: args.session_id, allowTakeover: args.allow_takeover })));

server.registerTool("codex_fork", {
  description: "从已有任务或 Codex 会话分叉，独立探索另一方案。", inputSchema: { ...continuation, ...scope },
}, guardTool(args => dispatch(args, { taskKind: "fork", resumeSessionId: args.session_id, groupId: args.group_id,
  sandbox: args.sandbox, ownedFiles: args.owned_files, forbiddenFiles: args.forbidden_files })));

server.registerTool("codex_review", {
  description: "只读审查未提交改动、基准分支、指定提交或自定义目标。",
  inputSchema: { ...common, workdir: id, target: z.enum(["uncommitted", "base", "commit", "custom"]).default("uncommitted"),
    base_branch: optionalText, commit_sha: optionalText, prompt: optionalText, group_id: optionalText },
}, guardTool(args => dispatch(args, { taskKind: "review", sandbox: "read-only", groupId: args.group_id,
  reviewTarget: { kind: args.target, baseBranch: args.base_branch, commitSha: args.commit_sha, title: args.title } })));

server.registerTool("codex_wait", {
  description: "等待 task_id 或 task_ids。any 任一结束，all 全部结束，attention 异常，change 新事件或结束。",
  inputSchema: { ...filters, wait_sec: waitSecSchema, until: z.enum(["any", "all", "attention", "change"]).default("any"),
    since_seq: since, extend_timeout_sec: extra.optional(), detail: level.default("normal") },
}, guardTool(async args => {
  const ids = [...new Set([...(args.task_ids ?? []), ...(args.task_id ? [args.task_id] : [])])];
  if (!ids.length) throw new Error("至少传入 task_id 或 task_ids");
  const tasks = ids.map(current);
  const missed: string[] = [];
  if (args.extend_timeout_sec) for (const task of tasks) {
    if (active(task) && !runningTasks.get(task.taskId)?.control?.extendTimeout(args.extend_timeout_sec).ok) missed.push(task.taskId);
  }
  const result = await waitForTask(ids, args.wait_sec, args.detail, args.until, args.since_seq, !!args.task_ids);
  if (missed.length) result.content.push({ type: "text", text: `未能续期：${missed.join("、")}` });
  return result;
}));

server.registerTool("codex_cancel", {
  description: "叫停任务并保留会话 ID。lost 表示无法确认后台已停止。", inputSchema: { task_id: id, reason: optionalText },
}, guardTool(async args => {
  const result = await cancelTask(args.task_id, args.reason, "agent");
  const ok = ["cancelled", "cancelling", "already_finished"].includes(result.cancelState);
  const message = `${result.taskId} ${result.cancelState} | 会话 ${result.codexSessionId ?? "-"}`;
  if (ok) return reply(message, { ...result, ok });
  const error = toolError(message);
  return { ...error, structuredContent: { ...error.structuredContent, ...result, ok } };
}));

server.registerTool("codex_status", {
  description: "筛选任务，查看实时命令、增量动态及文件范围冲突。",
  inputSchema: { ...filters, group_id: optionalText, workdir: optionalText, status: optionalText,
    detail: level.default("normal"), since_seq: since, limit: z.number().int().min(1).max(50).default(10) },
}, guardTool(args => {
  const { tasks, effective, codexAvailable } = panelState();
  const ids = new Set(args.task_ids);
  if (args.task_id) ids.add(args.task_id);
  const selected = tasks.filter(task => (!ids.size || ids.has(task.taskId)) && (!args.group_id || task.groupId === args.group_id) &&
    (!args.workdir || task.workdir === args.workdir) && (!args.status || task.status === args.status)).slice(0, args.limit);
  const conflicts = store.detectScopeConflicts(tasks.filter(active));
  const lines = [`${effective.model} | ${effective.providerDisplayName} | ${effective.reasoningEffort} | CLI ${codexAvailable ? "可用" : "不可用"}`];
  const recentTasks = selected.map(task => {
    const events = eventsAfter(task, args.since_seq ?? 0).slice(args.detail === "full" ? 0 : args.detail === "compact" ? -1 : -5);
    lines.push(overview(task), ...events.map(event => `  #${event.seq} ${event.summary}`));
    return args.detail === "compact" ? { taskId: task.taskId, status: task.status, currentCommand: task.currentCommand,
      lastEventSeq: task.lastEventSeq, recentEvents: events } : { ...task, recentEvents: events };
  });
  for (const conflict of conflicts) lines.push(`⚠ ${conflict.message} ${conflict.taskIds.join(" / ")}`);
  return reply(lines.join("\n"), { effective, codexAvailable, recentTasks, conflicts });
}));

server.registerTool("codex_result", {
  description: "读取脱敏结果、交付单、改动核验及可选事件，按需标记验收状态。",
  inputSchema: { task_id: id, detail: level.default("full"), include_events: z.boolean().default(false), since_seq: since,
    review_status: reviewStatus.optional(), review_note: optionalText },
}, guardTool(args => {
  if (args.review_status || args.review_note !== undefined) store.setReviewStatus(args.task_id,
    args.review_status ?? current(args.task_id).reviewStatus ?? "unreviewed", args.review_note);
  const { task, events, handoff, scopeCheck } = taskDetail(args.task_id, args.since_seq);
  const result = active(task) ? reply(overview(task), { taskId: task.taskId, status: task.status, reviewStatus: task.reviewStatus }) :
    finishedResult({ ...task, handoff: handoff ?? undefined, scopeCheck: scopeCheck ?? undefined }, args.detail);
  return { ...result, structuredContent: { ...result.structuredContent,
    ...(args.detail === "compact" ? {} : { handoff, scopeCheck }), ...(args.include_events ? { events } : {}) } };
}));

function panelTool<Shape extends z.ZodRawShape>(name: string, inputSchema: Shape,
  handler: (args: z.infer<z.ZodObject<Shape>>) => object | Promise<object>) {
  registerAppTool(server, name, { inputSchema: inputSchema as z.ZodRawShape, _meta: { ui: { visibility: ["app"] } } },
    guardTool(async (args: unknown) => reply("ok", await handler(z.object(inputSchema).parse(args)))));
}

panelTool("panel_get_state", {}, panelState);
panelTool("panel_update_config", {
  model: z.string().nullish(), provider: z.string().nullish(), reasoningEffort: z.string().nullish(),
  addCustomModel: optionalText, activePresetId: z.string().nullish(),
}, args => {
  store.updateOverride(args);
  return panelState();
});
panelTool("panel_reset_config", {}, () => {
  store.resetOverride();
  return panelState();
});
panelTool("panel_apply_preset", { presetId: id }, args => {
  store.applyPreset(args.presetId);
  return panelState();
});

const endpoint = { endpointId: optionalText, baseUrl: optionalText, apiKey: optionalText };
function resolveEndpoint(args: z.infer<z.ZodObject<typeof endpoint>>) {
  const endpointId = args.endpointId?.trim();
  let url = args.baseUrl?.trim() ? normalizeBaseUrl(args.baseUrl) : "";
  if (args.baseUrl?.trim() && !url) throw new Error("请输入有效的 Base URL");
  let key = args.apiKey?.trim() ?? "";
  let saved: CustomEndpointStored | undefined;
  if (endpointId) {
    const custom = store.findCustomEndpoint(endpointId);
    const provider = custom ? undefined : store.resolveCodexProviderAuth(endpointId);
    if (!custom && !provider?.providerFound) throw new Error(provider?.error ?? `未知接口 ID：${endpointId}`);
    const configured = normalizeBaseUrl(custom?.baseUrl || provider?.baseUrl || "");
    url ||= configured;
    if (url && url === configured) {
      if (!key) {
        if (provider?.error) throw new Error(provider.error);
        key = custom ? store.resolveCustomEndpointKey(custom) : provider?.apiKey ?? "";
        saved = custom;
      } else if (custom && !custom.apiKeyEnv && key === custom.apiKey.trim()) saved = custom;
    }
  }
  if (!url) throw new Error("请输入 Base URL 或选择已配置接口");
  return { url, key, saved };
}

async function fetchModels(url: string, key: string, saved?: CustomEndpointStored) {
  const result = await fetchModelsFromEndpoint(url, key);
  if (saved && result.ok && result.resolvedBaseUrl) store.updateEndpointFetchedModels(saved, result.models, result.resolvedBaseUrl);
  return result;
}

panelTool("panel_save_endpoint", {
  id: optionalText, name: optionalText, baseUrl: id, apiKey: optionalText, apiKeyEnv: optionalText,
  wireApi: z.literal("responses").optional(), setActive: z.boolean().default(false), fetchModels: z.boolean().default(false),
}, async args => {
  const saved = store.saveCustomEndpoint(args);
  let fetchResult = null;
  if (args.fetchModels) {
    try {
      fetchResult = await fetchModels(saved.baseUrl, store.resolveCustomEndpointKey(saved), saved);
    } catch (error) {
      fetchResult = { ok: false, models: [], endpointTried: saved.baseUrl, error: scrubSecrets(String(error), store.knownSecrets()) };
    }
  }
  return { ...panelState(), savedEndpointId: saved.id, fetchResult };
});
panelTool("panel_fetch_models", endpoint, async args => {
  const { url, key, saved } = resolveEndpoint(args);
  const fetchResult = await fetchModels(url, key, saved);
  return { ...panelState(), fetchResult };
});
panelTool("panel_probe_endpoint", { ...endpoint, model: optionalText }, async args => {
  const { url, key } = resolveEndpoint(args);
  const health = await probeEndpointHealth(url, key, args.model);
  return { ...panelState(), health };
});
panelTool("panel_delete_endpoint", { id }, args => {
  store.deleteCustomEndpoint(args.id);
  return panelState();
});
panelTool("panel_clear_tasks", { scope: z.enum(["finished", "lost", "archived"]).optional(), workdir: optionalText }, args => {
  const removedCount = store.clearFinishedTasks(args.scope, args.workdir);
  return { ...panelState(), removedCount };
});
const taskKey = { taskId: id };
panelTool("panel_get_task_detail", { ...taskKey, sinceSeq: since }, args => taskDetail(args.taskId, args.sinceSeq));
panelTool("panel_cancel_task", { ...taskKey, reason: optionalText }, async args => {
  const { cancelState, cancelled } = await cancelTask(args.taskId, args.reason, "user");
  return { ...panelState(), cancelState, cancelled };
});
panelTool("panel_extend_timeout", { ...taskKey, extraSec: extra.default(300) }, args => {
  const result = runningTasks.get(args.taskId)?.control?.extendTimeout(args.extraSec);
  const task = current(args.taskId);
  return { ...panelState(), ok: result?.ok ?? false, timeoutAt: result?.timeoutAt ?? task.timeoutAt, timeoutSec: result?.timeoutSec ?? task.timeoutSec };
});

function originalScope(task: SubagentTask) {
  return { title: task.title, groupId: task.groupId, workdir: task.workdir, mode: task.mode, sandbox: task.sandbox,
    ownedFiles: task.ownedFiles, forbiddenFiles: task.forbiddenFiles, acceptanceCriteria: task.acceptanceCriteria,
    validation: task.validation, validationCommand: task.validationCommand };
}
const overrides = { model: optionalText, reasoningEffort: optionalText };
const followUp = { ...taskKey, ...overrides, prompt: id };
panelTool("panel_steer_task", { ...taskKey, prompt: id }, async args => {
  const stopped = await cancelTask(args.taskId, "用户纠偏", "user");
  if (!["cancelled", "already_finished"].includes(stopped.cancelState) || !stopped.codexSessionId) {
    return { ...panelState(), newTaskId: null, message: !stopped.codexSessionId ? "尚无可续接的会话 ID" : `未确认退出：${stopped.cancelState}` };
  }
  const newTaskId = await launch({ ...originalScope(current(args.taskId)), taskKind: "resume", resumeSessionId: stopped.codexSessionId, prompt: args.prompt });
  return { ...panelState(), newTaskId, message: "已续接纠偏" };
});
panelTool("panel_resume_task", { ...followUp, allowTakeover: flag }, async args => {
  const newTaskId = await launch({ ...originalScope(current(args.taskId)), taskKind: "resume", resumeSessionId: args.taskId,
    prompt: args.prompt, model: args.model, reasoningEffort: args.reasoningEffort, allowTakeover: args.allowTakeover });
  return { ...panelState(), newTaskId };
});
panelTool("panel_fork_task", { ...followUp, title: optionalText, worktree: flag }, async args => {
  const task = current(args.taskId);
  const newTaskId = await launch({ ...originalScope(task), taskKind: "fork", resumeSessionId: task.taskId, prompt: args.prompt,
    title: args.title ?? task.title, worktree: args.worktree, model: args.model, reasoningEffort: args.reasoningEffort });
  return { ...panelState(), newTaskId };
});
panelTool("panel_retry_task", { ...taskKey, ...overrides, provider: optionalText }, async args => {
  const task = current(args.taskId);
  const review = task.taskKind === "review";
  const newTaskId = await launch({ ...originalScope(task), taskKind: review ? "review" : "run",
    reviewTarget: review ? reviewTargets.get(task.taskId) ?? { kind: task.promptPreview ? "custom" : "uncommitted", title: task.title } : undefined,
    prompt: task.promptPreview, model: args.model ?? (task.modelExplicit ? task.model : "inherit"),
    provider: args.provider ?? task.providerId, reasoningEffort: args.reasoningEffort ?? (task.effortExplicit ? task.reasoningEffort : "inherit"),
    worktree: task.worktree, images: task.images, addDirs: task.addDirs, profile: task.profile, ephemeral: task.ephemeral,
    timeoutSec: task.timeoutSec, useOutputSchema: task.useOutputSchema });
  return { ...panelState(), newTaskId };
});
panelTool("panel_set_review_status", { ...taskKey, reviewStatus, reviewNote: optionalText }, args => {
  store.setReviewStatus(args.taskId, args.reviewStatus, args.reviewNote);
  return panelState();
});
panelTool("panel_manage_task", { ...taskKey, action: z.enum(["pin", "unpin", "archive", "unarchive", "delete"]) }, args => {
  store.manageTask(args.taskId, args.action);
  return panelState();
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("gpt-codex-subagent server fatal error:", err);
  process.exit(1);
});
