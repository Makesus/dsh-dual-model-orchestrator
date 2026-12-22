# @local/dual-model-orchestrator

DeepSeek Harness 的双模型编排插件（规划模型 + 工作模型派工模式）。

## 特性

- **输入框直选**：在消息输入框右侧工具栏提供 `双模型` 开关、`规划 ▾` 选择框与 `工作 ▾` 选择框（支持按服务商搜索模型与级联选择推理强度）。
- **当前选择一目了然**：`规划 ▾` / `工作 ▾` 弹层顶部显示「当前 服务商 · 模型 · 强度」，右侧强度栏标注所属模型，已选模型行同时显示 `✓` 与当前强度徽标，避免在浏览其他模型时看错当前选择。
- **只读规划 + 独立子代理执行**：开启双模型后，规划模型禁止直接调用写入/命令/子代理类工具，改为通过 `dispatch_worker` 将自包含任务简报派给工作模型子会话执行；两个模型的 KV 缓存互不干扰。
- **设为新会话默认**：在「工作 ▾」弹层内勾选「设为新会话默认」，即可将工作模型持久化到 `$DSH_HOME/dual-model-orchestrator/defaults.json`。
- **Claude 主题适配与双向联动**：适配 `dsh-claude-style` 工具栏样式，保留主题模型胶囊并实现与「规划 ▾」的双向同步；开启双模型或恢复会话时以双模型配置为主，从主题胶囊切换模型或推理强度也会自动同步回 `/dual planner`。
- **会话日志为唯一真相**：开关与会话级工作模型状态由 `ctx.sessionProjections` 从标准 `command/run` + `command/done` 事件纯函数折叠，重开、分叉、多端完全一致。

## 命令

| 命令 | 作用 |
|---|---|
| `/dual on [provider/model[@effort]]` | 开启双模型模式 |
| `/dual off` | 关闭双模型模式 |
| `/dual worker <provider/model[@effort]> [default]` | 设置当前会话工作模型（可选同时设为默认） |
| `/dual worker reset` | 清除当前会话覆盖，回退默认 |
| `/dual default <provider/model[@effort]\|reset>` | 设置或清除新会话默认工作模型 |
| `/dual status` | 查看当前状态 |

详情见 [docs/DETAIL.zh.md](./docs/DETAIL.zh.md)。

## 安装（GitHub 链接）

需要 DeepSeek Harness **0.3.0-rc.4 或更高版本**（`package.json` 中声明 `engines.dsh: "^0.3.0-rc.4"`）。

### 方式一：HTTPS 链接（推荐）

在 DSH 中打开 **插件（Plugins）→ 添加插件（Add plugin）**，粘贴以下链接：

```text
https://github.com/Makesus/dsh-dual-model-orchestrator
```

仓库是公开的，HTTPS 安装通过匿名 Git 克隆完成，不需要 GitHub 账号、个人访问令牌或 SSH key。

### 方式二：`github:` 简写（备选）

```text
github:Makesus/dsh-dual-model-orchestrator
```

pnpm 对 `github:` 简写默认使用 SSH，需要该设备已配置 GitHub SSH key。未配置时请使用方式一。

### 方式三：Release `.tgz`（备选，不需要 Git）

从 [v1.2.0 Release](https://github.com/Makesus/dsh-dual-model-orchestrator/releases/tag/v1.2.0) 下载 `local-dual-model-orchestrator-1.2.0.tgz`，或在「添加插件」中粘贴该资产的直链：

```text
https://github.com/Makesus/dsh-dual-model-orchestrator/releases/download/v1.2.0/local-dual-model-orchestrator-1.2.0.tgz
```
