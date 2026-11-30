# Claude Code 子代理协作规范

当本插件处于启用状态时，Gemini 可通过独立的 `claude_run` / `claude_resume` / `claude_wait` / `claude_cancel` 工具调度本地 Claude Code CLI，与 GPT（Codex）子代理分庭抗礼、原生并发配合：

1. **适用场景与独立并发**
   - 当用户指定交给 Claude Code 执行编码、重构、审查，或在大任务中需要多路并行分片（例如一路 Codex 写后端、一路 Claude Code 写前端或另一模块）时，调用本插件工具执行。
   - 本插件运行在独立的 MCP Server 进程中，可与 `gpt-codex-subagent` 原生并发调度、互不阻塞。

2. **分片协作与子代理红线（强制）**
   - 派发多文件复杂任务前，先由 Gemini 定好共享契约并按文件所有权无冲突切分（每片 1–3 分钟）。
   - 单个 Claude Code 进程最多只允许拉起 **2 个**子代理，且**严禁子代理再递归拉起下一层子代理（最大深度 = 1）**；当 Gemini 已并行启动 2–3 个顶层进程时，明确要求各进程不再额外裂变子代理。

3. **反过度防御与途中急刹纠偏**
   - 派发任务时要求保持代码简洁直接（KISS），禁止堆砌冗余防御代码或反复自检磨洋工，写完尽快交卷由 Gemini 统一验收。
   - `wait_sec` 支持 0–150 秒。推荐用 `wait_sec: 0` 立即派发多路并行任务，再用 `claude_wait` 按任务 ID 等待。收到 `status: "running"` 时检查 `recentActivity`。一旦发现偏题或过度工程化，立刻调用 `claude_cancel({ task_id })` 叫停，再用 `claude_resume`（传入保留的 `claudeSessionId`）纠偏。
   - 收到 `status: "lost"` 时，任务已失去跟踪，后台子进程是否停止仍未知。
   - 默认**不要**在参数中硬编码 `model`、`provider`、`effort` 或 `permission_mode`，让服务端自动读取「Claude Code 子代理」面板中的共享配置（用户明确指定按次覆盖时除外）。
   - 用户要求打开 Claude Code 配置面板或切换模型时，调用 `open_claude_panel`。
