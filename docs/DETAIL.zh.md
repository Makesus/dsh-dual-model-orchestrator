# 双模型编排（@local/dual-model-orchestrator）

在 DeepSeek Harness 中实现类似 Antigravity 的双模型分工模式：

- **规划模型**：即当前会话的模型选择器，开启双模型后默认只读（禁止直接写入文件或执行命令），负责理解需求、调研代码、制定计划，并通过 `dispatch_worker` 工具派发任务、验收结果。
- **工作模型**：在输入框右侧「工作 ▾」选择框中指定，执行时启动一个独立的 `spawn` 子代理，拥有完整工具集并运行所选模型。
- **持久化默认**：在「工作 ▾」弹层中勾选「设为新会话默认」，所选工作模型会保存到 `$DSH_HOME/dual-model-orchestrator/defaults.json`，后续新会话自动沿用。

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
