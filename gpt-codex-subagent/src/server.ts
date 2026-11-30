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
import { detectCodexBinary, executeCodexTask, type RunCodexOptions, type RunningTaskControl } from "./codexRunner.js";
import { fetchModelsFromEndpoint, normalizeBaseUrl } from "./modelFetcher.js";
import { scrubSecrets } from "./secrets.js";
import type { CustomEndpointStored, SubagentTask } from "./types.js";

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
<html lang="zh-CN"><head><meta charset="utf-8"><title>GPT 子代理面板</title></head>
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
  return { isError: true, content: [{ type: "text", text: message }], structuredContent: { error: message } };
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

function runningResult(task: SubagentTask): CallToolResult {
  const elapsedSec = Math.max(0, Math.round((Date.now() - Date.parse(task.startedAt)) / 100) / 10);
  const recentActivity = runningTasks.get(task.taskId)?.control?.getRecentActivity() ?? [];
  const nextStep = `请调用 codex_wait({ task_id: "${task.taskId}" }) 继续等待；如发现偏题或过度防御钻牛角尖，可立即调用 codex_cancel({ task_id: "${task.taskId}" }) 叫停并用 codex_resume 纠偏。`;
  const activityText = recentActivity.length > 0
    ? `\n最近动态:\n${recentActivity.map((line) => `- ${line}`).join("\n")}`
    : "";
  return {
    isError: false,
    content: [{ type: "text", text: `GPT 子代理任务仍在运行（${elapsedSec}s）。${nextStep}${activityText}` }],
    structuredContent: {
      ok: true, status: "running", taskId: task.taskId,
      codexSessionId: task.codexSessionId ?? null, elapsedSec, recentActivity, nextStep,
    },
  };
}

function finishedResult(task: SubagentTask): CallToolResult {
  const secrets = store.knownSecrets();
  task = store.sanitizeTask(task, secrets);
  const output = scrubSecrets(store.readTaskOutput(task.taskId) ?? task.summary ?? "", secrets);
  const error = task.error ? scrubSecrets(task.error, secrets) : null;
  const ok = task.status === "completed";
  const trackingLost = task.status === "lost";
  const header = [
    trackingLost ? "[GPT 子代理任务 已失去跟踪（后台是否停止仍未知）]"
      : `[GPT 子代理${task.isResume ? "续接" : ""}任务 ${ok ? "已完成" : "失败"}]`,
    `任务ID: ${task.taskId}`,
    `Codex会话ID: ${task.codexSessionId || "(未返回)"}`,
    `模型: ${task.model} | 提供商: ${task.provider} | 推理强度: ${task.reasoningEffort} | 耗时: ${task.durationSec ?? 0}s`,
    `工作目录: ${task.workdir}`,
  ].join("\n");
  const body = ok ? output || "(Codex 已完成执行，未输出额外文本)"
    : `错误: ${error || "未知错误"}${output ? `\n\n${output}` : ""}`;
  return {
    isError: !ok,
    content: [{ type: "text", text: `${header}\n\n${body}` }],
    structuredContent: { ...task, ok, ...(trackingLost ? { trackingLost } : {}), codexSessionId: task.codexSessionId ?? null, output, error },
  };
}

async function waitForTask(taskId: string, waitSec: number): Promise<CallToolResult> {
  const deadline = performance.now() + waitSec * 1000;
  const entry = runningTasks.get(taskId);
  if (entry && waitSec > 0) {
    const timer = new AbortController();
    try {
      const finished = await Promise.race([
        entry.pending, delay(waitSec * 1000, undefined, { signal: timer.signal }),
      ]);
      if (finished) return finishedResult(finished);
    } finally {
      timer.abort();
    }
  }
  for (;;) {
    const task = store.findTaskById(taskId);
    if (!task) throw new Error(`找不到任务：${taskId}`);
    if (task.status !== "running") return finishedResult(task);
    const timeLeft = deadline - performance.now();
    if (waitSec === 0 || timeLeft <= 0) return runningResult(task);
    await delay(Math.min(timeLeft, 500));
  }
}

function startTask(options: RunCodexOptions, waitSec: number): Promise<CallToolResult> {
  let startedTaskId: string | undefined;
  let startedControl: RunningTaskControl | undefined;
  const pending = executeCodexTask(store, launchSpec, {
    ...options,
    onTaskStarted: (task: SubagentTask, control?: RunningTaskControl) => {
      startedTaskId = task.taskId;
      startedControl = control;
    },
  }).then(({ task }) => task);
  const taskId = startedTaskId;
  if (!taskId) return pending.then(finishedResult);
  runningTasks.set(taskId, { pending, control: startedControl });
  const forget = () => { runningTasks.delete(taskId); };
  void pending.then(forget, forget);
  return waitForTask(taskId, waitSec);
}

const server = new McpServer({
  name: "gpt-codex-subagent",
  version: "1.3.5",
});

// 1. Register MCP App UI HTML resource
registerAppResource(
  server,
  "GPT 子代理模型面板",
  APP_URI,
  {
    description: "GPT/Codex 子代理模型配置、自定义接口密钥与任务监控交互面板",
    mimeType: RESOURCE_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: loadPanelHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  }),
);

// 2. Entrypoint tool for side pane ("+" menu) and sidebar (global)
registerAppTool(
  server,
  "open_gpt_panel",
  {
    title: "GPT 子代理模型面板",
    description:
      "打开 GPT 子代理（本地 Codex CLI）的可视化配置与任务监控面板，可配置 ChatGPT/OpenAI 兼容接口 URL 与 API Key、拉取远程模型列表、切换推理强度，并查看历史子代理会话。",
    inputSchema: {},
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "GPT 子代理" },
          { type: "global", title: "GPT 子代理" },
        ],
      },
    },
  },
  guardTool(async () => {
    const state = store.buildPanelState(
      launchSpec.available,
      launchSpec.displayHint,
    );
    return {
      content: [
        {
          type: "text",
          text: [
            `GPT 子代理面板已就绪：`,
            `- 当前生效模型: ${state.effective.model} (${state.effective.isOverridden ? "面板覆盖" : "Codex 默认"})`,
            `- 接口提供商: ${state.effective.providerDisplayName} (${state.effective.wireApi})`,
            `- 推理强度: ${state.effective.reasoningEffort}`,
            `- 已配置自定义接口数: ${state.customEndpoints.length}`,
            `- 历史子代理任务数: ${state.tasks.length}`,
          ].join("\n"),
        },
      ],
      structuredContent: state as unknown as Record<string, unknown>,
    };
  }),
);

// 3. Model-facing coding subagent tools
server.registerTool(
  "codex_run",
  {
    title: "调用 GPT 子代理编写/编辑代码",
    description:
      "调用本地 Codex CLI 启动一个新的 GPT 编程子代理会话来执行代码编写、修改或重构任务。会自动应用面板中配置的模型、自定义接口 URL/API Key、API 提供商与推理强度（也可按次覆盖）。返回会话 ID 供后续 codex_resume 续接。",
    inputSchema: {
      prompt: z
        .string()
        .min(1)
        .describe(
          "发给 GPT/Codex 子代理的清晰编程指令，包含目标文件、实现要求与约束边界。",
        ),
      workdir: z
        .string()
        .trim()
        .min(1)
        .describe("项目根目录的绝对路径（Codex 将在此目录下读写代码）。"),
      model: z
        .string()
        .optional()
        .describe('可选：指定模型名，或传 "inherit" 沿用 CLI 默认模型。省略时使用面板设置或 CLI 默认。'),
      provider: z
        .string()
        .optional()
        .describe('可选：指定 API 提供商 ID，或传 "inherit" 沿用 CLI 默认提供商。省略时使用面板设置或 CLI 默认。'),
      reasoning_effort: z
        .enum(["inherit", "low", "medium", "high", "xhigh", "ultra", "max"])
        .optional()
        .describe('可选：指定推理强度，或传 "inherit" 沿用 CLI 默认推理强度。省略时使用面板设置或 CLI 默认。'),
      sandbox: z
        .enum(["read-only", "workspace-write"])
        .optional()
        .default("workspace-write")
        .describe("Codex 沙箱策略，默认 workspace-write。"),
      skip_git_repo_check: z
        .boolean()
        .optional()
        .default(true)
        .describe("是否允许在非 Git 目录下运行，默认 true。"),
      timeout_sec: z
        .number()
        .int()
        .min(30)
        .max(3600)
        .optional()
        .default(600)
        .describe("超时时间（秒），默认 600 秒。"),
      wait_sec: waitSecSchema,
    },
  },
  guardTool((args) => startTask({
    prompt: args.prompt,
    workdir: args.workdir,
    model: args.model,
    provider: args.provider,
    reasoningEffort: args.reasoning_effort,
    sandbox: args.sandbox,
    skipGitRepoCheck: args.skip_git_repo_check,
    timeoutSec: args.timeout_sec,
  }, args.wait_sec)),
);

server.registerTool(
  "codex_resume",
  {
    title: "续接 GPT 子代理会话",
    description:
      "在已有的 GPT/Codex 子代理会话上继续下达后续修改指令（支持传入面板显示的 taskId 或 Codex 原始 UUID）。",
    inputSchema: {
      session_id: z
        .string()
        .trim()
        .min(1)
        .describe(
          "要续接的会话 ID（可填任务ID 如 20261129_135501_a1b2c3 或 Codex UUID）。",
        ),
      prompt: z
        .string()
        .min(1)
        .describe("发给该子代理会话的后续编程修改指令。"),
      allow_takeover: z.boolean().optional().default(false)
        .describe("当同会话存在未接管的 lost 失联任务时，默认拒绝续接；确认原后台进程已停止后传 true 显式接管。"),
      workdir: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("可选：工作目录路径；留空则沿用原任务的工作目录。"),
      model: z.string().optional().describe('可选：指定模型名，或传 "inherit" 沿用 CLI 默认模型。省略时沿用原任务已确认的设置。'),
      provider: z.string().optional().describe('可选：指定 API 提供商 ID，或传 "inherit" 沿用 CLI 默认提供商。省略时沿用原任务已确认的设置。'),
      reasoning_effort: z
        .enum(["inherit", "low", "medium", "high", "xhigh", "ultra", "max"])
        .optional()
        .describe('可选：指定推理强度，或传 "inherit" 沿用 CLI 默认推理强度。省略时沿用原任务已确认的设置。'),
      timeout_sec: z
        .number()
        .int()
        .min(30)
        .max(3600)
        .optional()
        .default(600)
        .describe("超时时间（秒），默认 600 秒。"),
      wait_sec: waitSecSchema,
    },
  },
  guardTool((args) => startTask({
    prompt: args.prompt,
    workdir: args.workdir,
    model: args.model,
    provider: args.provider,
    reasoningEffort: args.reasoning_effort,
    timeoutSec: args.timeout_sec,
    resumeSessionId: args.session_id,
    allowTakeover: args.allow_takeover,
  }, args.wait_sec)),
);

server.registerTool(
  "codex_wait",
  {
    title: "等待 GPT 子代理任务",
    description: "等待已启动的任务并读取完整结果。收到 status: running 时会附带最近动态，可继续等待或用 codex_cancel 叫停纠偏。",
    inputSchema: {
      task_id: z.string().trim().min(1).describe("codex_run 或 codex_resume 返回的任务 ID。"),
      wait_sec: waitSecSchema,
    },
  },
  guardTool((args) => waitForTask(args.task_id, args.wait_sec)),
);

server.registerTool(
  "codex_cancel",
  {
    title: "中途叫停运行中的 GPT 子代理任务",
    description: "立即终止正在运行的 Codex 子代理进程树并保留已生成的 codexSessionId，便于随后用 codex_resume 发出纠偏指令将其拉回正轨。",
    inputSchema: {
      task_id: z.string().trim().min(1).describe("要叫停的运行中任务 ID。"),
      reason: z.string().trim().optional().describe("可选：叫停原因（例如：发现过度防御或偏题，需纠偏）。"),
    },
  },
  guardTool(async (args) => {
    const existing = store.findTaskById(args.task_id);
    if (!existing) throw new Error(`找不到任务：${args.task_id}`);
    const entry = runningTasks.get(args.task_id);
    if (existing.status !== "running" || !entry?.control) {
      const cancelState = existing.status === "lost" ? "lost"
        : existing.status === "running" ? "other_instance"
          : "already_finished";
      const finished = cancelState === "already_finished";
      return {
        isError: !finished,
        content: [{ type: "text", text: cancelState === "lost"
          ? "已失去该任务的进程控制权，后台子进程是否已停止仍未知"
          : cancelState === "other_instance"
            ? "该任务正在由另一个活跃窗口运行，请在启动该任务的窗口中取消"
            : `任务 ${args.task_id} 已结束，无需叫停。` }],
        structuredContent: {
          ok: finished,
          cancelled: false,
          cancelState,
          status: existing.status,
          taskId: existing.taskId,
          codexSessionId: existing.codexSessionId ?? null,
        },
      };
    }
    if (!entry.control.cancel(args.reason)) {
      throw new Error(`无法发出任务 ${args.task_id} 的叫停信号，请用 codex_wait 查询结果。`);
    }
    const timer = new AbortController();
    let settledTask: SubagentTask | undefined;
    try {
      settledTask = await Promise.race([
        entry.pending,
        delay(5000, undefined, { signal: timer.signal }),
      ]);
    } finally {
      timer.abort();
    }
    const latest = settledTask ?? store.findTaskById(args.task_id) ?? existing;
    const msg = settledTask
      ? `已确认终止任务 ${args.task_id}`
      : "已发送终止信号，进程仍在退出中，请稍后检查状态";
    return {
      isError: false,
      content: [{ type: "text", text: msg }],
      structuredContent: {
        ok: true,
        cancelled: Boolean(settledTask),
        cancelState: settledTask ? "cancelled" : "cancelling",
        taskId: args.task_id,
        codexSessionId: latest.codexSessionId ?? null,
        status: latest.status,
      },
    };
  }),
);

server.registerTool(
  "codex_status",
  {
    title: "查看 GPT 子代理配置与任务状态",
    description:
      "查看当前生效的 GPT 子代理模型、API 提供商、推理强度以及最近的子代理任务列表。",
    inputSchema: {
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .default(10)
        .describe("返回的最近任务条数，默认 10。"),
    },
  },
  guardTool(async (args) => {
    const state = store.buildPanelState(
      launchSpec.available,
      launchSpec.displayHint,
    );
    const recent = state.tasks.slice(0, args.limit ?? 10);
    const lines = [
      `当前生效模型: ${state.effective.model} (${state.effective.isOverridden ? "面板覆盖" : "Codex 默认"})`,
      `API 提供商: ${state.effective.providerDisplayName} (${state.effective.provider}, wire_api = ${state.effective.wireApi})`,
      ...(state.effective.baseUrl ? [`Base URL: ${state.effective.baseUrl}`] : []),
      `推理强度: ${state.effective.reasoningEffort}`,
      `Codex CLI: ${state.codexAvailable ? `可用 (${state.codexBinaryHint})` : `不可用 (${state.codexBinaryHint})`}`,
      `最近任务 (${recent.length}/${state.tasks.length}):`,
      ...recent.map(
        (t) =>
          `- [${t.status}]${t.status === "lost" ? "（失去跟踪，后台是否停止未知）" : ""} ${t.model}${t.isResume ? " (resume)" : ""} | ${t.taskId} | ${t.durationSec ?? 0}s`,
      ),
    ];
    return {
      content: [{ type: "text", text: lines.join("\n") }],
      structuredContent: {
        effective: state.effective,
        codexAvailable: state.codexAvailable,
        recentTasks: recent,
      },
    };
  }),
);

// 4. App-only tools (hidden from model, callable only by the MCP App UI)
registerAppTool(
  server,
  "panel_get_state",
  {
    title: "获取面板最新状态",
    description: "App-only: 读取共享配置、Codex 配置、模型目录与子代理任务列表。",
    inputSchema: {},
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  guardTool(async () => {
    const state = store.buildPanelState(
      launchSpec.available,
      launchSpec.displayHint,
    );
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: state as unknown as Record<string, unknown>,
    };
  }),
);

registerAppTool(
  server,
  "panel_update_config",
  {
    title: "更新共享默认配置",
    description: "App-only: 即时更新面板覆盖的模型、提供商或推理强度。",
    inputSchema: {
      model: z.string().nullable().optional(),
      provider: z.string().nullable().optional(),
      reasoningEffort: z.string().nullable().optional(),
      addCustomModel: z.string().optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  guardTool(async (args) => {
    store.updateOverride({
      model: args.model,
      provider: args.provider,
      reasoningEffort: args.reasoningEffort,
      addCustomModel: args.addCustomModel,
    });
    const state = store.buildPanelState(
      launchSpec.available,
      launchSpec.displayHint,
    );
    return {
      content: [{ type: "text", text: "updated" }],
      structuredContent: state as unknown as Record<string, unknown>,
    };
  }),
);

registerAppTool(
  server,
  "panel_reset_config",
  {
    title: "恢复继承 Codex 默认",
    description:
      "App-only: 清除面板覆盖，恢复继承 ~/.codex/config.toml 默认配置。",
    inputSchema: {},
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  guardTool(async () => {
    store.resetOverride();
    const state = store.buildPanelState(
      launchSpec.available,
      launchSpec.displayHint,
    );
    return {
      content: [{ type: "text", text: "reset" }],
      structuredContent: state as unknown as Record<string, unknown>,
    };
  }),
);

registerAppTool(
  server,
  "panel_save_endpoint",
  {
    title: "保存自定义 ChatGPT 接口配置",
    description:
      "App-only: 保存自定义 Responses API 的 Base URL 与 API Key，可选激活为当前提供商并立即拉取模型列表。",
    inputSchema: {
      id: z.string().optional(),
      name: z.string().optional(),
      baseUrl: z.string().min(1),
      apiKey: z.string().optional(),
      apiKeyEnv: z.string().optional(),
      wireApi: z.literal("responses").optional(),
      setActive: z.boolean().optional().default(true),
      fetchModels: z.boolean().optional().default(true),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  guardTool(async (args) => {
    const saved = store.saveCustomEndpoint({
      id: args.id,
      name: args.name,
      baseUrl: args.baseUrl,
      apiKey: args.apiKey,
      apiKeyEnv: args.apiKeyEnv,
      setActive: args.setActive,
    });

    let fetchResult: Awaited<ReturnType<typeof fetchModelsFromEndpoint>> | null = null;

    if (args.fetchModels) {
      try {
        fetchResult = await fetchModelsFromEndpoint(saved.baseUrl, store.resolveCustomEndpointKey(saved));
      } catch (error) {
        const message = scrubSecrets(error instanceof Error ? error.message : String(error), store.knownSecrets());
        fetchResult = { ok: false, models: [], endpointTried: "", error: message };
      }
      if (fetchResult.ok && fetchResult.resolvedBaseUrl) {
        store.updateEndpointFetchedModels(saved, fetchResult.models, fetchResult.resolvedBaseUrl);
      }
    }

    const state = store.buildPanelState(
      launchSpec.available,
      launchSpec.displayHint,
    );

    return {
      content: [{ type: "text", text: "saved" }],
      structuredContent: {
        ...state,
        savedEndpointId: saved.id,
        fetchResult,
      } as unknown as Record<string, unknown>,
    };
  }),
);

registerAppTool(
  server,
  "panel_fetch_models",
  {
    title: "从接口拉取可用模型列表",
    description:
      "App-only: 根据输入的 URL + API Key 或已保存接口 ID 请求 /models，返回可用模型列表并更新缓存。",
    inputSchema: {
      endpointId: z.string().optional(),
      baseUrl: z.string().optional(),
      apiKey: z.string().optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  guardTool(async (args) => {
    const inputUrl = args.baseUrl?.trim();
    let targetUrl = inputUrl ? normalizeBaseUrl(inputUrl) : "";
    if (inputUrl && !targetUrl) throw new Error("请输入有效的 Base URL");
    let targetKey = args.apiKey?.trim() || "";
    let savedEndpoint: CustomEndpointStored | undefined;
    const endpointId = args.endpointId?.trim();

    if (endpointId) {
      const custom = store.findCustomEndpoint(endpointId);
      const provider = custom ? undefined : store.resolveCodexProviderAuth(endpointId);
      if (!custom && !provider?.providerFound) {
        throw new Error(provider?.error ?? `未知接口 ID：${endpointId}`);
      }

      const configuredUrl = custom?.baseUrl || provider?.baseUrl;
      const normalizedUrl = configuredUrl ? normalizeBaseUrl(configuredUrl) : "";
      if (!targetUrl) targetUrl = normalizedUrl;
      if (targetUrl && targetUrl === normalizedUrl) {
        if (!targetKey) {
          if (custom) {
            targetKey = store.resolveCustomEndpointKey(custom);
            savedEndpoint = custom;
          } else {
            if (provider?.error) throw new Error(provider.error);
            targetKey = provider?.apiKey ?? "";
          }
        } else if (custom && !custom.apiKeyEnv && targetKey === custom.apiKey.trim()) {
          savedEndpoint = custom;
        }
      }
    }

    if (!targetUrl) throw new Error("请输入 Base URL，或选择含 Base URL 的已配置接口");
    const fetchResult = await fetchModelsFromEndpoint(targetUrl, targetKey);
    if (!fetchResult.ok) {
      const result = toolError(fetchResult.error ?? "拉取模型失败", [targetKey]);
      return { ...result, structuredContent: { ...result.structuredContent, fetchResult } };
    }
    if (savedEndpoint && fetchResult.resolvedBaseUrl) {
      store.updateEndpointFetchedModels(savedEndpoint, fetchResult.models, fetchResult.resolvedBaseUrl);
    }

    const state = store.buildPanelState(launchSpec.available, launchSpec.displayHint);
    return {
      content: [{ type: "text", text: "fetched" }],
      structuredContent: { ...state, fetchResult },
    };
  }),
);

registerAppTool(
  server,
  "panel_delete_endpoint",
  {
    title: "删除自定义接口配置",
    description: "App-only: 删除已保存的自定义 ChatGPT/OpenAI 接口配置。",
    inputSchema: {
      id: z.string().min(1),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  guardTool(async (args) => {
    store.deleteCustomEndpoint(args.id);
    const state = store.buildPanelState(
      launchSpec.available,
      launchSpec.displayHint,
    );
    return {
      content: [{ type: "text", text: "deleted" }],
      structuredContent: state as unknown as Record<string, unknown>,
    };
  }),
);

registerAppTool(
  server,
  "panel_clear_tasks",
  {
    title: "清理历史任务记录",
    description: "App-only: 默认仅清理 completed/failed 记录（保留 running 与 lost）；传入 scope='lost' 时单独清理失联记录。",
    inputSchema: {
      scope: z.enum(["finished", "lost"]).optional().default("finished"),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  guardTool(async (args) => {
    store.clearFinishedTasks(args.scope);
    const state = store.buildPanelState(
      launchSpec.available,
      launchSpec.displayHint,
    );
    return {
      content: [{ type: "text", text: "cleared" }],
      structuredContent: state as unknown as Record<string, unknown>,
    };
  }),
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("gpt-codex-subagent server fatal error:", err);
  process.exit(1);
});
