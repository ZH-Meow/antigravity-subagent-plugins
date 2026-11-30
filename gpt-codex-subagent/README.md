# GPT 子代理 (Codex CLI) Antigravity 插件

通过 MCP 封装本地 `codex` CLI 作为 GPT 编程子代理，并在 Antigravity 侧边栏提供可视化模型切换与子代理任务监控面板。

## 核心能力

- **可视化控制面板 (`open_gpt_panel`)**：
  - 支持在 Antigravity 右侧辅助面板（`+` 菜单 -> **GPT 子代理**）或左侧全局栏直接打开。
  - 实时读取 `~/.codex/config.toml` 的默认模型、提供商（`model_providers`）与推理强度，并自动聚合 `~/.codex/models_cache.json` 与 `~/.codex/cc-switch-model-catalog.json` 模型列表。
  - 支持一键切换模型、API 提供商、`reasoning_effort`（`继承 / low / medium / high / xhigh / ultra / max`）以及输入任意自定义模型名，切换结果即时写入共享配置。
  - 每 3 秒自动同步子代理任务列表，展示运行状态、模型、是否 `resume`、耗时、一键复制会话 ID，点击任务卡片可展开查看工作目录、指令摘要与执行输出。
- **Codex CLI 子代理工具**：
  - `codex_run`：调用本地 `codex exec` 启动新编码子代理会话（通过 `stdin` 传参，完整兼容 Windows 多行与特殊字符）。
  - `codex_resume`：传入面板任务 ID 或 Codex UUID，调用 `codex exec resume` 续接原会话。
  - `codex_wait`：使用 `task_id` 等待后台任务。`codex_run`、`codex_resume`、`codex_wait` 的 `wait_sec` 范围为 0–150 秒，默认 120 秒。多路并行派单时，可用 `wait_sec: 0` 立即拿到 `taskId` 并连续派发，再按各自的 `taskId` 调用 `codex_wait`。收到 `status: "running"` 时，可用同一 `taskId` 继续等待。任务结束后，脱敏完整输出保存在数据目录的 `outputs/<taskId>.txt`。
  - `codex_cancel`：叫停任务。收到 `cancelState: "lost"` 时，需提示后台进程是否已停止仍未知。
  - `codex_status`：查看当前生效配置与最近任务记录。
- **自动分工规则 (`rules/AGENTS.md`)**：
  - 插件开启时，Gemini 负责规划、探索、Review 与测试验收，实质代码编写外包给 GPT 子代理；关闭插件即可随时恢复全 Gemini 模式。

## 开发与重新构建

```bash
npm install
npm run typecheck
npm run build
```

## 升级提示（v1.3.5）

- 旧版（`<= 1.3.2`）缺少来源字段的任务记录首次通过 `codex_resume` 续接时，会一次性提示确认缺失的 `provider`、`model`、`reasoning_effort`。可传入具体值或 `"inherit"` 沿用 CLI 默认。确认后，选择会同时保存到原记录和新任务，之后用原任务 ID、新任务 ID 或会话 UUID 续接都无需重复确认。

## 升级提示（v1.3.1）

- 本版本在 `tasks.json` 中新增了独立的 `lost`（已失去跟踪）状态，并将普通清理限定为仅清除 `completed` / `failed` 记录（保留 `running` 与 `lost`，失联记录可核对后单独清理）。
- **升级后请重载所有已打开的 Antigravity 窗口**，避免旧版本实例与新版本实例共用同一数据目录导致旧实例无法解析新状态格式。
