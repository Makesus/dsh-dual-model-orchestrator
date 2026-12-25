# 双模型编排（@local/dual-model-orchestrator）

在 DeepSeek Harness `0.4.0-alpha.1` 中实现以 Antigravity Orchestrator 为蓝本的双阶段 Plan/Execute 编排模式：

- **规划模型**：即当前会话的模型选择器，开启双模型后默认只读（禁止直接写入文件或执行命令），负责调研并制定包含 `mode`、`replanIf` 与可选 `checkpoint` 的自包含执行计划，通过 `dispatch_worker` 下发，并在每次回交时进行 `[plan review]` 审阅。
- **工作模型**：在输入框右侧「工作 ▾」选择框中指定，执行时启动独立 `spawn` 子代理，拥有完整工具集并按 `[HAND_BACK: completed|replan_needed|needs_decision|checkpoint]` 回交。
- **Claude 风格图形化设置页**：左侧栏「双模型编排」独立页面，包含 **模型 / 组合**（多套 Planner/Worker 命名组合、Provider → 模型 → 推理强度级联、Fallback 回退）、**循环与预算**（`workerTimeoutSec`、`maxWorkersPerTurn`）、**护栏与工具**（`plannerReadOnly` 开关、`plannerAllowedTools` 交互标签与高风险提醒），通过 `/api/dual-orchestrator/settings` 自动保存并实时生效。
- **阶段指示与持久化默认**：开关圆点颜色实时反映规划/执行/审阅阶段（日志折叠 `stateVersion: 3`），配置与组合持久化到 `$DSH_HOME/dual-model-orchestrator/defaults.json`。

## 输入框控件

- `双模型` 开关：切换当前会话的 `/dual on` 与 `/dual off`。
- `规划 ▾` 选择框：读取并更新当前会话的 `modelSelection`（与原生模型菜单及推理强度滑块同步）。
- `工作 ▾` 选择框：选择当前会话的派工模型与推理强度，支持「设为新会话默认」。
- 当前选择标注：`规划 ▾` 与 `工作 ▾` 弹层顶部始终显示「当前 服务商 · 模型 · 强度」；右侧强度栏标注该列所属的模型，已选模型行同时显示 `✓` 与当前强度徽标。悬停浏览其他模型或搜索过滤时，顶部摘要仍保留当前选择。

## 命令

- `/dual on [provider/model[@effort]]`：开启双模型模式（可同时指定工作模型）。
- `/dual off`：关闭双模型模式，恢复当前会话为普通单模型。
- `/dual worker <provider/model[@effort]> [default]`：设置当前会话的工作模型（加 `default` 同时保存为新会话默认）。
- `/dual worker reset`：清除当前会话覆盖，回退到默认工作模型。
- `/dual default <provider/model[@effort]|reset>`：仅设置或清除新会话默认工作模型。
- `/dual status`：查看当前会话的双模型状态与已派工次数。
