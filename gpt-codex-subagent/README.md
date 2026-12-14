# GPT 子代理工作台 v2.0.0

Antigravity 通过 MCP 调用本地 Codex CLI。在辅助面板的“+”菜单或全局栏打开 **GPT 子代理工作台**，也可调用 `open_gpt_panel`。

## 核心能力

- 工作台可切换模型、提供商、推理强度和预设，支持保存 Responses 接口、拉取模型及探测健康状态。保存接口默认不激活、不拉取模型。
- `codex_run` 支持标题、分组、文件范围、验收条件、图片和独立工作树。重发同一个 `request_id` 可复用已有任务。实现和审查任务可按需启用 `use_output_schema`。
- `codex_resume` 续接会话，`codex_fork` 分叉探索，`codex_review` 只读审查未提交改动、基准分支、指定提交或自定义目标。
- `codex_status` 按任务、分组、目录或状态筛选，显示实时命令、事件与范围冲突。`codex_cancel` 可叫停任务并保留已有会话 ID。失联时无法确认后台进程已停止。
- `codex_wait` 支持单个 `task_id` 或批量 `task_ids`。`wait_sec` 范围为 0–150 秒，默认 120 秒。并行派单时填 0，再用 `until` 等待任一结束（`any`）、全部结束（`all`）、异常（`attention`）或新动态（`change`）。用 `since_seq` 读取增量，用 `extend_timeout_sec` 续期。
- `codex_result` 默认返回脱敏全文、交付单和改动核验。传 `include_events: true` 查看事件，传 `review_status` 和 `review_note` 更新验收。单任务普通结果超过 12,000 字符时截断，可用 `detail: "full"` 读取全文。

## 从 v1.3.x 升级

v2.0.0 向后兼容 v1.3.x 配置和任务数据。升级后请重载所有已打开的 Antigravity 窗口，避免新旧实例同时写入共享目录。早期记录首次续接时可能需要确认模型、提供商和推理强度，可传 `inherit` 沿用 CLI 默认值。

## 开发与构建

```bash
npm install
npm run typecheck
npm run build
```
