import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import type {
  CustomEndpointView,
  ModelCatalogItem,
  PanelState,
  SubagentTask,
} from "../types.js";

interface FetchResultPayload {
  ok: boolean;
  models: string[];
  endpointTried: string;
  statusCode?: number;
  error?: string;
}

const EFFORT_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "inherit", label: "继承" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
  { value: "ultra", label: "ultra" },
  { value: "max", label: "max" },
];

const app = new App({ name: "GPT 子代理模型面板", version: "1.3.2" }, {});

let state: PanelState | null = null;
let filterText = "";
let bannerText = "已同步";
let bannerKind: "neutral" | "success" | "warn" | "error" = "neutral";
let busy = false;
let fetchingModels = false;
let pollInFlight = false;
let mutationSeq = 0;
let expandedTaskIds = new Set<string>();
let copyFeedback: { taskId: string; ok: boolean } | null = null;
let copiedTimer: number | null = null;

// Submenu state for ChatGPT / OpenAI-compatible URL & API Key configuration
let submenuOpen = false;
let editingEndpointId: string | null = null; // null => creating new endpoint
let formName = "";
let formBaseUrl = "";
let formApiKey = "";
let formApiKeyEnv = "";
let showApiKey = false;
let fetchNotice: { kind: "success" | "error" | "info"; text: string } | null =
  null;
let adHocFetchedModels: string[] = [];

function setBanner(
  text: string,
  kind: "neutral" | "success" | "warn" | "error" = "neutral",
) {
  bannerText = text;
  bannerKind = kind;
  const pill = document.getElementById("status-pill");
  if (pill) {
    pill.textContent = text;
    pill.className = `status-pill ${kind === "neutral" ? "" : kind}`;
  }
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below for sandboxed iframes
  }
  const ta = document.createElement("textarea");
  const active = document.activeElement;
  try {
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    ta.style.top = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
    if (active instanceof HTMLElement) active.focus({ preventScroll: true });
  }
}

function extractPanelState(result: unknown): PanelState | null {
  if (!result || typeof result !== "object") return null;
  const sc = (result as { structuredContent?: unknown }).structuredContent;
  if (sc && typeof sc === "object" && "effective" in sc && "tasks" in sc) {
    return sc as PanelState;
  }
  return null;
}

async function callPanelTool(request: Parameters<typeof app.callServerTool>[0]) {
  const result = await app.callServerTool(request);
  const payload = result.structuredContent;
  if (result.isError) {
    const text = result.content.find((item) => item.type === "text");
    throw new Error(
      (typeof payload?.error === "string" && payload.error) ||
        (text?.type === "text" && text.text) ||
        "面板工具执行失败",
    );
  }
  const next = extractPanelState(result);
  if (!next) throw new Error("面板工具未返回状态");
  return { next, payload };
}

function beginMutation(fetch = false): boolean {
  if (busy || fetchingModels) return false;
  mutationSeq += 1;
  busy = true;
  fetchingModels = fetch;
  return true;
}

function finishMutation(): void {
  busy = false;
  fetchingModels = false;
  render();
}

function loadEndpointIntoForm(ep: CustomEndpointView | null): void {
  if (!ep) {
    editingEndpointId = null;
    formName = "";
    formBaseUrl = "";
    formApiKey = "";
    formApiKeyEnv = "";
    showApiKey = false;
    return;
  }
  editingEndpointId = ep.id;
  formName = ep.name;
  formBaseUrl = ep.baseUrl;
  formApiKey = ""; // Never prefill secret; leaving empty preserves saved key
  formApiKeyEnv = ep.apiKeyEnv ?? "";
  showApiKey = false;
}

function openSubmenuSmart(): void {
  submenuOpen = true;
  fetchNotice = null;
  if (state) {
    const activeEp = state.customEndpoints.find(
      (ep) => ep.id === state!.effective.provider,
    );
    if (activeEp) {
      loadEndpointIntoForm(activeEp);
    } else if (state.customEndpoints.length > 0 && editingEndpointId) {
      const existing = state.customEndpoints.find(
        (ep) => ep.id === editingEndpointId,
      );
      if (existing) loadEndpointIntoForm(existing);
    } else if (state.customEndpoints.length > 0 && !formBaseUrl) {
      loadEndpointIntoForm(state.customEndpoints[0]);
    }
  }
  render();
}

function isUserTypingInForm(): boolean {
  const active = document.activeElement;
  if (!active) return false;
  const tag = active.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
}

function renderTasksSectionOnly(): void {
  if (!state) return;
  const container = document.getElementById("task-list-container");
  const countEl = document.getElementById("task-count-chip");
  if (countEl) {
    countEl.textContent = String(state.tasks.length);
  }
  const clearButton = document.getElementById("btn-clear-tasks");
  if (clearButton) clearButton.hidden = !state.tasks.some((task) => task.status === "completed" || task.status === "failed");
  const clearLostButton = document.getElementById("btn-clear-lost-tasks");
  if (clearLostButton) clearLostButton.hidden = !state.tasks.some((task) => task.status === "lost");
  if (!container) return;
  const scrollTop = container.scrollTop;
  const active = document.activeElement;
  const activeId = container.contains(active) ? active?.id : undefined;
  container.innerHTML =
    state.tasks.length === 0
      ? '<div class="task-empty">暂无子代理任务记录。在对话中让 Gemini 派发代码编写任务后，这里会实时同步运行状态与会话 ID。</div>'
      : state.tasks.map(renderTaskCard).join("");
  bindTaskEvents();
  if (activeId) document.getElementById(activeId)?.focus({ preventScroll: true });
  container.scrollTop = scrollTop;
}

async function fetchState(silent = false): Promise<void> {
  if (pollInFlight || busy) return;
  const pollSeq = mutationSeq;
  pollInFlight = true;
  if (!silent) {
    const refreshBtn = document.getElementById(
      "btn-refresh",
    ) as HTMLButtonElement | null;
    if (refreshBtn) refreshBtn.disabled = true;
  }
  try {
    const { next } = await callPanelTool({
      name: "panel_get_state",
      arguments: {},
    });
    if (pollSeq !== mutationSeq) return;
    state = next;
    if (silent && (submenuOpen || isUserTypingInForm())) {
      renderTasksSectionOnly();
    } else {
      render();
    }
    if (!silent) setBanner("已同步最新状态", "success");
  } catch (err) {
    if (!silent && pollSeq === mutationSeq) {
      setBanner(
        `同步失败: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  } finally {
    pollInFlight = false;
    const refreshBtn = document.getElementById(
      "btn-refresh",
    ) as HTMLButtonElement | null;
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

async function updateConfig(patch: {
  model?: string | null;
  provider?: string | null;
  reasoningEffort?: string | null;
  addCustomModel?: string;
}): Promise<void> {
  if (!beginMutation()) return;
  setBanner("正在写入共享配置...", "neutral");
  try {
    const { next } = await callPanelTool({
      name: "panel_update_config",
      arguments: patch,
    });
    state = next;
    if (patch.provider !== undefined) adHocFetchedModels = [];
    setBanner("默认配置已更新", "success");
  } catch (err) {
    setBanner(
      `保存失败: ${err instanceof Error ? err.message : String(err)}`,
      "error",
    );
  } finally {
    finishMutation();
  }
}

async function resetConfig(): Promise<void> {
  if (!beginMutation()) return;
  setBanner("正在恢复 Codex 默认...", "neutral");
  try {
    const { next } = await callPanelTool({
      name: "panel_reset_config",
      arguments: {},
    });
    state = next;
    filterText = "";
    adHocFetchedModels = [];
    setBanner("已恢复继承 Codex 默认", "success");
  } catch (err) {
    setBanner(
      `重置失败: ${err instanceof Error ? err.message : String(err)}`,
      "error",
    );
  } finally {
    finishMutation();
  }
}

async function saveEndpointAndOptionallyFetch(
  doFetch: boolean,
): Promise<void> {
  if (busy || fetchingModels) return;
  const trimmedUrl = formBaseUrl.trim();
  if (!trimmedUrl) {
    fetchNotice = {
      kind: "error",
      text: "请先填写 API Base URL（例如 https://api.openai.com/v1）",
    };
    render();
    return;
  }

  if (!beginMutation(doFetch)) return;
  fetchNotice = {
    kind: "info",
    text: doFetch
      ? "正在保存配置并从远程接口拉取模型列表..."
      : "正在保存接口配置...",
  };
  setBanner(doFetch ? "正在拉取模型..." : "正在保存接口...", "neutral");
  render();

  try {
    const { next, payload } = await callPanelTool({
      name: "panel_save_endpoint",
      arguments: {
        id: editingEndpointId || undefined,
        name: formName.trim() || undefined,
        baseUrl: trimmedUrl,
        apiKey: formApiKey.trim() || undefined,
        apiKeyEnv: formApiKeyEnv.trim(),
        wireApi: "responses",
        setActive: true,
        fetchModels: doFetch,
      },
    });

    state = next;
    const savedEp = next.customEndpoints.find((ep) => ep.id === payload?.savedEndpointId);
    if (savedEp) loadEndpointIntoForm(savedEp);
    adHocFetchedModels = [];

    const fr = payload?.fetchResult as FetchResultPayload | null | undefined;
    if (!doFetch) {
      fetchNotice = {
        kind: "success",
        text: "接口配置已保存并设为当前提供商。",
      };
      setBanner("接口配置已保存", "success");
    } else if (fr?.ok) {
      fetchNotice = {
        kind: "success",
        text: `已保存并激活接口，成功从 ${fr.endpointTried} 拉取 ${fr.models.length} 个模型！请在下方列表点击选择要用的模型。`,
      };
      setBanner(`已拉取 ${fr.models.length} 个模型`, "success");
    } else {
      fetchNotice = {
        kind: "error",
        text: `接口配置已保存，但拉取模型失败：${fr?.error || "未知错误"}`,
      };
      setBanner("配置已保存（拉取失败）", "warn");
    }
  } catch (err) {
    fetchNotice = {
      kind: "error",
      text: `保存失败: ${err instanceof Error ? err.message : String(err)}`,
    };
    setBanner("保存接口失败", "error");
  } finally {
    finishMutation();
  }
}

async function fetchModelsOnly(opts: {
  endpointId?: string;
  baseUrl?: string;
  apiKey?: string;
}): Promise<void> {
  if (!beginMutation(true)) return;
  fetchNotice = { kind: "info", text: "正在请求 /models 拉取可用模型..." };
  setBanner("正在拉取模型...", "neutral");
  render();

  try {
    const { next, payload } = await callPanelTool({
      name: "panel_fetch_models",
      arguments: {
        endpointId: opts.endpointId || undefined,
        baseUrl: opts.baseUrl?.trim() || undefined,
        apiKey: opts.apiKey?.trim() || undefined,
      },
    });
    state = next;
    const fr = payload?.fetchResult as FetchResultPayload | null | undefined;
    if (fr?.ok) {
      if (!opts.endpointId || !state?.customEndpoints.some((e) => e.id === opts.endpointId)) {
        adHocFetchedModels = fr.models;
      } else {
        adHocFetchedModels = [];
      }
      fetchNotice = {
        kind: "success",
        text: `成功从 ${fr.endpointTried} 拉取 ${fr.models.length} 个模型，已在下方模型列表置顶显示！`,
      };
      setBanner(`已拉取 ${fr.models.length} 个模型`, "success");
    } else {
      fetchNotice = {
        kind: "error",
        text: fr?.error || "拉取模型失败，请检查 URL 与 API Key",
      };
      setBanner("拉取模型失败", "error");
    }
  } catch (err) {
    fetchNotice = {
      kind: "error",
      text: `拉取异常: ${err instanceof Error ? err.message : String(err)}`,
    };
    setBanner("拉取模型失败", "error");
  } finally {
    finishMutation();
  }
}

async function deleteEditingEndpoint(): Promise<void> {
  if (!editingEndpointId || !beginMutation()) return;
  try {
    const { next } = await callPanelTool({
      name: "panel_delete_endpoint",
      arguments: { id: editingEndpointId },
    });
    state = next;
    loadEndpointIntoForm(next.customEndpoints[0] ?? null);
    fetchNotice = { kind: "info", text: "已删除该自定义接口配置。" };
    setBanner("接口已删除", "success");
  } catch (err) {
    fetchNotice = {
      kind: "error",
      text: `删除失败: ${err instanceof Error ? err.message : String(err)}`,
    };
    setBanner("删除接口失败", "error");
  } finally {
    finishMutation();
  }
}

async function clearTasks(scope: "finished" | "lost" = "finished"): Promise<void> {
  if (!beginMutation()) return;
  try {
    const { next } = await callPanelTool({
      name: "panel_clear_tasks",
      arguments: { scope },
    });
    state = next;
    if (scope === "finished") expandedTaskIds.clear();
    setBanner(scope === "lost" ? "已清理失联任务记录" : "已清理已完成/失败记录（保留运行中与失联记录）", "success");
  } catch (err) {
    setBanner(
      `清理失败: ${err instanceof Error ? err.message : String(err)}`,
      "error",
    );
  } finally {
    finishMutation();
  }
}

function formatDuration(sec?: number): string {
  if (typeof sec !== "number" || Number.isNaN(sec)) return "0.0s";
  return `${sec.toFixed(1)}s`;
}

function renderTaskCard(task: SubagentTask): string {
  const statusLabel =
    task.status === "completed"
      ? "已完成"
      : task.status === "running"
        ? "运行中"
        : task.status === "lost" ? "已失联" : "失败";
  const isExpanded = expandedTaskIds.has(task.taskId);
  const feedback = copyFeedback?.taskId === task.taskId ? copyFeedback : null;
  const isCopied = feedback?.ok === true;
  const copyValue = task.codexSessionId || task.taskId;

  return `
    <div class="task-card ${task.status}" data-task-id="${escapeHtml(task.taskId)}">
      <div class="task-summary">
        <button
          type="button"
          id="task-toggle-${escapeHtml(task.taskId)}"
          class="task-toggle"
          data-toggle-task="${escapeHtml(task.taskId)}"
          aria-expanded="${isExpanded}"
        >
          <span class="task-title-group">
            <span class="task-badge ${task.status === "lost" ? "failed" : task.status}">
              ${task.status === "running" ? '<span class="pulse-dot"></span>' : ""}
              ${statusLabel}
            </span>
            <span class="task-model">${escapeHtml(task.model)}</span>
            ${task.isResume ? '<span class="task-resume-tag">resume</span>' : ""}
          </span>
          <span class="task-id">${escapeHtml(task.taskId)}</span>
        </button>
        <button
          type="button"
          id="task-copy-${escapeHtml(task.taskId)}"
          class="btn-copy ${isCopied ? "copied" : ""}"
          data-copy-id="${escapeHtml(copyValue)}"
          data-copy-task="${escapeHtml(task.taskId)}"
          title="复制会话 ID (${escapeHtml(copyValue)})"
        >
          ${isCopied ? "已复制" : "复制会话ID"}
        </button>
        <span class="task-duration">${formatDuration(task.durationSec)}</span>
      </div>
      ${feedback?.ok === false ? '<div class="task-copy-error" role="alert">复制失败，请手动复制详情中的 ID。</div>' : ""}
      ${
        isExpanded
          ? `
        <div class="task-details">
          <div class="task-detail-line"><span class="task-detail-key">工作目录:</span>${escapeHtml(task.workdir)}</div>
          <div class="task-detail-line"><span class="task-detail-key">提供商 / 强度:</span>${escapeHtml(task.provider)} · ${escapeHtml(task.reasoningEffort)}</div>
          ${
            task.codexSessionId
              ? `<div class="task-detail-line"><span class="task-detail-key">Codex UUID:</span>${escapeHtml(task.codexSessionId)}</div>`
              : `<div class="task-detail-line"><span class="task-detail-key">任务 ID:</span>${escapeHtml(task.taskId)}</div>`
          }
          <div class="task-detail-line"><span class="task-detail-key">指令摘要:</span>${escapeHtml(task.promptPreview)}</div>
          ${
            task.error
              ? `<pre class="task-detail-pre" style="color:var(--accent-red-text);">${escapeHtml(task.error)}</pre>`
              : task.summary
                ? `<pre class="task-detail-pre">${escapeHtml(task.summary)}</pre>`
                : ""
          }
        </div>
      `
          : ""
      }
    </div>
  `;
}

function getMergedModelsForDisplay(): ModelCatalogItem[] {
  if (!state) return [];
  if (adHocFetchedModels.length === 0) return state.models;
  const seen = new Set<string>();
  const out: ModelCatalogItem[] = [];
  for (const slug of adHocFetchedModels) {
    if (!seen.has(slug)) {
      seen.add(slug);
      out.push({
        slug,
        displayName: slug,
        description: "刚从远程接口拉取的可用模型",
        source: "fetched",
      });
    }
  }
  for (const m of state.models) {
    if (!seen.has(m.slug)) {
      seen.add(m.slug);
      out.push(m);
    }
  }
  return out;
}

function renderModelListOnly(): void {
  const listEl = document.getElementById("model-list");
  if (!listEl || !state) return;

  const allModels = getMergedModelsForDisplay();
  const q = filterText.trim().toLowerCase();
  const filtered = allModels.filter((m) => {
    if (!q) return true;
    return (
      m.slug.toLowerCase().includes(q) ||
      m.displayName.toLowerCase().includes(q) ||
      m.description.toLowerCase().includes(q)
    );
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="task-empty">未匹配到预设模型，可直接点击上方「设为默认」使用自定义模型名 <strong>${escapeHtml(filterText.trim())}</strong>。</div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((m) => {
      const selected = state!.effective.model === m.slug;
      const badgeHtml =
        m.source === "fetched"
          ? `<span class="model-rec fetched">接口拉取</span>`
          : `<span class="model-rec">推荐 ${escapeHtml(m.defaultReasoningLevel || "medium")}</span>`;
      return `
        <button type="button" class="model-item ${selected ? "selected" : ""}" data-select-model="${escapeHtml(m.slug)}">
          <div class="model-item-main">
            <span class="model-slug">${escapeHtml(m.slug)}</span>
            <span class="model-desc">${escapeHtml(m.description)}</span>
          </div>
          ${badgeHtml}
        </button>
      `;
    })
    .join("");
}

function renderEndpointSubmenu(): string {
  if (!submenuOpen || !state) return "";

  const editingEp = editingEndpointId
    ? state.customEndpoints.find((ep) => ep.id === editingEndpointId) ?? null
    : null;

  return `
    <div class="submenu-panel" id="endpoint-submenu">
      <div class="submenu-header">
        <h3 class="submenu-title">ChatGPT / OpenAI 接口与密钥配置</h3>
        <button type="button" id="btn-close-submenu" class="btn-ghost btn-xs">收起</button>
      </div>

      <div class="profile-chips">
        <button
          type="button"
          class="profile-chip ${editingEndpointId === null ? "active" : ""}"
          data-edit-endpoint="__new__"
        >+ 新建接口</button>
        ${state.customEndpoints
          .map(
            (ep) => `
          <button
            type="button"
            class="profile-chip ${editingEndpointId === ep.id ? "active" : ""}"
            data-edit-endpoint="${escapeHtml(ep.id)}"
          >
            ${state!.effective.provider === ep.id ? '<span class="dot-live"></span>' : ""}
            ${escapeHtml(ep.name)}
            ${ep.apiKeyEnv ? `<span class="badge-default">ENV: ${escapeHtml(ep.apiKeyEnv)}</span>` : ""}
          </button>
        `,
          )
          .join("")}
      </div>

      <div class="submenu-grid-2">
        <div class="field">
          <label class="field-label" for="ep-name-input">接口名称（可选）</label>
          <input
            id="ep-name-input"
            type="text"
            class="text-input"
            value="${escapeHtml(formName)}"
            placeholder="如 ChatGPT 中转"
            autocomplete="off"
          />
        </div>
        <div class="field">
          <label class="field-label" for="ep-wire-api">协议 (wire_api)</label>
          <input id="ep-wire-api" type="text" class="text-input" value="responses" readonly />
        </div>
      </div>

      <div class="field">
        <label class="field-label" for="ep-url-input">API Base URL</label>
        <input
          id="ep-url-input"
          type="text"
          class="text-input"
          style="font-family:var(--font-mono);"
          value="${escapeHtml(formBaseUrl)}"
          placeholder="https://api.openai.com/v1 或你的中转地址"
          autocomplete="off"
          spellcheck="false"
        />
      </div>

      <div class="field">
        <label class="field-label" for="ep-key-input">API Key</label>
        <div class="secret-input-row">
          <input
            id="ep-key-input"
            type="${showApiKey ? "text" : "password"}"
            class="text-input"
            value="${escapeHtml(formApiKey)}"
            placeholder="${editingEp?.apiKeyMasked ? `已保存: ${escapeHtml(editingEp.apiKeyMasked)}（留空保持不变）` : "sk-..."}"
            autocomplete="off"
            spellcheck="false"
          />
          <button type="button" id="btn-toggle-key" class="btn-ghost">
            ${showApiKey ? "隐藏" : "显示"}
          </button>
        </div>
        <span class="submenu-helper">
          密钥仅保存在本机插件数据目录并通过环境变量注入 Codex，不会写入聊天上下文或修改 ~/.codex/config.toml。
        </span>
      </div>

      <div class="field">
        <label class="field-label" for="ep-key-env-input">或填写环境变量名（如 MY_OPENAI_KEY，不落盘明文）</label>
        <input id="ep-key-env-input" type="text" class="text-input"
          value="${escapeHtml(formApiKeyEnv)}" autocomplete="off" spellcheck="false" />
      </div>

      <div class="submenu-actions">
        <button type="button" id="btn-save-and-fetch" class="btn-primary" ${busy || fetchingModels ? "disabled" : ""}>
          ${fetchingModels ? "拉取中..." : "保存并拉取模型"}
        </button>
        <button type="button" id="btn-fetch-only" class="btn-ghost" ${busy ? "disabled" : ""}>
          仅测试拉取
        </button>
        <button type="button" id="btn-save-only" class="btn-ghost" ${busy ? "disabled" : ""}>
          仅保存
        </button>
        <span class="spacer"></span>
        ${
          editingEndpointId
            ? `<button type="button" id="btn-delete-endpoint" class="btn-ghost danger" ${busy ? "disabled" : ""}>删除</button>`
            : ""
        }
      </div>

      ${
        fetchNotice
          ? `<div class="notice-box ${fetchNotice.kind}">${escapeHtml(fetchNotice.text)}</div>`
          : ""
      }
    </div>
  `;
}

function render(): void {
  const root = document.getElementById("app");
  if (!root) return;

  if (!state) {
    root.innerHTML = `
      <div class="app-shell">
        <div class="top-header">
          <div class="header-left">
            <h1 class="app-title">GPT 子代理模型面板</h1>
            <span id="status-pill" class="status-pill">正在连接服务...</span>
          </div>
        </div>
        <div class="card">
          <div class="label-muted">正在读取本地 Codex 配置与子代理任务状态...</div>
        </div>
      </div>
    `;
    return;
  }

  const activeEl = document.activeElement as HTMLInputElement | null;
  const activeId = activeEl?.id || null;
  const selStart = activeEl?.selectionStart ?? null;
  const selEnd = activeEl?.selectionEnd ?? null;
  const scrollPositions = ["model-list", "task-list-container"].map((id) => ({
    id,
    top: document.getElementById(id)?.scrollTop ?? 0,
  }));

  const { effective, override, codexDefault, providers, tasks } = state;
  const defaultProviderLabel = codexDefault.provider || "openai";
  const currentProviderValue = override.provider || "codex_default";
  const currentEffortValue = override.reasoningEffort || "inherit";
  const placeholderModel =
    state.models[0]?.slug || codexDefault.model || "gpt-5.5";

  root.innerHTML = `
    <div class="app-shell">
      <div class="top-header">
        <div class="header-left">
          <h1 class="app-title">GPT 子代理模型面板</h1>
          <span id="status-pill" role="status" class="status-pill ${bannerKind === "neutral" ? "" : bannerKind}">${escapeHtml(bannerText)}</span>
        </div>
        <div class="header-actions">
          <button type="button" id="btn-top-submenu" class="btn-ghost ${submenuOpen ? "active" : ""}">
            接口配置
          </button>
          <button type="button" id="btn-refresh" class="btn-ghost" ${pollInFlight ? "disabled" : ""}>刷新</button>
        </div>
      </div>

      ${
        !state.codexAvailable
          ? `<div class="alert-banner">未检测到本地 Codex CLI：${escapeHtml(state.codexBinaryHint)}</div>`
          : ""
      }

      <section class="card">
        <div class="summary-top">
          <span class="label-muted">当前生效模型</span>
          <div class="effective-model-wrap">
            <span class="effective-model-name">${escapeHtml(effective.model)}</span>
            <span class="${effective.isOverridden ? "badge-override" : "badge-default"}">
              ${effective.isOverridden ? "面板覆盖" : "Codex 默认"}
            </span>
          </div>
        </div>
        <div class="summary-grid">
          <div class="summary-metric">
            <span class="label-muted">Responses 接口</span>
            <span class="metric-value">
              ${escapeHtml(effective.providerDisplayName)}
              <span class="${state.codexAvailable ? "dot-live" : "dot-offline"}" title="wire_api = ${escapeHtml(effective.wireApi)}"></span>
            </span>
            ${
              effective.baseUrl
                ? `<span class="metric-sub" title="${escapeHtml(effective.baseUrl)}">${escapeHtml(effective.baseUrl)}</span>`
                : ""
            }
          </div>
          <div class="summary-metric">
            <span class="label-muted">推理强度</span>
            <span class="metric-value">${escapeHtml(effective.reasoningEffort)}</span>
          </div>
        </div>
        <p class="summary-note">
          切换结果会即时写入共享配置；GPT 仅负责代码编辑，测试与其余工作均由 Gemini 负责。
        </p>
      </section>

      <section class="card">
        <div class="card-header">
          <h2 class="card-title">选择默认 GPT 模型</h2>
          <button type="button" id="btn-reset" class="link-btn">恢复继承 Codex 默认</button>
        </div>

        <div class="field">
          <div class="field-label-row">
            <label class="field-label" for="provider-select">API 提供商 (URL / API Key)</label>
            <div class="field-actions">
              <button
                type="button"
                id="btn-quick-fetch"
                class="btn-ghost btn-xs"
                ${busy ? "disabled" : ""}
                title="从当前选中的 API 提供商拉取 /models 列表"
              >
                ${fetchingModels ? "拉取中..." : "拉取模型"}
              </button>
              <button
                type="button"
                id="btn-toggle-submenu"
                class="btn-ghost btn-xs ${submenuOpen ? "active" : ""}"
              >
                ${submenuOpen ? "收起配置 ▴" : "配置 URL / Key ▾"}
              </button>
            </div>
          </div>
          <select id="provider-select" class="select-input">
            <option value="codex_default" ${currentProviderValue === "codex_default" ? "selected" : ""}>
              codex_default (继承 ${escapeHtml(defaultProviderLabel)})
            </option>
            ${providers
              .map((p) => {
                const tag =
                  p.source === "panel"
                    ? "[面板配置]"
                    : p.source === "codex"
                      ? "[Codex]"
                      : "[官方]";
                return `
                  <option value="${escapeHtml(p.id)}" ${currentProviderValue === p.id ? "selected" : ""}>
                    ${tag} ${escapeHtml(p.name)}${p.baseUrl ? ` — ${escapeHtml(p.baseUrl)}` : ""} (${escapeHtml(p.wireApi)})
                  </option>
                `;
              })
              .join("")}
          </select>
        </div>

        ${renderEndpointSubmenu()}

        <div class="field">
          <span class="field-label">推理强度 (reasoning_effort)</span>
          <div class="effort-grid">
            ${EFFORT_OPTIONS.map(
              (opt) => `
              <button
                type="button"
                class="effort-btn ${currentEffortValue === opt.value ? "active" : ""}"
                data-effort="${opt.value}"
              >${opt.label}</button>
            `,
            ).join("")}
          </div>
        </div>

        <div class="field">
          <label class="field-label" for="custom-model-input">自定义或快速筛选模型</label>
          <div class="custom-model-row">
            <input
              id="custom-model-input"
              type="text"
              class="text-input"
              value="${escapeHtml(filterText)}"
              placeholder="输入或筛选模型名 (如 ${escapeHtml(placeholderModel)})"
              autocomplete="off"
              spellcheck="false"
            />
            <button type="button" id="btn-set-custom" class="btn-primary">设为默认</button>
          </div>
        </div>

        <div id="model-list" class="model-list"></div>
      </section>

      <section class="card">
        <div class="card-header">
          <h2 class="card-title">
            子代理任务
            <span id="task-count-chip" class="count-chip">${tasks.length}</span>
          </h2>
          <div class="task-header-right">
            <button type="button" id="btn-clear-tasks" class="link-btn" ${tasks.some((task) => task.status === "completed" || task.status === "failed") ? "" : "hidden"}>清空已结束</button>
            <button type="button" id="btn-clear-lost-tasks" class="link-btn" ${tasks.some((task) => task.status === "lost") ? "" : "hidden"}>清理失联</button>
            <span class="sync-hint">每 3 秒自动同步</span>
          </div>
        </div>

        <div id="task-list-container" class="task-list">
          ${
            tasks.length === 0
              ? '<div class="task-empty">暂无子代理任务记录。在对话中让 Gemini 派发代码编写任务后，这里会实时同步运行状态与会话 ID。</div>'
              : tasks.map(renderTaskCard).join("")
          }
        </div>
      </section>
    </div>
  `;

  renderModelListOnly();
  bindEvents();

  if (activeId) {
    const nextEl = document.getElementById(activeId) as HTMLInputElement | null;
    if (nextEl && typeof nextEl.focus === "function") {
      nextEl.focus({ preventScroll: true });
      if (
        selStart !== null &&
        selEnd !== null &&
        typeof nextEl.setSelectionRange === "function"
      ) {
        try {
          nextEl.setSelectionRange(selStart, selEnd);
        } catch {
          // ignore on non-text inputs
        }
      }
    }
  }
  for (const { id, top } of scrollPositions) {
    const container = document.getElementById(id);
    if (container) container.scrollTop = top;
  }
}

function bindEvents(): void {
  document.getElementById("btn-refresh")?.addEventListener("click", () => {
    void fetchState(false);
  });

  const toggleSubmenu = () => {
    if (submenuOpen) {
      submenuOpen = false;
      render();
    } else {
      openSubmenuSmart();
    }
  };
  document
    .getElementById("btn-top-submenu")
    ?.addEventListener("click", toggleSubmenu);
  document
    .getElementById("btn-toggle-submenu")
    ?.addEventListener("click", toggleSubmenu);
  document
    .getElementById("btn-close-submenu")
    ?.addEventListener("click", () => {
      submenuOpen = false;
      render();
    });

  document.getElementById("btn-quick-fetch")?.addEventListener("click", () => {
    if (!state) return;
    const providerId = state.effective.provider;
    const ep = state.customEndpoints.find((item) => item.id === providerId);
    if (ep) {
      void fetchModelsOnly({ endpointId: ep.id });
    } else {
      void fetchModelsOnly({
        endpointId: providerId,
        baseUrl: state.effective.baseUrl,
      });
    }
  });

  document.getElementById("btn-reset")?.addEventListener("click", () => {
    void resetConfig();
  });

  document.getElementById("btn-clear-tasks")?.addEventListener("click", () => {
    void clearTasks("finished");
  });

  document.getElementById("btn-clear-lost-tasks")?.addEventListener("click", () => {
    void clearTasks("lost");
  });

  const providerSelect = document.getElementById(
    "provider-select",
  ) as HTMLSelectElement | null;
  providerSelect?.addEventListener("change", () => {
    const val = providerSelect.value;
    void updateConfig({
      provider: val === "codex_default" ? null : val,
    });
  });

  // Submenu bindings
  document
    .querySelectorAll<HTMLButtonElement>("[data-edit-endpoint]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.editEndpoint;
        fetchNotice = null;
        if (!id || id === "__new__") {
          loadEndpointIntoForm(null);
        } else {
          const ep =
            state?.customEndpoints.find((item) => item.id === id) ?? null;
          loadEndpointIntoForm(ep);
        }
        render();
      });
    });

  const nameInput = document.getElementById(
    "ep-name-input",
  ) as HTMLInputElement | null;
  nameInput?.addEventListener("input", () => {
    formName = nameInput.value;
  });

  const urlInput = document.getElementById(
    "ep-url-input",
  ) as HTMLInputElement | null;
  urlInput?.addEventListener("input", () => {
    formBaseUrl = urlInput.value;
    const saved = state?.customEndpoints.find((endpoint) => endpoint.id === editingEndpointId);
    if (saved?.apiKeyEnv && formApiKeyEnv === saved.apiKeyEnv && formBaseUrl.trim() !== saved.baseUrl) {
      formApiKeyEnv = "";
      if (keyEnvInput) keyEnvInput.value = "";
    }
  });

  const keyInput = document.getElementById(
    "ep-key-input",
  ) as HTMLInputElement | null;
  keyInput?.addEventListener("input", () => {
    formApiKey = keyInput.value;
  });

  const keyEnvInput = document.getElementById("ep-key-env-input") as HTMLInputElement | null;
  keyEnvInput?.addEventListener("input", () => {
    formApiKeyEnv = keyEnvInput.value;
  });

  document.getElementById("btn-toggle-key")?.addEventListener("click", () => {
    showApiKey = !showApiKey;
    render();
  });

  document
    .getElementById("btn-save-and-fetch")
    ?.addEventListener("click", () => {
      void saveEndpointAndOptionallyFetch(true);
    });

  document.getElementById("btn-save-only")?.addEventListener("click", () => {
    void saveEndpointAndOptionallyFetch(false);
  });

  document.getElementById("btn-fetch-only")?.addEventListener("click", () => {
    if (busy) return;
    const baseUrl = formBaseUrl.trim();
    const apiKey = formApiKey.trim();
    const saved = state?.customEndpoints.find((endpoint) => endpoint.id === editingEndpointId);
    const urlChanged = editingEndpointId !== null && baseUrl !== saved?.baseUrl.trim();
    if (!apiKey && formApiKeyEnv.trim() !== (saved?.apiKeyEnv ?? "")) {
      fetchNotice = { kind: "error", text: "请使用「保存并拉取」应用环境变量名的变更" };
      render();
      return;
    }
    if (urlChanged && !apiKey) {
      fetchNotice = { kind: "error", text: "修改 URL 后需重新输入 API Key" };
      render();
      return;
    }
    void fetchModelsOnly({
      endpointId: urlChanged ? undefined : saved?.id,
      baseUrl,
      apiKey,
    });
  });

  document
    .getElementById("btn-delete-endpoint")
    ?.addEventListener("click", () => {
      void deleteEditingEndpoint();
    });

  // Reasoning effort & custom model filter bindings
  document
    .querySelectorAll<HTMLButtonElement>("[data-effort]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        const effort = btn.dataset.effort;
        if (!effort) return;
        void updateConfig({
          reasoningEffort: effort === "inherit" ? null : effort,
        });
      });
    });

  const customInput = document.getElementById(
    "custom-model-input",
  ) as HTMLInputElement | null;
  customInput?.addEventListener("input", () => {
    filterText = customInput.value;
    renderModelListOnly();
    bindModelListClicks();
  });

  customInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      applyCustomModel();
    }
  });

  document.getElementById("btn-set-custom")?.addEventListener("click", () => {
    applyCustomModel();
  });

  bindModelListClicks();
  bindTaskEvents();
}

function bindTaskEvents(): void {
  document.querySelectorAll<HTMLButtonElement>("[data-toggle-task]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.dataset.toggleTask;
      if (!id) return;
      if (expandedTaskIds.has(id)) {
        expandedTaskIds.delete(id);
      } else {
        expandedTaskIds.add(id);
      }
      renderTasksSectionOnly();
    });
  });

  document
    .querySelectorAll<HTMLButtonElement>("[data-copy-id]")
    .forEach((btn) => {
      btn.addEventListener("click", async () => {
        const value = btn.dataset.copyId || "";
        const taskId = btn.dataset.copyTask || "";
        const ok = Boolean(value) && (await copyText(value));
        if (copiedTimer) window.clearTimeout(copiedTimer);
        copiedTimer = null;
        copyFeedback = { taskId, ok };
        if (!ok) expandedTaskIds.add(taskId);
        renderTasksSectionOnly();
        if (!ok) return;
        copiedTimer = window.setTimeout(() => {
          copyFeedback = null;
          copiedTimer = null;
          renderTasksSectionOnly();
        }, 1600);
      });
    });
}

function bindModelListClicks(): void {
  document
    .querySelectorAll<HTMLButtonElement>("[data-select-model]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        const slug = btn.dataset.selectModel;
        if (!slug) return;
        void updateConfig({ model: slug });
      });
    });
}

function applyCustomModel(): void {
  const trimmed = filterText.trim();
  if (!trimmed) {
    setBanner("请先输入模型名称", "warn");
    return;
  }
  void updateConfig({ model: trimmed, addCustomModel: trimmed });
}

// Register MCP App handlers BEFORE connect()
app.ontoolresult = (result) => {
  if (result.isError || busy) return;
  const next = extractPanelState(result);
  if (next) {
    mutationSeq += 1;
    state = next;
    render();
    setBanner(
      next.effective.isOverridden ? "面板覆盖生效中" : "继承 Codex 默认",
      "success",
    );
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot(): Promise<void> {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  if (!state) {
    await fetchState(true);
  }

  window.setInterval(() => {
    void fetchState(true);
  }, 3000);
}

boot().catch((err) => {
  const root = document.getElementById("app");
  if (root) {
    root.innerHTML = `<div class="alert-banner">面板初始化失败: ${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
  }
});
