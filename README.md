# Antigravity Subagent Plugins

两款**完全独立**的 [Antigravity](https://antigravity.google) MCP 编程子代理插件，把本地 **Codex CLI** 与 **Claude Code CLI** 封装为带侧边栏可视化面板与任务监控的独立子代理，实现「Gemini 统筹规划 / 审查验收 + Codex & Claude Code 并发编码」的协作工作流。

| 插件 | 最新版本 | 封装 CLI | 侧边栏面板主题 | MCP 工具 |
|---|---|---|---|---|
| [`gpt-codex-subagent`](./gpt-codex-subagent) | **v2.0.0** | `@openai/codex` | 蓝绿主题（GPT 子代理工作台） | `open_gpt_panel`, `codex_run`, `codex_resume`, `codex_fork`, `codex_review`, `codex_wait`, `codex_cancel`, `codex_status`, `codex_result` |
| [`claude-code-subagent`](./claude-code-subagent) | **v1.1.4** | `@anthropic-ai/claude-code` | 暖陶土主题（Claude Code 子代理） | `open_claude_panel`, `claude_run`, `claude_resume`, `claude_wait`, `claude_cancel`, `claude_status` |

> **零依赖开箱即用**：两款插件的 `dist/server.mjs` 与 `dist/panel.html` 均为自包含单文件产物（源码 `scripts/build.mjs` 一致可重建），直接安装无需 `npm install`。

## 核心亮点

- **双独立 MCP Server，原生并发互不阻塞**：两个插件各自运行独立进程，配合 `wait_sec: 0` 秒发启动 + `*_wait` 轮询，可同时派发多路 Codex 与 Claude Code 编码任务。
- **GPT 子代理工作台（`v2.0.0` 重大升级）**：
  - **任务优先 4-Tab 响应式工作台**：提供「任务」「会话树」「模型与预设」「接口设置」四视图，支持任务组折叠、结构化活动时间线、完整输出查看器、面板直接叫停 / +5 分钟续期 / 一键纠偏（取消并自动续接）/ 续接 / 分叉 / 换模型重试与独立验收标记；
  - **新版 Codex CLI 能力全量接入**：新增 `codex_fork`（会话分叉）、`codex_review`（只读代码审查）、`--image` 多模态识图、`--worktree` 隔离并行、`--add-dir` 跨目录、`--profile` 与 6 大内置场景预设、`--ephemeral` 无痕模式与按需 `--output-schema` 结构化交付；
  - **主代理批量编排与范围护栏**：`codex_wait` 支持批量 `task_ids` + `until: "any" | "all" | "attention" | "change"` + `since_seq` 增量游标 + 运行中 `extend_timeout_sec` 动态续期；支持 `owned_files` / `forbidden_files` 冲突预警、Git 只读改动核验、`codex_result` 分级读取全文及 `/models` + `/responses` 双阶段接口体检。
- **侧边栏实时配置与监控面板**：
  - 实时切换模型、接口提供商、推理强度 / 权限模式，支持按接口 `/models` 自动拉取模型列表；
  - 支持环境变量名模式（`apiKeyEnv`），不在配置文件落盘明文 Key；
  - 任务卡片实时展示运行状态、耗时、费用/轮数（Claude）、会话 ID 一键复制，并支持中途叫停（`*_cancel`）后用原会话 ID 续接纠偏（`*_resume`）。
- **多轮实战压力测试加固（详见 [CHANGELOG.md](./CHANGELOG.md)）**：
  - **多窗口数据安全**：文件锁 + 磁盘重读合并 + 原子写入，跨窗口支持状态查看与 `wait` 轮询；
  - **完整进程树终止 & 清晰取消状态**：Windows 使用 `taskkill /T /F`，macOS/Linux 使用独立进程组终止；取消状态明确区分 `cancelled` / `cancelling` / `other_instance` / `lost` / `already_finished`；
  - **严格协议完成校验**：Codex 校验 `turn.completed`、Claude 校验 `result` 完成事件，防止中途退出 0 被误判为成功；
  - **失联跟踪与安全接管闭环**：服务异常重启后自动标记持久化 `lost` 状态，普通清理与历史自动淘汰均保留 `lost`；同会话并发 `resume` 原子互斥，遇未接管的 `lost` 任务默认拒绝，传入 `allow_takeover: true` 接管后保留记录并解除后续阻塞；
  - **认证严格隔离与不可复用接口 ID**：Codex 按提供商实际来源（`panel` / `codex` / `builtin` / `inherit`）与 `env_key` 严格隔离凭证，绝不泄露官方 Key 也不误拒 `config.toml` 提供商；自定义接口分配不可复用随机后缀 ID，防止删除同名重建导致旧会话静默切错地址。

## 前置环境

- **Node.js** >= 20
- 按需安装本地 CLI：
  - GPT 子代理：`npm i -g @openai/codex`
  - Claude Code 子代理：`npm i -g @anthropic-ai/claude-code`

## 快速安装

### 方式一：直接下载 Release 压缩包（推荐，零依赖）

从 [GitHub Releases](https://github.com/ZH-Meow/antigravity-subagent-plugins/releases) 下载：
- 单个插件包：`gpt-codex-subagent-v2.0.0.zip` / `claude-code-subagent-v1.1.4.zip`
- 合集包：`antigravity-subagent-plugins-pack.zip`

解压后执行：

```bash
agy plugin install ./gpt-codex-subagent
agy plugin install ./claude-code-subagent
```

### 方式二：克隆仓库安装

```bash
git clone https://github.com/ZH-Meow/antigravity-subagent-plugins.git
cd antigravity-subagent-plugins
agy plugin install ./gpt-codex-subagent
agy plugin install ./claude-code-subagent
```

> 安装或升级后，请**重载所有已打开的 Antigravity 窗口**，确保所有窗口使用同一版本的 MCP Server 实例。

## 从源码重新构建

```bash
cd gpt-codex-subagent   # 或 claude-code-subagent
npm ci
npm run typecheck
npm run build
agy plugin validate . --strict --json
```

## 更新日志

完整的 8 轮迭代升级与演进记录请查看 [CHANGELOG.md](./CHANGELOG.md)。
