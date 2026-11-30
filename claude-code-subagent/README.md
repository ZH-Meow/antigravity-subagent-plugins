# Claude Code 子代理插件 (`claude-code-subagent`)

独立于 `gpt-codex-subagent` 的 Antigravity MCP 插件，在侧边栏与 `+` 菜单中提供专属的「Claude Code 子代理」配置与任务监控面板，并暴露完整的非阻塞子代理调度工具：

- `open_claude_panel`：打开独立的 Claude Code 子代理可视化面板（模型、推理强度、权限模式、Anthropic 接口 URL/API Key 子菜单、实时任务与会话管理）。
- `claude_run` / `claude_resume` / `claude_wait` / `claude_cancel` / `claude_status`：通过本地 `claude` CLI 流式执行与续接编码任务，支持中途查看 `recentActivity` 并在必要时一键急刹纠偏。

`wait_sec` 支持 0–150 秒。推荐用 `wait_sec: 0` 立即派发多路并行任务，再用 `claude_wait` 按任务 ID 等待。收到 `status: "lost"` 时，任务已失去跟踪，后台子进程是否停止仍未知。

## 升级提示（v1.1.1）

- 本版本在 `tasks.json` 中新增了独立的 `lost`（已失去跟踪）状态，并将普通清理限定为仅清除 `completed` / `failed` 记录（保留 `running` 与 `lost`，失联记录可核对后单独清理）。
- **升级后请重载所有已打开的 Antigravity 窗口**，避免旧版本实例与新版本实例共用同一数据目录导致旧实例无法解析新状态格式。
