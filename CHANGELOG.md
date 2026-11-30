# Changelog

本仓库完整记录 `gpt-codex-subagent` 与 `claude-code-subagent` 历经多轮实战评测与红队边界测试后的迭代加固历史。

## Round 1 — 初始发布（`gpt-codex-subagent v1.2.0` / `claude-code-subagent v1.0.0`）

- 发布 `gpt-codex-subagent v1.2.0`：封装本地 Codex CLI，提供侧边栏模型/提供商/推理强度切换面板与 `codex_run` / `codex_resume` / `codex_wait` / `codex_cancel` / `codex_status` 工具。
- 发布 `claude-code-subagent v1.0.0`：作为独立姊妹插件封装本地 Claude Code CLI，提供暖陶土主题面板、费用与轮数展示及 `claude_run` / `claude_resume` / `claude_wait` / `claude_cancel` / `claude_status` 工具。
- 两款插件各自运行独立 MCP Server 进程，并附带对应的 `rules/AGENTS.md` 协作分工规范。
