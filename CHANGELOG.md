# Changelog

本仓库完整记录 `gpt-codex-subagent` 与 `claude-code-subagent` 历经多轮实战评测与红队边界测试后的迭代加固历史。

## Round 2 — 凭证隔离、多窗口安全与零依赖打包（`gpt-codex-subagent v1.3.0` / `claude-code-subagent v1.1.0`）

- **Codex 凭证隔离修复**：修复面板拉取模型时默认 `openai` 报错“未知接口 ID”的问题；对 `~/.codex/config.toml` 继承的第三方提供商严格按其自身的 `env_key` / `bearer_token_env_var` / `experimental_bearer_token` 取钥匙，不再误发本机通用 `OPENAI_API_KEY`。
- **Claude 多窗口持久化修复**：引入文件锁 + 磁盘重读合并 + 原子写入 + `instanceId` 孤儿进程检测，彻底解决双实例并发完成任务时任务记录互相覆盖丢失的问题。
- **Claude 自定义接口生效修复**：通过临时 `--settings` 覆盖 `~/.claude/settings.json` 中的 `env` 块，避免外部工具（如 `cc-switch`）写入的全局配置吞掉插件自定义接口。
- **并发调度与进程控制**：支持 `wait_sec: 0` 秒发并行派单；支持 POSIX 独立进程组（`detached: true` + `process.kill(-pid)`）与 Windows `taskkill /T /F` 整棵进程树叫停。
- **安全与分发**：两款面板均新增 `apiKeyEnv` 环境变量名模式（不落盘明文 Key）；统一 `scripts/build.mjs` 编译为自包含单文件 `dist/server.mjs` + `dist/panel.html`，开箱即用无需 `npm install`。

## Round 1 — 初始发布（`gpt-codex-subagent v1.2.0` / `claude-code-subagent v1.0.0`）

- 发布 `gpt-codex-subagent v1.2.0`：封装本地 Codex CLI，提供侧边栏模型/提供商/推理强度切换面板与 `codex_run` / `codex_resume` / `codex_wait` / `codex_cancel` / `codex_status` 工具。
- 发布 `claude-code-subagent v1.0.0`：作为独立姊妹插件封装本地 Claude Code CLI，提供暖陶土主题面板、费用与轮数展示及 `claude_run` / `claude_resume` / `claude_wait` / `claude_cancel` / `claude_status` 工具。
- 两款插件各自运行独立 MCP Server 进程，并附带对应的 `rules/AGENTS.md` 协作分工规范。
