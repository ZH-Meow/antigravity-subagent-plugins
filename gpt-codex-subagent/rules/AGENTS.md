# GPT 子代理协作规则（v2.0）

Gemini 负责规划、分工、检查改动与验收，GPT 负责实质编码。用户要求直接处理时遵从用户指示。纯问答、文档整理和小配置可直接处理。

1. 用 `codex_run` 派单，写清 `title`、绝对路径 `workdir` 和验收条件。同批任务共用 `group_id`，各路 `owned_files` 互不重叠，用 `forbidden_files` 标出禁区。重发同一请求沿用 `request_id`。默认沿用工作台模型配置。
2. 并行派单用 `wait_sec: 0`。需要截图时传 `images`，需隔离改动时用 `worktree: true`。实现或审查需要结构化交付单时才启用 `use_output_schema`。
3. 用 `codex_wait({ task_ids, until: "any" })` 批量等待，处理已结束任务后只等剩余任务。用 `codex_status` 查看命令与冲突。等待到期不会停止任务，运行中可传 `extend_timeout_sec` 续期。
4. 用 `codex_resume` 续接原会话，用 `codex_fork` 分叉探索，用 `codex_review` 只读审查。偏题时先 `codex_cancel`，确认退出后再续接。失联时先核实后台进程。
5. 用 `codex_result({ task_id, detail: "full" })` 查全文，核对实际改动并执行必要验证。用同一工具传 `review_status` 和 `review_note` 标记验收。通过用 `approved`，退回用 `rejected` 并附具体问题。
