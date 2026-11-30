import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import type {
  ClaudeEffortLevel, ClaudePermissionMode, CustomEndpointView, ModelCatalogItem, PanelState, SubagentTask,
} from "../types.js";

const app = new App({ name: "Claude Code 子代理面板", version: "1.1.2" }, {});
type ToolArgs = Parameters<typeof app.callServerTool>[0]["arguments"];
type ConfigUpdate = Partial<Pick<PanelState["override"], "model" | "provider" | "effort" | "permissionMode">> & {
  addCustomModel?: string;
};
type Payload = PanelState & { savedEndpointId?: string; fetchResult?: { ok: boolean; models: string[]; error?: string } };
type Notice = { kind: "success" | "error"; text: string };

const root = document.querySelector<HTMLElement>("#app")!;
const efforts: readonly ClaudeEffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
const permissions: Record<ClaudePermissionMode, string> = {
  plan: "只读规划", acceptEdits: "编辑工作区", auto: "自动审批", dontAsk: "免询问",
};
const sources: Record<ModelCatalogItem["source"], string> = {
  fetched: "远程拉取", settings: "settings 默认", catalog: "本地目录", custom: "自定义",
};
const statuses = { running: "运行中", completed: "已完成", failed: "失败", lost: "已失联" };
let state: PanelState | undefined;
let busy = false;
let polling = false;
let mutationSeq = 0;
let configSnapshot = "";
let endpointsOpen = false;
let draft = endpointDraft();
let showKey = false;
let filter = "";
let customModel = "";
let fetchNotice: Notice | undefined;
let fetchedModels: string[] = [];
let copyFeedback: { taskId: string; text: string } | undefined;

function escapeHtml(value: string | number): string {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function element(id: string): HTMLElement {
  return document.getElementById(id)!;
}

function field(id: string): HTMLInputElement {
  return document.querySelector<HTMLInputElement>(`#${id}`)!;
}

function endpointDraft(endpoint?: CustomEndpointView) {
  return {
    id: endpoint?.id,
    name: endpoint?.name ?? "",
    baseUrl: endpoint?.baseUrl ?? "",
    apiKey: "",
    apiKeyEnv: "",
    authMode: endpoint?.authMode ?? "auth_token",
  };
}

function loadEndpoint(endpoint?: CustomEndpointView): void {
  draft = endpointDraft(endpoint);
  fetchedModels = endpoint?.fetchedModels ?? [];
  fetchNotice = undefined;
  showKey = false;
}

function badge(text: string, tone = ""): string {
  return `<span class="badge ${escapeHtml(tone)}">${escapeHtml(text)}</span>`;
}

function action(label: string, name: string, value = "", options: { selected?: boolean; disabled?: boolean; className?: string } = {}): string {
  const pressed = options.selected === undefined ? "" : ` aria-pressed="${options.selected}"`;
  return `<button type="button" class="${escapeHtml(options.className ?? "")}" data-action="${escapeHtml(name)}"
    data-value="${escapeHtml(value)}"${pressed}${busy || options.disabled ? " disabled" : ""}>${escapeHtml(label)}</button>`;
}

function renderStatus(): void {
  const effective = state?.effective;
  element("status").innerHTML = `
    <div class="heading"><h1>Claude Code 子代理</h1>
      ${state ? badge(state.claudeAvailable ? "CLI 可用" : "CLI 未检测到", state.claudeAvailable ? "success" : "error") : ""}
    </div>
    ${effective ? `<dl class="status-grid">
      <div><dt>生效模型</dt><dd>${escapeHtml(effective.model)}</dd></div>
      <div><dt>接口提供商</dt><dd>${escapeHtml(effective.providerDisplayName)}</dd></div>
      <div><dt>推理强度</dt><dd>${escapeHtml(effective.effort)}</dd></div>
      <div><dt>权限模式</dt><dd>${escapeHtml(effective.permissionMode)}</dd></div>
    </dl>` : ""}
    ${state && !state.claudeAvailable ? `<p class="hint">${escapeHtml(state.claudeBinaryHint)}</p>` : ""}
    <div class="row toolbar">${action("刷新", "refresh")}${action("恢复默认", "reset", "", { disabled: !effective?.isOverridden })}</div>`;
}

function renderEndpoints(current: PanelState): string {
  const saved = current.customEndpoints.find((endpoint) => endpoint.id === draft.id);
  return `<div id="endpoint-panel" class="endpoint-panel" ${endpointsOpen ? "" : "hidden"}>
    <div>${current.customEndpoints.map((endpoint) => `
      <div class="endpoint-row">
        <div><strong>${escapeHtml(endpoint.name)}</strong>${endpoint.apiKeyEnv ? ` ${badge(`ENV: ${endpoint.apiKeyEnv}`)}` : ""}<div class="hint mono">${escapeHtml(endpoint.baseUrl)}</div></div>
        <div class="row">
          ${action("编辑", "edit", endpoint.id, { selected: draft.id === endpoint.id })}
          ${action(current.effective.provider === endpoint.id ? "已启用" : "启用", "enable", endpoint.id, { disabled: current.effective.provider === endpoint.id })}
          ${action("拉取模型", "fetch-saved", endpoint.id)}
          ${action("删除", "delete", endpoint.id, { className: "danger" })}
        </div>
      </div>`).join("") || '<p class="hint">暂无已保存的接口。</p>'}</div>
    <form id="endpoint-form"><fieldset ${busy ? "disabled" : ""}>
      <div class="fields">
        <label>名称<input id="endpoint-name" value="${escapeHtml(draft.name)}" placeholder="我的 Anthropic 接口"></label>
        <label>鉴权模式<select id="endpoint-auth">
          <option value="auth_token" ${draft.authMode === "auth_token" ? "selected" : ""}>ANTHROPIC_AUTH_TOKEN · 中转推荐</option>
          <option value="api_key" ${draft.authMode === "api_key" ? "selected" : ""}>ANTHROPIC_API_KEY · 官方推荐</option>
        </select></label>
        <label class="wide">Base URL<input id="endpoint-url" type="text" required aria-describedby="url-hint"
          value="${escapeHtml(draft.baseUrl)}" placeholder="http://localhost:18088 或 https://api.anthropic.com"></label>
        <p id="url-hint" class="hint wide">无需带 /v1。</p>
        <div class="wide">
          <label for="endpoint-key">API Key</label>
          <div class="input-row">
            <input id="endpoint-key" type="${showKey ? "text" : "password"}" autocomplete="off" spellcheck="false"
              aria-describedby="key-hint" placeholder="${escapeHtml(saved?.apiKeyMasked || "输入 API Key")}">
            ${action(showKey ? "隐藏" : "显示", "visibility", "", { selected: showKey })}
          </div>
          <p id="key-hint" class="hint">${saved ? "URL 不变时，两项留空会保留现有密钥配置。修改 URL 后，两项留空会清除现有密钥配置。" : "选择 API Key 或环境变量名进行鉴权。"}</p>
        </div>
        <label class="wide">或填写环境变量名（如 MY_ANTHROPIC_KEY）
          <input id="endpoint-key-env" autocomplete="off" spellcheck="false" pattern="[A-Za-z_][A-Za-z0-9_]*"
            aria-describedby="key-env-hint" value="${escapeHtml(draft.apiKeyEnv)}" placeholder="${escapeHtml(saved?.apiKeyEnv ?? "MY_ANTHROPIC_KEY")}">
          <span id="key-env-hint" class="hint">使用此方式时，config.json 只保存环境变量名。执行自定义接口任务时，密钥会通过受限的临时设置文件传给 Claude CLI，并在 CLI 启动读取后或退出时清理。</span>
        </label>
      </div>
      <div class="row toolbar">
        ${action("拉取模型测试", "fetch-draft")}
        <button class="primary" type="submit">保存并启用</button>
        ${action("新建接口", "new")}
      </div>
    </fieldset></form>
    ${fetchNotice ? `<p class="notice ${escapeHtml(fetchNotice.kind)}" role="status">${escapeHtml(fetchNotice.text)}</p>` : ""}
    ${fetchedModels.length ? `<div class="row chips" aria-label="拉取到的模型">${fetchedModels.map((model) =>
      action(model, "model", model, { selected: current.effective.model === model })).join("")}</div>` : ""}
  </div>`;
}

function snapshot(current: PanelState): string {
  const { effective, override, providers, customEndpoints, models } = current;
  return JSON.stringify([effective, override, providers, customEndpoints, models]);
}

function renderConfig(): void {
  if (!state) return;
  const { effective, override, providers } = state;
  configSnapshot = snapshot(state);
  element("config").hidden = false;
  element("config").innerHTML = `
    <h2>运行配置</h2><label for="provider">API 提供商</label>
    <div class="input-row">
      <select id="provider" ${busy ? "disabled" : ""}>${providers.map((provider) =>
        `<option value="${escapeHtml(provider.id)}" ${provider.id === effective.provider ? "selected" : ""}>${escapeHtml(provider.name)}</option>`).join("")}</select>
      <button type="button" data-action="endpoints" aria-controls="endpoint-panel" aria-expanded="${endpointsOpen}" ${busy ? "disabled" : ""}>配置 Anthropic 接口 / Key</button>
    </div>
    ${renderEndpoints(state)}
    <div class="config-group" role="group" aria-label="推理强度">
      <h3>推理强度</h3><div class="row segmented">
      ${action("继承", "effort", "", { selected: override.effort === null })}
      ${efforts.map((effort) => action(effort, "effort", effort, { selected: override.effort === effort })).join("")}</div>
    </div>
    <div class="config-group" role="group" aria-label="权限模式">
      <h3>权限模式</h3><div class="row segmented">
      ${action("默认(acceptEdits)", "permission", "", { selected: override.permissionMode === null })}
      ${Object.entries(permissions).map(([mode, label]) => action(`${mode} · ${label}`, "permission", mode, { selected: override.permissionMode === mode })).join("")}</div>
    </div>
    <div class="config-group">
      <label for="model-filter">模型选择</label>
      <input id="model-filter" type="search" value="${escapeHtml(filter)}" placeholder="搜索模型名称、ID 或 alias" ${busy ? "disabled" : ""}>
      <div id="models" class="model-list" aria-label="可选模型"></div>
      <form id="model-form" class="input-row">
        <input id="custom-model" required aria-label="自定义模型 ID" value="${escapeHtml(customModel)}" placeholder="自定义模型 ID" ${busy ? "disabled" : ""}>
        <button class="primary" type="submit" ${busy ? "disabled" : ""}>添加并启用自定义模型</button>
      </form>
    </div>`;
  field("endpoint-key").value = draft.apiKey;
  renderModels();
}

function renderModels(): void {
  if (!state) return;
  const query = filter.trim().toLowerCase();
  const models = state.models.filter((model) =>
    [model.displayName, model.slug, model.alias, sources[model.source]].join(" ").toLowerCase().includes(query));
  element("models").innerHTML = models.map((model) => `
    <button type="button" class="model-row" data-action="model" data-value="${escapeHtml(model.slug)}"
      aria-pressed="${model.slug === state?.effective.model}" title="${escapeHtml(model.description)}" ${busy ? "disabled" : ""}>
      <span><strong>${escapeHtml(model.displayName)}</strong><span class="hint mono">${escapeHtml(model.slug)}</span></span>
      <span class="row">${badge(sources[model.source], model.source === "fetched" ? "accent" : "")}${model.alias ? badge(model.alias) : ""}</span>
    </button>`).join("") || '<p class="hint empty">没有匹配的模型。</p>';
}

function renderTask(task: SubagentTask, open: boolean): string {
  const end = task.finishedAt ? Date.parse(task.finishedAt) : Date.now();
  const elapsed = task.durationSec ?? (end - Date.parse(task.startedAt)) / 1000;
  const duration = Number.isFinite(elapsed) ? `${Math.max(0, elapsed).toFixed(1)} 秒` : "—";
  return `<article class="task">
    <div class="row task-meta">
      ${badge(statuses[task.status], task.status === "running" ? "accent" : task.status === "completed" ? "success" : "error")}
      <strong>${escapeHtml(task.model)}</strong>${badge(task.effort)}${badge(task.permissionMode)}
      <span>${escapeHtml(duration)}</span>
      ${task.costUsd === undefined ? "" : `<span>$${escapeHtml(task.costUsd.toFixed(4))}</span>`}
      ${task.numTurns === undefined ? "" : `<span>${escapeHtml(task.numTurns)} 轮</span>`}
    </div>
    <p class="hint mono">${escapeHtml(task.workdir)}</p>
    <p class="prompt">${escapeHtml(task.promptPreview)}</p>
    ${task.summary || task.error || task.claudeSessionId ? `<details data-task="${escapeHtml(task.taskId)}" ${open ? "open" : ""}>
      <summary>查看摘要 / 会话详情</summary>
      ${task.summary ? `<pre>${escapeHtml(task.summary)}</pre>` : ""}
      ${task.error ? `<pre class="notice error">${escapeHtml(task.error)}</pre>` : ""}
      ${task.claudeSessionId ? `<div class="session"><label>会话 ID（用于 claude_resume）<input readonly value="${escapeHtml(task.claudeSessionId)}"></label></div>` : ""}
    </details>` : ""}
    ${task.claudeSessionId ? `<div class="row toolbar">${action("复制会话 ID", "copy", task.taskId)}
      ${copyFeedback?.taskId === task.taskId ? `<span class="hint" role="status">${escapeHtml(copyFeedback.text)}</span>` : ""}</div>` : ""}
  </article>`;
}

function renderTasks(): void {
  if (!state) return;
  const section = element("tasks");
  const open = new Set(Array.from(section.querySelectorAll<HTMLDetailsElement>("details[open]"), (detail) => detail.dataset.task));
  section.hidden = false;
  const hasFinished = state.tasks.some((task) => task.status === "completed" || task.status === "failed");
  const hasLost = state.tasks.some((task) => task.status === "lost");
  section.innerHTML = `<div class="heading"><h2>子代理任务 ${badge(String(state.tasks.length))}</h2>
    <div class="row">${action("清理已结束", "clear", "finished", { disabled: !hasFinished })}${hasLost ? action("清理失联记录", "clear", "lost", { className: "danger" }) : ""}</div></div>
    <div class="task-list">${state.tasks.map((task) => renderTask(task, open.has(task.taskId))).join("") || '<p class="hint empty">暂无任务。</p>'}</div>`;
}

function renderAll(): void {
  renderStatus();
  renderConfig();
  renderTasks();
}

function renderNotice(notice?: Notice): void {
  const banner = element("banner");
  banner.hidden = !notice;
  banner.className = `notice ${notice?.kind ?? ""}`;
  banner.textContent = notice?.text ?? "";
}

function readPayload(content: unknown): Payload | undefined {
  if (content && typeof content === "object" && "effective" in content && "tasks" in content) return content as Payload;
}

async function callTool(name: string, args: ToolArgs = {}): Promise<Payload> {
  const result = await app.callServerTool({ name, arguments: args });
  const payload = readPayload(result.structuredContent);
  if (result.isError && !payload?.fetchResult) {
    const message = result.content.find((item) => item.type === "text");
    const error = result.structuredContent?.error;
    throw new Error(typeof error === "string" ? error : message?.type === "text" ? message.text : "面板工具执行失败");
  }
  if (!payload) throw new Error("面板工具未返回状态");
  return payload;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function beginMutation(): boolean {
  if (busy) return false;
  mutationSeq += 1;
  busy = true;
  renderNotice();
  renderAll();
  return true;
}

function finishMutation(): void {
  busy = false;
  renderAll();
}

async function mutate(name: string, args: ToolArgs = {}, onSuccess?: (payload: Payload) => void): Promise<void> {
  if (!beginMutation()) return;
  try {
    state = await callTool(name, args);
    onSuccess?.(state);
  } catch (error) {
    renderNotice({ kind: "error", text: errorText(error) });
  } finally {
    finishMutation();
  }
}

function updateConfig(args: ConfigUpdate, onSuccess?: () => void): void {
  void mutate("claude_panel_update_config", args, onSuccess);
}

function acceptState(next: PanelState): void {
  const statusChanged = !state || state.claudeAvailable !== next.claudeAvailable ||
    state.claudeBinaryHint !== next.claudeBinaryHint || JSON.stringify(state.effective) !== JSON.stringify(next.effective);
  if (!state) renderNotice();
  state = next;
  if (statusChanged) renderStatus();
  if (snapshot(next) !== configSnapshot && !element("config").contains(document.activeElement)) renderConfig();
  if (!document.activeElement?.closest("#tasks input[readonly]")) renderTasks();
}

async function pollState(): Promise<void> {
  if (busy || polling) return;
  polling = true;
  const sequence = mutationSeq;
  try {
    const next = await callTool("claude_panel_get_state");
    if (sequence === mutationSeq && !busy) acceptState(next);
  } catch (error) {
    if (!state && sequence === mutationSeq) renderNotice({ kind: "error", text: errorText(error) });
  } finally {
    polling = false;
  }
}

function applyFetchResult(payload: Payload): void {
  const result = payload.fetchResult;
  fetchedModels = result?.models ?? [];
  fetchNotice = result?.ok
    ? { kind: "success", text: `拉取成功，共 ${fetchedModels.length} 个模型。` }
    : { kind: "error", text: result?.error ?? "未收到模型拉取结果。" };
}

function endpointArgs() {
  if (!document.querySelector<HTMLFormElement>("#endpoint-form")!.reportValidity()) return;
  const baseUrl = draft.baseUrl.trim().replace(/\/+$/, "").replace(/\/v1(?:\/messages)?$/i, "");
  const apiKey = draft.apiKey.trim() || undefined;
  const apiKeyEnv = draft.apiKeyEnv.trim() || undefined;
  return { baseUrl, apiKey, apiKeyEnv, authMode: draft.authMode };
}

function saveEndpoint(): void {
  const args = endpointArgs();
  if (!args) return;
  void mutate("claude_panel_save_endpoint", {
    ...args, id: draft.id, name: draft.name.trim() || undefined, setActive: true, fetchModels: true,
  }, (payload) => {
    const id = payload.savedEndpointId ?? draft.id ?? payload.effective.provider;
    loadEndpoint(payload.customEndpoints.find((endpoint) => endpoint.id === id));
    if (payload.fetchResult) {
      applyFetchResult(payload);
      if (payload.fetchResult.ok) {
        fetchNotice = { kind: "success", text: `接口已保存并启用，已拉取 ${payload.fetchResult.models.length} 个模型。` };
      } else {
        fetchNotice = { kind: "error", text: `接口已保存并启用，但模型拉取失败：${payload.fetchResult.error ?? "未知错误"}` };
      }
    } else {
      fetchNotice = { kind: "success", text: "接口已保存并启用。" };
    }
  });
}

async function copySession(taskId: string): Promise<void> {
  const sessionId = state?.tasks.find((task) => task.taskId === taskId)?.claudeSessionId;
  if (!sessionId) return;
  let copied = false;
  try {
    await navigator.clipboard.writeText(sessionId);
    copied = true;
  } catch {
    const textarea = document.createElement("textarea");
    textarea.className = "clipboard-fallback";
    textarea.value = sessionId;
    document.body.append(textarea);
    textarea.select();
    try { copied = document.execCommand("copy"); } catch { copied = false; }
    textarea.remove();
  }
  copyFeedback = { taskId, text: copied ? "已复制" : "复制失败，请手动复制会话 ID。" };
  renderTasks();
  if (!copied) {
    const detail = Array.from(element("tasks").querySelectorAll<HTMLDetailsElement>("details")).find((item) => item.dataset.task === taskId);
    if (detail) {
      detail.open = true;
      const input = detail.querySelector("input");
      input?.focus();
      input?.select();
    }
  }
}

root.innerHTML = `<header id="status" class="card hero"></header><p id="banner" role="status" hidden></p>
  <section id="config" class="card" hidden></section><section id="tasks" class="card" hidden></section>`;

root.addEventListener("input", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  switch (target.id) {
    case "endpoint-name": draft.name = target.value; break;
    case "endpoint-url": draft.baseUrl = target.value; break;
    case "endpoint-key": draft.apiKey = target.value; break;
    case "endpoint-key-env": draft.apiKeyEnv = target.value; break;
    case "custom-model": customModel = target.value; break;
    case "model-filter": filter = target.value; renderModels(); break;
  }
});

root.addEventListener("change", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement)) return;
  if (target.id === "provider") updateConfig({ provider: target.value });
  if (target.id === "endpoint-auth") draft.authMode = target.value === "api_key" ? "api_key" : "auth_token";
});

root.addEventListener("submit", (event) => {
  event.preventDefault();
  if (busy || !(event.target instanceof HTMLFormElement)) return;
  if (event.target.id === "endpoint-form") saveEndpoint();
  if (event.target.id === "model-form") {
    const model = customModel.trim();
    if (model) updateConfig({ model, addCustomModel: model }, () => { customModel = ""; });
  }
});

root.addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-action]") : null;
  if (!button || busy) return;
  const value = button.dataset.value ?? "";
  const endpoint = state?.customEndpoints.find((item) => item.id === value);
  switch (button.dataset.action) {
    case "refresh": void mutate("claude_panel_get_state"); break;
    case "reset": void mutate("claude_panel_reset_config"); break;
    case "clear": void mutate("claude_panel_clear_tasks", { scope: value === "lost" ? "lost" : "finished" }); break;
    case "endpoints":
      endpointsOpen = !endpointsOpen;
      element("endpoint-panel").hidden = !endpointsOpen;
      button.setAttribute("aria-expanded", String(endpointsOpen));
      break;
    case "visibility":
      showKey = !showKey;
      field("endpoint-key").type = showKey ? "text" : "password";
      button.textContent = showKey ? "隐藏" : "显示";
      button.setAttribute("aria-pressed", String(showKey));
      break;
    case "new":
    case "edit":
      loadEndpoint(endpoint);
      renderConfig();
      field("endpoint-name").focus();
      break;
    case "enable": updateConfig({ provider: value }); break;
    case "effort": updateConfig({ effort: (value || null) as ClaudeEffortLevel | null }); break;
    case "permission": updateConfig({ permissionMode: (value || null) as ClaudePermissionMode | null }); break;
    case "model": updateConfig({ model: value }); break;
    case "copy": void copySession(value); break;
    case "delete":
      void mutate("claude_panel_delete_endpoint", { id: value }, () => {
        if (draft.id === value) loadEndpoint();
      });
      break;
    case "fetch-saved":
      if (endpoint) {
        loadEndpoint(endpoint);
        void mutate("claude_panel_fetch_models", { endpointId: value }, applyFetchResult);
      }
      break;
    case "fetch-draft": {
      const args = endpointArgs();
      if (args) {
        const saved = state?.customEndpoints.find((item) => item.id === draft.id);
        const endpointId = saved && saved.baseUrl === args.baseUrl ? saved.id : undefined;
        void mutate("claude_panel_fetch_models", { ...args, endpointId }, applyFetchResult);
      }
      break;
    }
  }
});

function applyHostContext(context: ReturnType<typeof app.getHostContext>): void {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
}

app.onhostcontextchanged = applyHostContext;
app.ontoolresult = (result) => {
  const next = readPayload(result.structuredContent);
  if (!busy && !result.isError && next) {
    mutationSeq += 1;
    acceptState(next);
  }
};

async function boot(): Promise<void> {
  await app.connect();
  applyHostContext(app.getHostContext());
  renderStatus();
  if (!state) await pollState();
  window.setInterval(() => { void pollState(); }, 4000);
}

boot().catch((error: unknown) => renderNotice({ kind: "error", text: errorText(error) }));
