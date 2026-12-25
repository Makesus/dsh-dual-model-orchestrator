<p align="right">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

# @local/dual-model-orchestrator

## 用两个模型分工规划与执行

把任意 DeepSeek Harness 根会话变成双阶段 Plan/Execute 编排器：只读规划模型下发结构化执行计划给独立工作模型子代理，并在每次回交时进行审阅与重规划。

相比单模型会话，它多了 3 件事：

- **Claude 风格图形化界面**：左侧栏提供「双模型编排」独立设置页（模型/组合、循环与预算、护栏与工具三页签），通过 `/api/dual-orchestrator/settings` 自动保存并立即生效。
- **双阶段 Plan/Execute 循环**：规划模型只读调研，通过 `dispatch_worker` 下发 `plan_handoff`/`followup`/`quick` 计划与 `replanIf` 回交条件，并将每次 `[HAND_BACK: ...]` 返回视为 `[plan review]` 审阅轮。
- **输入框直选与阶段指示**：在输入框右侧工具栏提供 `双模型`、`规划 ▾` 与 `工作 ▾` 控件（支持推理强度级联与「设为新会话默认」），圆点颜色实时反映规划/执行/审阅阶段。
- **会话日志为唯一真相**：开关、模型覆盖、当前阶段、派工次数、回退次数与上次结果均从标准会话事件纯函数折叠（`stateVersion: 3`），重开与分叉完全一致。

## 安装

需要 DeepSeek Harness `^0.4.0-alpha.1`（推荐：**`0.4.0-alpha.1`**），完整支持目标见 [compatibility.json](https://github.com/Makesus/dsh-dual-model-orchestrator/blob/main/compatibility.json)，打包资产见 [Releases](https://github.com/Makesus/dsh-dual-model-orchestrator/releases/latest)。

### 桌面端（HTTPS 链接，推荐）

在 DeepSeek Harness 中打开 **插件 → 添加插件**，粘贴以下地址：

```text
https://github.com/Makesus/dsh-dual-model-orchestrator
```

### CLI / Web

```sh
# 通过公开 GitHub 仓库安装（匿名 HTTPS，无需 SSH key）
dsh plugin --profile web add https://github.com/Makesus/dsh-dual-model-orchestrator

# 备选：github: 简写（需已配置 GitHub SSH key）
# dsh plugin --profile web add github:Makesus/dsh-dual-model-orchestrator

# 备选：Release .tgz 直链（无需 Git）
# https://github.com/Makesus/dsh-dual-model-orchestrator/releases/download/v2.1.0/local-dual-model-orchestrator-2.1.0.tgz
```

**安装或升级后，务必重启对应 profile 的 Harness 进程并刷新浏览器。**

## 第一次使用

1. 点击消息输入框右侧的 **`双模型`** 开关（或执行 `/dual on`）。
2. 在 **`规划 ▾`** 选择当前会话规划模型，在 **`工作 ▾`** 选择独立子代理工作模型；如需后续新会话自动沿用，勾选「设为新会话默认」。
3. 像平常一样提问：规划模型先只读调研，再调用 `dispatch_worker` 派发自包含任务简报，审核工作模型返回证据后汇报。

随时执行 `/dual status` 查看当前生效模型、来源与本会话已派工次数。

## 常用配置

如需覆盖默认值，可在 profile 的 `cordis.patch.yml` 中配置 `dual-model-orchestrator`：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `planner` | `null` | 可选：默认规划模型路由（`provider/model[@effort]`） |
| `worker` | `deepseek-official/deepseek-flash` | 未设置会话/持久化默认时使用的默认工作模型路由 |
| `plannerReadOnly` | `true` | 是否在根规划会话启用同步只读护栏 |
| `plannerAllowedTools` | `[]` | 允许规划模型直接调用、不受只读护栏拦截的工具名列表 |
| `workerTimeoutSec` | `900` | 单次工作模型执行超时秒数（范围 `10`–`7200`） |
| `maxWorkersPerTurn` | `8` | 单轮用户消息最大派工次数（范围 `1`–`32`） |

完整命令表、能力接缝、`defaultsFile` 与 Claude 主题联动说明见 [docs/usage.md](https://github.com/Makesus/dsh-dual-model-orchestrator/blob/main/docs/usage.md)。

## 已知限制

- 仅根会话可切换双模型模式或调用 `dispatch_worker`；工作子代理会话不可修改模式或继续派工。
- 默认模型持久化到单个本地文件（`$DSH_HOME/dual-model-orchestrator/defaults.json`），不做多进程并发文件锁协调。
- 只读护栏是在工具调用阶段拦截已知写入/命令/委派工具名，属于工具策略控制，不是操作系统级沙箱。

## 文档与开发

| 指南 | 内容 |
| --- | --- |
| [使用指南](https://github.com/Makesus/dsh-dual-model-orchestrator/blob/main/docs/usage.md) | 能力接缝、命令表、完整配置、输入框 UI 与 Claude 主题适配 |
| [验证指南](https://github.com/Makesus/dsh-dual-model-orchestrator/blob/main/docs/verification-guide.md) | 分层验证说明（已验证范围、离线检查、手动宿主验证） |
| [贡献指南](https://github.com/Makesus/dsh-dual-model-orchestrator/blob/main/CONTRIBUTING.md) | 环境报告规范与提交前验证规则 |

```sh
npm run verify
```

## 许可证

[MIT](./LICENSE)
