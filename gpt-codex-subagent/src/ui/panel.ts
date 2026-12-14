import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import type { EndpointHealthResult, PanelState, SubagentTask, TaskDetailPayload, TaskEvent } from "../types.js";

type Reply = PanelState & {
  newTaskId?: string;
  savedEndpointId?: string;
  fetchResult?: { ok: boolean; models: string[]; error?: string };
  health?: EndpointHealthResult;
  removedCount?: number;
  message?: string;
  ok?: boolean;
  cancelled?: boolean;
  cancelState?: string;
};

const app = new App({ name: "GPT 子代理工作台", version: "2.0.0" }, {});
const tabs = ["任务", "会话树", "模型与预设", "接口设置"];
const pages = ["活动时间线", "完整输出", "交付与改动"];
const efforts = ["low", "medium", "high", "xhigh", "ultra", "max"];
const statuses = { running: "运行中", cancelling: "取消中", completed: "已完成", cancelled: "已取消", timed_out: "已超时", failed: "失败", lost: "已失联" };
const reviews = { unreviewed: "", pending: "待验收", approved: "已通过", rejected: "需修复" };
const sources = { panel: "面板覆盖", codex: "Codex 配置", fallback: "默认回退" };
const root = document.getElementById("app")!;
const el = (id: string) => document.getElementById(id)!;
const field = (id: string) => el(id) as HTMLInputElement;
const value = (id: string) => field(id)?.value.trim() || "";
const html = (input: unknown) => escapeHtml(String(input ?? ""));
const active = (task: SubagentTask) => task.status === "running" || task.status === "cancelling";
const title = (task: SubagentTask) => task.title || task.promptPreview || task.taskId;
const kind = (task: SubagentTask) => task.taskKind || (task.isResume ? "resume" : "run");
const tokens = (task: SubagentTask) => task.usage?.totalTokens ?? ((task.usage?.inputTokens || 0) + (task.usage?.outputTokens || 0));
const clock = (date: string) => new Date(date).toLocaleTimeString("zh-CN", { hour12: false });
const empty = (text: string) => `<div class="empty">${html(text)}</div>`;
const button = (action: string, text: string, key = "", style = "", reason = "") =>
  `<button type="button" data-action="${action}" data-key="${html(key)}" class="${style}" ${reason ? `disabled title="${html(reason)}"` : ""}>${html(text)}</button>`;
const option = (key: string, label = key, selected = false) => `<option value="${html(key)}" ${selected ? "selected" : ""}>${html(label)}</option>`;
const badge = (text: string, style = "") => `<span class="badge ${style}">${html(text)}</span>`;
const sandbox = (mode?: string) => mode === "read-only" ? "只读" : mode === "workspace-write" ? "可写" : "继承沙箱";
let state: PanelState;
let tab = 0;
let page = 0;
let selected = "";
let detail: TaskDetailPayload | undefined;
let endpoint = "";
let busy = false;
let polling = false;
let revision = 0;
let detailRequest = 0;
let failures = 0;
let synced = "";
let timer = 0;
let noticeTimer = 0;
let directory = "";
let filter = "";
let query = "";
const collapsed = new Set<string>();

function notify(message: unknown, error = false) {
  const notice = el("notice");
  notice.className = error ? "danger" : "success";
  notice.textContent = message instanceof Error ? message.message : String(message);
  window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => notice.textContent = "", error ? 7500 : 2800);
}

function duration(seconds: number) {
  const total = Math.max(0, Math.floor(seconds));
  return [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60]
    .map(part => String(part).padStart(2, "0")).slice(total >= 3600 ? 0 : 1).join(":");
}

function elapsed(task: SubagentTask) {
  const end = task.finishedAt ? Date.parse(task.finishedAt) : Date.now();
  return active(task) ? (end - Date.parse(task.startedAt)) / 1000 : task.durationSec ?? (task.finishedAt ? (end - Date.parse(task.startedAt)) / 1000 : 0);
}

function badges(task: SubagentTask) {
  const review = reviews[task.reviewStatus || "unreviewed"];
  return `${task.pinned ? badge("置顶", "blue") : ""}${badge(statuses[task.status], task.status)}${review ? badge(review, task.reviewStatus) : ""}`;
}

function activity(task: SubagentTask) {
  const last = task.recentEvents?.at(-1);
  const idle = Math.max(0, Math.floor((Date.now() - Date.parse(task.lastEventAt || last?.timestamp || task.startedAt)) / 1000));
  const end = task.timeoutAt ? Date.parse(task.timeoutAt) : Date.parse(task.startedAt) + (task.timeoutSec || 0) * 1000;
  return `<div class="live"><code>${html(task.currentCommand || last?.summary || "等待活动…")}</code>
    ${idle}s 前活动${task.timeoutAt || task.timeoutSec ? ` · 剩余 ${duration((end - Date.now()) / 1000)}` : ""}</div>`;
}

function card(task: SubagentTask) {
  const id = task.taskId;
  const meta = [task.model, task.reasoningEffort, kind(task), sandbox(task.sandbox), task.worktree && "Worktree", task.ephemeral && "临时", task.usage && `${tokens(task).toLocaleString()} tokens`, duration(elapsed(task))];
  return `<article class="card task ${selected === id ? "chosen" : ""}">
    <button class="summary" data-action="open" data-key="${html(id)}">
      <span class="row">${badges(task)}</span><strong>${html(title(task))}</strong>
      <small>${html(meta.filter(Boolean).join(" · "))}</small>
      ${active(task) ? activity(task) : ""}</button>
    <div class="row quick">${active(task)
      ? button("cancel", "叫停", id, "red", task.status === "cancelling" ? "正在取消" : "") + button("extend", "+5m", id) + button("steer", "纠偏", id)
      : button("open", "详情", id) + button("resume", "续接", id) + button("instruction", "复制指令", id)}</div></article>`;
}

function taskView() {
  return `<section class="workspace"><section class="queue">
    <div class="filters"><select id="directory" aria-label="项目目录"></select>
    <select id="filter" aria-label="任务状态">${["全部", "运行中", "待验收", "异常", "已归档"].map((label, index) => option(index ? label : "", label, filter === label)).join("")}</select>
    <input type="search" id="query" placeholder="搜索标题、模型、ID 或路径" value="${html(query)}">
    <select id="clear" aria-label="清理任务"><option value="">清理…</option><option value="finished">清空已结束</option><option value="lost">清理失联</option><option value="archived">清空归档</option></select></div>
    <div id="list" class="stack scroll"></div></section>
    <aside id="drawer" class="scroll"></aside></section>`;
}

function renderList() {
  const dirs = new Set(state.tasks.map(task => task.workdir));
  if (directory) dirs.add(directory);
  const options = option("", "所有项目") + [...dirs].map(path => option(path, path, path === directory)).join("");
  if (document.activeElement !== el("directory") && el("directory").innerHTML !== options) el("directory").innerHTML = options;
  const tasks = state.tasks.filter(task => {
    if (directory && task.workdir !== directory) return false;
    if (Boolean(task.archived) !== (filter === "已归档")) return false;
    if (filter === "运行中" && !active(task)) return false;
    if (filter === "待验收" && task.reviewStatus !== "pending") return false;
    if (filter === "异常" && !["lost", "failed", "timed_out"].includes(task.status) && task.reviewStatus !== "rejected") return false;
    return [task.title, task.promptPreview, task.model, task.taskId, task.codexSessionId, task.workdir].join(" ").toLowerCase().includes(query.toLowerCase());
  });
  const priority = (task: SubagentTask) => Number(active(task)) * 2 + Number(!!task.pinned);
  tasks.sort((left, right) => priority(right) - priority(left) || right.startedAt.localeCompare(left.startedAt));
  const groups = new Map<string, SubagentTask[]>();
  for (const task of tasks) {
    const key = task.groupId ? `group:${task.groupId}` : `task:${task.taskId}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(task);
  }
  const warnings = state.conflicts.map(item => `<div class="warning"><b>范围冲突 · ${html(item.fileOrPattern)}</b><br>${html(item.message)}<br>${html(item.taskIds.join(" · "))}</div>`).join("");
  el("list").innerHTML = warnings + ([...groups.values()].map(group => {
    const name = group[0].groupId;
    if (!name) return card(group[0]);
    const closed = collapsed.has(name);
    return `<section class="stack">${button("group", `${closed ? "▸" : "▾"} ${name} · ${group.filter(task => task.status === "completed").length}/${group.length}`, name, "group")}${closed ? "" : group.map(card).join("")}</section>`;
  }).join("") || empty(state.tasks.length ? "没有匹配的任务" : "启动子代理后，任务会显示在这里"));
}

function timeline(events: TaskEvent[]) {
  const labels = { command: "命令", edit: "编辑", message: "消息", usage: "用量", error: "错误", system: "系统" };
  return events.map(event => `<section class="event"><div class="row"><time>${html(clock(event.timestamp))}</time>
    ${badge(labels[event.kind], event.kind === "error" || event.phase === "failed" ? "failed" : "blue")}
    ${event.phase ? html(event.phase) : ""} ${event.durationMs != null ? `${html(event.durationMs)} ms` : ""} ${event.exitCode != null ? `退出码 ${html(event.exitCode)}` : ""}</div>
    <pre>${html(event.summary)}</pre>${event.detail ? `<pre>${html(event.detail)}</pre>` : ""}${lines("", event.paths)}</section>`).join("") || empty("暂无活动");
}

function lines(label: string, items?: string[], style = "") {
  return items?.length ? `<section class="${style}"><b>${html(label)}</b><ul>${items.map(item => `<li>${html(item)}</li>`).join("")}</ul></section>` : "";
}

function delivery(data: TaskDetailPayload) {
  const handoff = data.handoff || data.task.handoff;
  const scope = data.scopeCheck || data.task.scopeCheck;
  return `<div class="stack">${handoff ? `<strong>结论 · ${html(handoff.outcome)}</strong><pre>${html(handoff.summary)}</pre>
    ${lines("交付文件", handoff.changedFiles)}${lines("检查项", handoff.checks.map(check => `${check.name} · ${check.status} ${check.detail || ""}`))}
    ${lines("未验证", handoff.unverified)}${lines("风险", handoff.risks, "warning")}${lines("待决策", handoff.needsDecision)}
    ${handoff.nextStep ? `下一步 · ${html(handoff.nextStep)}` : ""}` : empty("暂无交付记录")}
    ${scope ? `${lines("越界文件", scope.outOfScopeFiles, "danger")}${lines("触及禁改文件", scope.forbiddenTouched, "danger")}
    ${lines("核验差异", scope.discrepancies, "warning")}${lines("观察到的文件", scope.observedFiles)}
    <b>工作区 Git 改动 · ${html(scope.gitBranch || (scope.isGitRepo === false ? "非 Git 仓库" : ""))}</b>
    ${scope.workspaceChanges?.map(file => `<div class="row file"><code>${html(file.status)} ${html(file.path)}</code><span class="green">+${html(file.added ?? "—")}</span><span class="red">−${html(file.deleted ?? "—")}</span></div>`).join("") || "暂无改动记录"}` : empty("暂无范围核验")}</div>`;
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

function renderPage() {
  if (!detail || !el("content")) return;
  el("subnav").innerHTML = pages.map((label, index) => button("page", label, String(index), index === page ? "chosen" : "")).join("");
  const content = page === 0 ? timeline(detail.events) : page === 1
    ? `${button("output", "复制完整输出")}<pre class="output">${html(detail.output)}</pre>` : delivery(detail);
  if (el("content").innerHTML !== content) el("content").innerHTML = content;
}

function renderDetail() {
  const drawer = el("drawer");
  if (!drawer) return;
  drawer.classList.toggle("opened", !!selected);
  if (!selected) {
    drawer.innerHTML = empty("选择任务查看活动、输出与交付");
    return;
  }
  if (!detail) {
    drawer.innerHTML = `<div class="row">${button("close", "返回任务")}<span id="loading">正在读取详情…</span></div>`;
    return;
  }
  const { task, canControl } = detail;
  const id = task.taskId;
  const usage = task.usage;
  if (!el("metadata")) {
    drawer.innerHTML = `<div class="drawerHead row">${button("close", "‹ 任务列表")}<div id="badges" class="row"></div></div>
      <div class="stack body"><div id="metadata" class="stack"></div>
      <div class="row">${button("taskId", "复制任务ID")}${button("sessionId", "复制会话ID", "", "", task.codexSessionId ? "" : "尚无会话ID")}${button("instruction", "复制续接指令", id)}${button("output", "复制完整输出")}</div>
      <section class="stack card"><div id="controls" class="row"></div>
      <textarea id="prompt" rows="2" placeholder="输入纠偏、续接或分叉指令…"></textarea>
      <div id="overrides" class="stack"><div class="row"><input id="model" list="catalog" placeholder="模型（沿用原值）"><datalist id="catalog">${state.models.filter(model => model.isCurrentProvider !== false).map(model => option(model.slug)).join("")}</datalist>
      <select id="effort" aria-label="强度">${option("", "沿用强度")}${efforts.map(level => option(level)).join("")}</select></div>
      <div class="row"><label><input type="checkbox" id="worktree"> 分叉使用 Worktree</label>
      <label id="lost"><input type="checkbox" id="takeover"> 我已确认原进程已停</label></div></div>
      <div class="row" id="submit"></div></section>
      <div class="row" id="manage"></div>
      <section class="stack card" id="review"><b>验收</b><input id="note" placeholder="修复备注" value="${html(task.reviewNote)}">
      <div class="row">${button("review", "验收通过", "approved", "green")}${button("review", "需修复", "rejected", "red")}${button("review", "待验收", "pending")}</div></section>
      <nav id="subnav"></nav><div id="content"></div></div>`;
  }
  el("badges").innerHTML = badges(task);
  el("metadata").innerHTML = `<h2>${html(title(task))}</h2><small>${html([task.model, task.reasoningEffort, task.provider, sandbox(task.sandbox), duration(elapsed(task))].join(" · "))}</small>
    <dl><dt>工作目录</dt><dd>${html(task.workdir)}</dd><dt>任务 ID</dt><dd>${html(id)}</dd>
    <dt>会话 ID</dt><dd>${html(task.codexSessionId || "—")}</dd>
    <dt>Token</dt><dd>输入 ${html(usage?.inputTokens ?? "—")} · 缓存 ${html(usage?.cachedInputTokens ?? "—")} · 输出 ${html(usage?.outputTokens ?? "—")}</dd></dl>
    ${active(task) ? activity(task) : ""}
    ${lines("异常与恢复", [task.errorCode, task.error || task.terminationReason, task.suggestedAction].filter((text): text is string => !!text), "danger")}`;
  const live = active(task);
  const disabled = !canControl ? "当前实例无法控制此任务" : task.status === "cancelling" ? "取消中" : "";
  el("controls").innerHTML = live ? button("cancel", "立即叫停", id, "red", disabled) + button("extend", "+5 分钟续期", id, "", disabled) + (!canControl ? `<small>${disabled}</small>` : "") : "<b>继续工作</b>";
  el("overrides").hidden = live;
  el("lost").hidden = task.status !== "lost";
  el("submit").innerHTML = live ? button("sendSteer", "一键纠偏", id, "primary", disabled)
    : button("sendResume", "直接续接 Resume", id, "primary") + button("sendFork", "分叉探索 Fork", id) + button("retry", "换模型 / 强度重试 Retry", id);
  el("manage").innerHTML = button("manage", task.pinned ? "取消置顶" : "置顶", task.pinned ? "unpin" : "pin") + (live ? "" : button("manage", task.archived ? "取消归档" : "归档", task.archived ? "unarchive" : "archive") + button("manage", "删除", "delete", "red"));
  el("review").hidden = live;
  const sessionButton = drawer.querySelector<HTMLButtonElement>('[data-action="sessionId"]')!;
  sessionButton.disabled = !task.codexSessionId;
  sessionButton.title = task.codexSessionId || "尚无会话ID";
  renderPage();
}

async function loadDetail() {
  if (!selected || tab !== 0) return;
  const request = ++detailRequest;
  const taskId = selected;
  const previous = detail?.events || [];
  const sinceSeq = previous.at(-1)?.seq;
  try {
    const data = await call<TaskDetailPayload>("panel_get_task_detail", { taskId, sinceSeq });
    if (request !== detailRequest || taskId !== selected || tab !== 0) return;
    if (data.task.taskId !== taskId) throw new Error("任务详情不匹配");
    const merged = new Map(previous.map(event => [event.seq, event]));
    for (const event of data.events) merged.set(event.seq, event);
    detail = { ...data, events: [...merged.values()].sort((left, right) => left.seq - right.seq) };
    renderDetail();
  } catch (error) {
    if (request !== detailRequest) return;
    if (el("loading")) el("loading").innerHTML = button("open", "重试读取详情", taskId);
    notify(error, true);
  }
}

async function openTask(id: string, action = "open") {
  if (tab !== 0) showTab(0);
  if (selected !== id || !detail) {
    selected = id;
    detail = undefined;
    page = 0;
    renderList();
    renderDetail();
    el("drawer").scrollTop = 0;
    if (id) await loadDetail();
  }
  if (selected !== id || !id || action === "open") return;
  const prompt = field("prompt");
  if (prompt) {
    prompt.placeholder = action === "steer" ? "输入纠偏指令" : action === "fork" ? "输入分叉探索目标" : "输入续接指令";
    prompt.focus();
  }
}

function sessionTree() {
  const threads = new Map<string, SubagentTask[]>();
  const byId = new Map(state.tasks.map(task => [task.taskId, task]));
  const rootIds = new Set(state.tasks.map(task => task.rootTaskId).filter(Boolean));
  for (const task of state.tasks) {
    const parent = byId.get(task.parentTaskId || "");
    const key = task.rootTaskId || (rootIds.has(task.taskId) ? task.taskId : parent?.rootTaskId || task.codexSessionId || task.taskId);
    if (!threads.has(key)) threads.set(key, []);
    threads.get(key)!.push(task);
  }
  return [...threads.values()].map(tasks => {
    tasks.sort((left, right) => left.startedAt.localeCompare(right.startedAt));
    const seen = new Set<string>();
    const children = new Map<string, SubagentTask[]>();
    const ids = new Set(tasks.map(task => task.taskId));
    const sessions = new Map<string, string>();
    for (const task of tasks) {
      const parent = task.parentTaskId || sessions.get(task.parentSessionId || task.codexSessionId || "") || "";
      const key = ids.has(parent) ? parent : "";
      if (!children.has(key)) children.set(key, []);
      children.get(key)!.push(task);
      if (task.codexSessionId) sessions.set(task.codexSessionId, task.taskId);
    }
    function node(task: SubagentTask, depth = 0): string {
      const id = task.taskId;
      if (seen.has(id)) return "";
      seen.add(id);
      return `<div class="node row" style="--depth:${Math.min(depth, 6)}">${button("open", `${kind(task)} → ${title(task)}`, id, "link")}${badges(task)}${button("resume", "续接", id)}${button("fork", "分叉", id)}</div>${(children.get(id) || []).map(child => node(child, depth + 1)).join("")}`;
    }
    return `<section class="card stack"><h2>${html(title(tasks[0]))}</h2><small>${tasks.length} 轮 · ${duration(tasks.reduce((sum, task) => sum + elapsed(task), 0))} · ${tasks.reduce((sum, task) => sum + tokens(task), 0).toLocaleString()} tokens</small>${[...(children.get("") || []), ...tasks].map(task => node(task)).join("")}</section>`;
  }).join("") || empty("暂无会话");
}

function modelView() {
  return `<div class="stack settings"><div id="configuration" class="stack"></div>
    <section class="card stack"><h2>模型目录</h2><input id="search" type="search" placeholder="筛选模型或接口"><div id="models" class="stack"></div>
    <div class="row"><input id="custom" placeholder="自定义模型名">${button("custom", "设为默认")}</div></section></div>`;
}

function renderConfig() {
  const config = state.effective;
  const supported = state.models.find(model => model.slug === config.model && model.isCurrentProvider !== false)?.supportedReasoningLevels;
  el("configuration").innerHTML = `<h2>场景预设</h2><div class="grid">${state.presets.map(preset =>
    `<button class="card stack preset ${state.override.activePresetId === preset.id ? "chosen" : ""}" data-action="preset" data-key="${html(preset.id)}"><strong>${html(preset.name)}</strong><small>${html(preset.description)}</small><span>${html(preset.reasoningEffort || "继承")} · ${sandbox(preset.sandbox)} · ${html(preset.timeoutSec)}s</span></button>`).join("")}</div>
    <section class="card stack"><div class="row between"><h2>生效配置</h2>${button("reset", "恢复继承 Codex 默认")}</div>
    <dl><dt>模型</dt><dd>${html(config.model)} ${badge(sources[config.modelSource])}</dd>
    <dt>提供商</dt><dd>${html(config.providerDisplayName || config.provider)} ${badge(sources[config.providerConfigSource])}</dd>
    <dt>推理强度</dt><dd>${html(config.reasoningEffort)} ${badge(sources[config.effortSource])}</dd></dl>
    <select id="provider" aria-label="默认提供商">${option("", "继承 Codex 提供商", !state.override.provider)}${state.providers.map(provider => option(provider.id, provider.name, provider.id === state.override.provider)).join("")}</select>
    <div class="row">${button("effort", "继承", "", !state.override.reasoningEffort ? "chosen" : "")}${efforts.map(level => button("effort", level, level, config.reasoningEffort === level ? "chosen" : "", supported && !supported.includes(level) ? "当前模型不支持此强度" : "")).join("")}</div></section>`;
  renderModels();
}

function renderModels() {
  const search = value("search").toLowerCase();
  const expanded = el("models").querySelector("details")?.open;
  const rows = (other: boolean) => state.models.map((model, index) => {
    if ((model.isCurrentProvider === false) !== other || ![model.slug, model.displayName, model.endpointName, model.description].join(" ").toLowerCase().includes(search)) return "";
    const chosen = !other && model.slug === state.effective.model;
    return `<div class="row file"><div class="grow"><b>${html(model.displayName || model.slug)}</b><small>${html([model.slug, model.endpointName, model.description].filter(Boolean).join(" · "))}</small></div>${button("choose", other ? "切换接口并使用" : chosen ? "当前模型" : "使用", String(index), chosen ? "chosen" : "", other && !model.endpointId ? "接口不可用" : "")}</div>`;
  }).join("");
  const others = rows(true);
  el("models").innerHTML = (rows(false) || empty("当前提供商没有匹配的模型")) + (others ? `<details ${expanded ? "open" : ""}><summary>其他接口模型（点击展开）</summary>${others}</details>` : "");
}

function endpointView() {
  const current = state.customEndpoints.find(item => item.id === endpoint);
  return `<section class="settings stack"><h2>自定义接口</h2><div class="row" id="chips"></div>
    <section class="card stack"><div class="row between"><b>${current ? "编辑接口" : "新建接口"}</b>${badge("Responses API")}</div>
    <label>名称<input id="name" value="${html(current?.name)}" placeholder="接口名称"></label>
    <label>Base URL<input id="url" type="url" value="${html(current?.baseUrl)}" placeholder="https://example.com/v1"></label>
    <label>API Key</label><div class="row"><input id="key" type="password" autocomplete="off" aria-label="API Key" placeholder="${html(current?.hasApiKey ? `${current.apiKeyMasked} · 留空保留` : "输入密钥或使用环境变量")}">${button("reveal", "显示")}</div>
    <label>环境变量名<input id="env" value="${html(current?.apiKeyEnv)}" placeholder="例如 OPENAI_API_KEY"></label>
    <div class="row">${button("save", "仅保存", "save")}${button("save", "保存并启用", "activate")}${button("save", "保存并拉取模型", "fetch", "primary")}</div>
    <div class="row">${button("probe", "接口体检")}${button("fetch", "仅拉取模型")}${current ? button("deleteEndpoint", "删除", "", "red") : ""}</div>
    <small>仅保存不会切换提供商。使用新的环境变量前请先保存。</small>
    <div id="diagnosis" aria-live="polite"></div></section></section>`;
}

function renderChips() {
  el("chips").innerHTML = state.customEndpoints.map(item => button("endpoint", `${item.name} · ${item.fetchedModels.length}${state.effective.provider === item.id ? " · 生效" : ""}`, item.id, endpoint === item.id ? "chosen" : "")).join("") + button("endpoint", "+ 新建接口", "", !endpoint ? "chosen" : "");
}

function editEndpoint(id: string) {
  endpoint = id;
  el("main").innerHTML = endpointView();
  renderChips();
}

function diagnose(health: EndpointHealthResult) {
  const result = el("diagnosis");
  result.className = health.ok ? "success" : "danger";
  result.innerHTML = `<b>${health.ok ? "体检通过" : "体检异常"} · ${html(clock(health.checkedAt))}</b>
    <dl><dt>/models</dt><dd>${health.modelsOk ? `${html(health.modelsCount ?? "—")} 个模型` : "请求失败"}</dd>
    <dt>/responses</dt><dd>${health.responsesOk == null ? "未检测" : health.responsesOk ? "连通" : "失败"}</dd>
    <dt>TTFB</dt><dd>${html(health.ttfbMs ?? "—")} ms</dd><dt>HTTP</dt><dd>${html(health.statusCode ?? "—")}</dd></dl>
    <code>${html(health.resolvedBaseUrl || health.endpointTried)}</code><pre>${html(health.error)}</pre>`;
}

function showTab(index: number) {
  tab = index;
  selected = "";
  detail = undefined;
  detailRequest++;
  el("tabs").innerHTML = tabs.map((label, position) => button("tab", label, String(position), position === tab ? "chosen" : "")).join("");
  const main = el("main");
  main.scrollTop = 0;
  if (tab === 0) {
    main.innerHTML = taskView();
    renderList();
    renderDetail();
  } else if (tab === 1) main.innerHTML = `<div class="stack settings">${sessionTree()}</div>`;
  else if (tab === 2) {
    main.innerHTML = modelView();
    renderConfig();
  } else editEndpoint(state.customEndpoints.find(item => item.id === state.effective.provider)?.id || state.customEndpoints[0]?.id || "");
}

function syncStatus() {
  const stale = failures >= 2;
  el("sync").className = `badge ${stale ? "failed" : failures ? "pending" : "approved"}`;
  el("sync").textContent = `${stale ? "同步已过期" : failures ? "同步重试中" : "已同步"} · ${synced || "尚未成功"}`;
}

function accept(next: PanelState) {
  const first = !state;
  state = next;
  synced = clock(new Date().toISOString());
  failures = 0;
  syncStatus();
  const { stats, effective } = next;
  el("stats").textContent = `${stats.runningCount} 运行中 · ${stats.pendingReviewCount} 待验收 · ${stats.attentionCount} 异常`;
  el("defaults").textContent = `默认: ${effective.model} · ${effective.reasoningEffort} · ${effective.providerDisplayName || effective.provider}`;
  if (first) showTab(0);
  else if (tab === 0) renderList();
  else if (tab === 1) el("main").innerHTML = `<div class="stack settings">${sessionTree()}</div>`;
  else if (tab === 2 && document.activeElement !== el("provider")) renderConfig();
  else if (tab === 3) renderChips();
}

async function call<Result extends PanelState | TaskDetailPayload>(name: string, args: Record<string, unknown>): Promise<Result> {
  const result = await app.callServerTool({ name, arguments: args });
  const data = result.structuredContent;
  if (result.isError || !data || !(name === "panel_get_task_detail" ? "task" in data : "effective" in data && "tasks" in data)) {
    const text = result.content.find(item => item.type === "text");
    throw new Error(typeof data?.error === "string" ? data.error : text?.type === "text" ? text.text : "未收到有效的工具结果");
  }
  return data as unknown as Result;
}

function schedule() {
  window.clearTimeout(timer);
  if (!document.hidden) timer = window.setTimeout(() => void sync(), state?.tasks.some(active) ? 3000 : 12000);
}

async function sync(manual = false) {
  if (busy || polling || document.hidden) return;
  polling = true;
  const version = revision;
  try {
    const next = await call<PanelState>("panel_get_state", {});
    if (version !== revision) return;
    accept(next);
    const current = next.tasks.find(task => task.taskId === selected);
    if (selected && !document.hidden && (manual || !detail || active(detail.task) || (current && (active(current) || current.status !== detail.task.status || current.reviewStatus !== detail.task.reviewStatus)))) await loadDetail();
  } catch (error) {
    if (version === revision) {
      failures++;
      syncStatus();
      if (manual || !state) notify(error, true);
    }
  } finally {
    polling = false;
    schedule();
  }
}

async function mutate(name: string, args: Record<string, unknown>) {
  if (busy) return;
  busy = true;
  revision++;
  detailRequest++;
  root.setAttribute("aria-busy", "true");
  const form = el("url");
  const previousKey = value("key");
  try {
    const reply = await call<Reply>(name, args);
    accept(reply);
    const failed = reply.ok === false || reply.cancelled === false || reply.fetchResult?.ok === false;
    const message = reply.message || reply.cancelState || (reply.removedCount != null ? `已清理 ${reply.removedCount} 个任务` : failed ? "操作未完成" : "已更新");
    if (reply.fetchResult) notify(reply.fetchResult.ok ? `已拉取 ${reply.fetchResult.models.length} 个模型` : reply.fetchResult.error || "模型拉取失败", !reply.fetchResult.ok);
    else if (!reply.health) notify(message, failed);
    if (form && form === el("url")) {
      if (reply.health) diagnose(reply.health);
      if (reply.savedEndpointId) {
        endpoint = reply.savedEndpointId;
        if (previousKey === value("key")) field("key").value = "";
        if (!form.closest("section")?.contains(document.activeElement) || document.activeElement instanceof HTMLButtonElement) editEndpoint(endpoint);
        else renderChips();
      }
      if (name === "panel_delete_endpoint") editEndpoint("");
    }
    if (reply.newTaskId) await openTask(reply.newTaskId);
    else if (selected && !reply.tasks.some(task => task.taskId === selected)) await openTask("");
    else if (selected) await loadDetail();
  } catch (error) {
    notify(error, true);
  } finally {
    busy = false;
    root.removeAttribute("aria-busy");
    schedule();
  }
}

async function handle(buttonEl: HTMLButtonElement) {
  const { action, key = "" } = buttonEl.dataset;
  if (action === "refresh") return sync(true);
  if (!state) return;
  const taskId = key || selected;
  const task = state.tasks.find(item => item.taskId === taskId) || detail?.task;
  const overrides = { model: value("model") || undefined, reasoningEffort: value("effort") || undefined };
  const config = (patch: Record<string, unknown>) => mutate("panel_update_config", { ...patch, activePresetId: null });
  switch (action) {
    case "tab": if (Number(key) !== tab) showTab(Number(key)); return;
    case "close": return openTask("");
    case "open": case "resume": case "fork": case "steer": return openTask(key, action);
    case "group":
      if (collapsed.has(key)) collapsed.delete(key); else collapsed.add(key);
      return renderList();
    case "page": page = Number(key); return renderPage();
    case "taskId": case "sessionId": case "output": case "instruction": {
      const text = action === "taskId" ? selected : action === "sessionId" ? detail?.task.codexSessionId : action === "output" ? detail?.output
        : `codex_resume(${JSON.stringify({ session_id: task?.codexSessionId || taskId, prompt: "请继续上次任务" })})`;
      if (!text) return notify("暂无可复制内容", true);
      const copied = await copyText(text);
      return notify(copied ? "已复制" : "无法访问剪贴板，请手动复制", !copied);
    }
    case "cancel": return mutate("panel_cancel_task", { taskId });
    case "extend": return mutate("panel_extend_timeout", { taskId, extraSec: 300 });
    case "retry": return mutate("panel_retry_task", { taskId, ...overrides });
    case "sendSteer": case "sendResume": case "sendFork": {
      const prompt = value("prompt");
      if (!prompt) return field("prompt").focus();
      if (action === "sendSteer") return mutate("panel_steer_task", { taskId, prompt });
      if (action === "sendFork") return mutate("panel_fork_task", { taskId, prompt, ...overrides, worktree: field("worktree").checked });
      const allowTakeover = detail?.task.status === "lost" && field("takeover").checked;
      if (detail?.task.status === "lost" && !allowTakeover) return notify("请先确认原进程已停", true);
      return mutate("panel_resume_task", { taskId, prompt, ...overrides, allowTakeover });
    }
    case "review": return mutate("panel_set_review_status", { taskId: selected, reviewStatus: key, reviewNote: key === "rejected" ? value("note") : undefined });
    case "manage":
      if (key === "delete" && !window.confirm("删除这条任务记录？")) return;
      return mutate("panel_manage_task", { taskId: selected, action: key });
    case "preset": return mutate("panel_apply_preset", { presetId: key });
    case "reset": return mutate("panel_reset_config", {});
    case "effort": return config({ reasoningEffort: key || null });
    case "custom": {
      const model = value("custom");
      if (!model) return field("custom").focus();
      return config({ model, addCustomModel: model });
    }
    case "choose": {
      const model = state.models[Number(key)];
      const levels = model.supportedReasoningLevels;
      return config({ model: model.slug, provider: model.isCurrentProvider === false ? model.endpointId : undefined,
        reasoningEffort: levels?.length && !levels.includes(state.effective.reasoningEffort) ? model.defaultReasoningLevel || levels[0] : undefined });
    }
    case "endpoint": return editEndpoint(key);
    case "reveal": {
      const input = field("key");
      input.type = input.type === "password" ? "text" : "password";
      buttonEl.textContent = input.type === "password" ? "显示" : "隐藏";
      return;
    }
    case "deleteEndpoint":
      if (window.confirm("删除此接口及其模型缓存？")) return mutate("panel_delete_endpoint", { id: endpoint });
      return;
    case "save": case "fetch": case "probe": {
      const baseUrl = value("url");
      if (!baseUrl) return field("url").focus();
      const apiKey = value("key") || undefined;
      if (action === "save") return mutate("panel_save_endpoint", {
        id: endpoint || undefined, name: value("name") || undefined, baseUrl, apiKey, apiKeyEnv: value("env") || undefined,
        wireApi: "responses", setActive: key !== "save", fetchModels: key === "fetch",
      });
      const current = state.customEndpoints.find(item => item.id === endpoint);
      const endpointId = current?.baseUrl === baseUrl ? endpoint : undefined;
      return mutate(action === "probe" ? "panel_probe_endpoint" : "panel_fetch_models", { endpointId, baseUrl, apiKey });
    }
  }
}

root.innerHTML = `<header class="stack"><div class="row between"><h1>GPT 子代理工作台</h1><div class="row"><span id="sync" class="badge">连接中</span>${button("refresh", "刷新")}</div></div>
  <span id="stats"></span><nav id="tabs"></nav></header><div id="notice" role="status"></div>
  <main id="main">${empty("正在连接工作台…")}</main><footer class="row"><span id="defaults" class="grow">读取默认配置…</span>${button("tab", "切换", "2")}</footer>`;
root.addEventListener("click", event => {
  const target = (event.target as Element).closest<HTMLButtonElement>("button[data-action]");
  if (target) void handle(target).catch(error => notify(error, true));
});
root.addEventListener("input", event => {
  const input = event.target as HTMLInputElement;
  if (input.id === "query") { query = input.value; renderList(); }
  if (input.id === "search") renderModels();
  if (["key", "url", "env"].includes(input.id)) el("diagnosis").textContent = "";
});
root.addEventListener("change", event => {
  const input = event.target as HTMLSelectElement;
  if (input.id === "directory") { directory = input.value; renderList(); }
  if (input.id === "filter") { filter = input.value; renderList(); }
  if (input.id === "provider") void mutate("panel_update_config", { provider: input.value || null, activePresetId: null });
  if (input.id === "clear" && input.value) {
    const scope = input.value;
    const label = input.selectedOptions[0].text;
    input.value = "";
    if (window.confirm(`${label}？范围：${directory || "所有项目"}`)) void mutate("panel_clear_tasks", { scope, workdir: directory || undefined });
  }
});

document.addEventListener("visibilitychange", () => {
  window.clearTimeout(timer);
  if (!document.hidden) void sync(true);
});
app.ontoolresult = result => {
  const data = result.structuredContent;
  if (busy || result.isError || !data || !("effective" in data && "tasks" in data)) return;
  revision++;
  accept(data as unknown as PanelState);
  schedule();
};
app.onhostcontextchanged = context => {
  if (context.theme) applyDocumentTheme(context.theme);
  if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
};

async function boot() {
  await app.connect();
  const context = app.getHostContext();
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
  if (!state) await sync();
  else schedule();
}

void boot().catch(error => notify(error, true));

