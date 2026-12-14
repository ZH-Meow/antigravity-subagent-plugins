# Changelog

本仓库完整记录 `gpt-codex-subagent` 与 `claude-code-subagent` 历经多轮实战评测与红队边界测试后的迭代加固历史。

## Round 8 — GPT 子代理全面升级为「子代理工作台」（`gpt-codex-subagent v2.0.0`）

- **任务优先 4-Tab 响应式工作台面板**：重构 MCP App 面板为「任务」「会话树」「模型与预设」「接口设置」四视图，适配侧边栏抽屉与宽屏分栏；支持项目/状态/关键词筛选、任务组折叠、运行中与置顶置顶、冲突提醒横幅、自适应轮询与断连过期提示；修复“仅保存接口”默认切换活跃提供商、跨接口模型混排等问题。
- **实时活动时间线与直接操控**：结构化解析 Codex JSONL 事件，按 `itemId` 合并命令耗时与退出码、完整记录文件修改与 `turn.completed` Token 用量；面板可直接查看完整脱敏输出与交付清单，并支持直接叫停、`+5 分钟` 动态续期、一键纠偏（安全终止并自动续接）、直接续接、分叉探索、换模型重试、置顶/归档/删除及独立验收标记（`pending / approved / rejected`）。
- **新版 Codex CLI 能力全量接入**：新增 `codex_fork`（会话分叉）、`codex_review`（原生只读代码审查）、`codex_result`（分级读取全文与标记验收状态）；支持 `--image` 识图、`--worktree` 隔离并行、`--add-dir` 跨目录、`--profile` 与 6 大内置场景预设、`--ephemeral` 无痕模式及按需 `--output-schema` 结构化交付单。
- **批量并行调度、动态超时与范围核验**：`codex_wait` 支持批量 `task_ids` + `until: "any" | "all" | "attention" | "change"` + `since_seq` 增量游标 + 运行中 `extend_timeout_sec` 续期；`xhigh / ultra / max` 默认超时提升至 900s；细分 `running / cancelling / completed / cancelled / timed_out / failed / lost` 与结构化 `errorCode`；新增 `request_id` 幂等防重派、只读 Git 改动与 `owned_files / forbidden_files` 越界交叉核验，以及 `/models` + `/responses` 双阶段接口体检（含 TTFB 延迟探测）。
- **100% 向后兼容 v1.3.x 数据**：无缝读取旧版 `shared-config.json` 与 `tasks.json`，自动执行 200 条历史淘汰（永久保护运行中、失联与置顶任务）。

## Round 7 — Codex 来源精准校验、旧任务原子回写迁移与「继承 CLI」准确展示（`gpt-codex-subagent v1.3.5`）

- **彻底移除 `panel_` 前缀误判**：任务新增 `providerSource`（`codex` / `panel` / `builtin` / `inherit`），按真实来源、当前可用列表与删除记录校验；`~/.codex/config.toml` 中真实存在的提供商（如 `panel_corp`）可正常新建与续接，新建自定义接口同时避开 `config.toml` 现有 ID。
- **杜绝 1.3.1 旧会话静默切接口 & 一次性完整迁移**：移除按显示名匹配接口的逻辑；对 `<= 1.3.2` 缺少 `providerId` 或 `*Explicit` 的旧记录，首次续接一次性提示明确所有未知字段（`provider` / `model` / `reasoning_effort`），确认后原子回写到原旧记录与新任务——此后无论用最初的旧任务 ID、新任务 ID 还是会话 UUID 续接都无需重复确认，也不会强传旧兜底的 `openai` / `medium`。
- **全面支持 `"inherit"` 并准确展示**：`codex_run` 与 `codex_resume` 的 `model` / `provider` / `reasoning_effort` 均支持 `"inherit"` 沿用 CLI 默认；未传对应 CLI 参数时，任务记录、工具结果与面板统一展示为「继承 CLI」，不再误显示面板覆盖值。

## Round 6 — 不可复用接口 ID、失联接管闭环与旧记录模型确认（`gpt-codex-subagent v1.3.4` / `claude-code-subagent v1.1.4`）

- **不可复用接口 ID**：两款插件新建自定义接口均分配带随机后缀的不可复用 ID（`panel_<slug>_<6-hex>`）并记录 `deletedEndpointIds`；删除接口后同名重建不再复用旧 ID，续接引用已删接口的旧任务会明确报错要求重新指定 `provider`。
- **失联接管闭环**：传 `allow_takeover: true` 接管成功后，自动在原 `lost` 记录写入 `takenOverByTaskId`，使其继续保留在历史中可供核对，同时解除后续普通续接的阻塞。
- **旧记录模型确认**：Codex 对 `<= 1.3.2` 缺少 `modelExplicit` 的旧记录，首次续接提示明确选择 `model: "inherit"` 或具体模型名。

## Round 5 — 严格协议完成事件校验、失联会话接管门禁与显式覆盖标记（`gpt-codex-subagent v1.3.3` / `claude-code-subagent v1.1.3`）

- **严格协议完成校验**：即使 CLI 输出过进度文本或启动了工具调用，只要在最后一个工具未结束且未收到完成事件（Codex 为 `turn.completed`，Claude 为 `result`）就以退出码 `0` 结束，均强制标为 `failed`（“结果不完整”）。
- **失联会话续接保护**：当同会话存在未接管的 `lost` 任务时，普通 `resume` 默认拒绝并返回失联任务 ID，防止原 CLI 仍存活时并发写入同一会话；确认原进程已停止后传 `allow_takeover: true` 显式接管。
- **Codex 显式覆盖区分**：记录 `modelExplicit` / `providerExplicit` / `effortExplicit`，区分继承 CLI 默认与显式指定参数。

## Round 4 — 接口 ID 防撞、完成校验、续接提供商锁定与会话互斥（`gpt-codex-subagent v1.3.2` / `claude-code-subagent v1.1.2`）

- **Claude 新建接口防覆盖**：修复新建 `Work East` 与 `Work-East` 生成相同 ID 覆盖旧配置的问题，仅明确编辑已有 ID 时才允许更新。
- **未完成退出防误判**：CLI 仅发出启动事件即以退出码 `0` 结束时，不再误判为 `completed` 或把启动 JSON 当作最终答复，统一失败并提示“结果不完整”。
- **Codex 续接提供商锁定**：任务记录保存稳定 `providerId`，续接默认沿用原任务提供商与模型配置，不再跟随面板当前切换漂移。
- **跨窗口取消状态细分**：其他活跃窗口持有进程时，取消返回 `cancelState: "other_instance"`（提示在启动窗口取消），不再误报为 `lost`。
- **同会话并发 `resume` 互斥**：两款插件均对同一会话的并发续接加原子互斥锁，独立会话仍可自由并行。
- **长期运行细节**：Codex 清理历史同步删除对应 `outputs/*.txt`；限制运行中 `rawStdout` / `rawStderr` 内存尾部缓冲上限为 16 KB；`lost` 任务不受 Codex 面板最近 100 条展示截断。

## Round 3 — 持久化 `lost` 失联状态、私有临时目录清理与跨窗口等待（`gpt-codex-subagent v1.3.1` / `claude-code-subagent v1.1.1`）

- **持久化 `lost` 失联状态**：MCP 进程异常退出导致失去子进程跟踪时，持久化保存 `status: "lost"`，`status` / `wait` / `cancel` 均明确返回失联状态并提示“后台子进程是否停止仍未知”，不再误报为 `already_finished`。
- **Claude 临时 `--settings` 安全收口**：临时文件移至私有 `${dataDir}/tmp/`（`0600` 权限），收到子进程首行输出或退出即刻删除，并在服务启动时清扫已退出 PID 的残留文件；同步修正面板文案。
- **跨窗口等待一致性**：修复 Claude 跨窗口调用 `claude_wait(wait_sec > 0)` 报错的问题，统一为共享磁盘状态轮询；同步更新 README 与 `rules/AGENTS.md` 中的 `wait_sec: 0–150` 规范。
- **保护失联记录不被误删**：普通历史清理（`scope: "finished"`）仅删 `completed` / `failed`，保留 `running` 与 `lost`，面板新增独立的失联记录清理按钮；自动淘汰与面板展示配额均跳过 `running` 与 `lost`。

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
