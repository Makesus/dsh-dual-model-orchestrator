/**
 * Dual-model orchestrator (planner + worker dispatch) — browser half.
 *
 * Adds a compact control group to the message composer (`conversation.input.right`):
 *   - Toggle chip: `双模型` (runs `/dual on` / `/dual off`)
 *   - When enabled:
 *     - Planner selector chip (`规划 ▾`): reads `modelSelection`, writes via
 *       `session.selectModel` (the same wire call as the native model menu)
 *     - Worker selector chip (`工作 ▾`): reads `dualModel` projection + saved
 *       default from `/api/dual-orchestrator/defaults`, writes via `/dual worker`
 *       with a "Set as default for new sessions" checkbox.
 */
window.__ModuleLoader__.load({
  id: '@local/dual-model-orchestrator',
  factory(require) {
    const React = require('react');
    const { createPortal } = require('react-dom');

    const NS = 'dualOrchestrator';
    const PANEL_ID = 'dual-model-orchestrator';
    const DEFAULTS_ROUTE = '/api/dual-orchestrator/defaults';
    const MODELS_ROUTE = '/api/dual-orchestrator/models';
    const SETTINGS_ROUTE = '/api/dual-orchestrator/settings';
    const PRESET_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
    const HIGH_RISK_TOOLS = new Set([
      'apply_patch', 'bash', 'cua_run_code', 'edit', 'edit_file',
      'plugin_manager', 'pwsh', 'run_code', 'run_command', 'str_replace_editor',
      'subagent', 'subagent_fork', 'workflow', 'write', 'write_file',
    ]);
    const CATALOG_TTL_MS = 60000;
    const CATALOG_RETRY_MS = 4000;
    const CATALOG_MAX_RETRIES = 4;
    const PANEL_WIDTH = 404;
    const PANEL_WIDTH_SINGLE = 264;
    const PANEL_HEIGHT_GUESS = 320;

    const en = {
      'toggle.label': 'Dual',
      'toggle.title.on': 'Dual-model mode is ON (click to turn off)',
      'toggle.title.off': 'Turn on dual-model planner/worker mode',
      'planner.prefix': 'Plan',
      'planner.unset': 'Select',
      'planner.title': 'Planner model (current session)',
      'worker.prefix': 'Work',
      'worker.unset': 'Select',
      'worker.title': 'Worker model (dispatched subagent)',
      'search.placeholder': 'Search models…',
      'empty.catalog': 'No models available',
      'empty.match': 'No matching models',
      'empty.loading': 'Loading models…',
      'retry': 'Retry',
      'effort.heading': 'Reasoning effort',
      'effort.default': 'Default',
      'effort.defaultNamed': 'Default ({name})',
      'current.label': 'Current',
      'current.unset': 'Not selected',
      'default.checkbox': 'Set as default for new sessions',
      'state.saving': 'Applying…',
      'state.failed': 'Failed: {message}',
      'phase.planning': 'Plan',
      'phase.executing': 'Exec',
      'phase.reviewing': 'Review',
      'panel.label': 'Dual Orchestrator',
      'panel.title': 'Dual Orchestrator',
      'panel.subtitle': 'Changes auto-save and take effect immediately without restart.',
      'panel.tab.models': 'Models',
      'panel.tab.loop': 'Loop & Budget',
      'panel.tab.guard': 'Guard & Tools',
      'panel.models.intro': 'Plan with a strong model and execute with a fast worker model; hand-backs automatically return for [plan review].',
      'panel.presets.title': 'Presets (Planner / Worker combos)',
      'panel.presets.default': 'default',
      'panel.presets.placeholder': 'Preset name (e.g. glm)',
      'panel.presets.create': 'Save as preset',
      'panel.presets.delete': 'Delete',
      'panel.presets.invalid': 'Use 1–32 lowercase letters, digits, or hyphens (not "default").',
      'panel.role.planner': 'Planner (Plan + Review)',
      'panel.role.plannerDesc': 'Read-only on root sessions. Investigates, plans, dispatches via dispatch_worker, and reviews every [HAND_BACK].',
      'panel.role.worker': 'Worker (Execute Plan)',
      'panel.role.workerDesc': 'Runs as an isolated spawn subagent with full tool access and hands back with [HAND_BACK: ...].',
      'panel.role.fallback': 'Fallback (One-shot Recovery)',
      'panel.role.fallbackDesc': 'Optional backup worker route for recoverable provider failures (never inherits primary reasoning effort).',
      'panel.field.provider': 'Provider',
      'panel.field.model': 'Model',
      'panel.field.effort': 'Reasoning effort',
      'panel.field.selectProvider': 'Select provider…',
      'panel.field.selectModel': 'Select model…',
      'panel.field.effortDefault': 'Model default',
      'panel.field.clear': 'Clear',
      'panel.loop.timeoutTitle': 'Worker timeout (seconds)',
      'panel.loop.timeoutDesc': 'Hard timeout per dispatch_worker execution (10–7200s).',
      'panel.loop.budgetTitle': 'Max workers per user turn',
      'panel.loop.budgetDesc': 'Maximum dispatch_worker calls allowed per user message (1–32).',
      'panel.loop.protocolTitle': 'Two-phase Plan/Execute protocol',
      'panel.loop.protocolDesc': 'Every user turn starts in Plan mode. Pure questions answer directly; small edits use mode: "quick"; complex tasks send mode: "plan_handoff" with replanIf triggers. Returns trigger [plan review].',
      'panel.guard.toggleTitle': 'Read-only planner guard',
      'panel.guard.toggleDesc': 'Block mutating, shell, and generic subagent tools on root sessions while dual-model mode is enabled.',
      'panel.guard.allowedTitle': 'Exempted tools (plannerAllowedTools)',
      'panel.guard.allowedDesc': 'Click a tool chip to allow the planner to call it directly. High-risk write/shell tools are flagged in amber.',
      'panel.guard.addPlaceholder': 'Add custom tool name…',
      'panel.guard.addBtn': 'Add',
      'panel.guard.riskWarn': 'Warning: {tools} can modify files, run commands, or dispatch subagents directly.',
      'panel.status.saving': 'Saving…',
      'panel.status.saved': 'Saved',
      'panel.status.loading': 'Loading configuration…',
      'panel.status.readonly': 'Read-only (no defaultsFile configured)',
      'panel.footer.effective': 'Effective',
      'panel.footer.preset': 'Preset',
      'panel.footer.unset': '(unset)',
    };

    const zh = {
      'toggle.label': '双模型',
      'toggle.title.on': '双模型已开启（点击关闭）',
      'toggle.title.off': '开启双模型编排（规划 + 工作）',
      'planner.prefix': '规划',
      'planner.unset': '未选择',
      'planner.title': '规划模型（当前会话）',
      'worker.prefix': '工作',
      'worker.unset': '未选择',
      'worker.title': '工作模型（独立子代理执行）',
      'search.placeholder': '搜索模型…',
      'empty.catalog': '暂无可用模型',
      'empty.match': '没有匹配的模型',
      'empty.loading': '正在加载模型…',
      'retry': '重试',
      'effort.heading': '推理强度',
      'effort.default': '默认',
      'effort.defaultNamed': '默认（{name}）',
      'current.label': '当前',
      'current.unset': '未选择',
      'default.checkbox': '设为新会话默认',
      'state.saving': '正在应用…',
      'state.failed': '操作失败：{message}',
      'phase.planning': '规划',
      'phase.executing': '执行',
      'phase.reviewing': '审阅',
      'panel.label': '双模型编排',
      'panel.title': 'Dual Orchestrator',
      'panel.subtitle': '改动自动保存，立即生效，无需重启。',
      'panel.tab.models': '模型',
      'panel.tab.loop': '循环与预算',
      'panel.tab.guard': '护栏与工具',
      'panel.models.intro': '规划用强模型、执行用快模型；每次 [HAND_BACK] 自动交回规划模型进行 [plan review] 复核。',
      'panel.presets.title': '组合（多套 Planner / Worker）',
      'panel.presets.default': '默认（default）',
      'panel.presets.placeholder': '组合名（如 glm）',
      'panel.presets.create': '保存为组合',
      'panel.presets.delete': '删除',
      'panel.presets.invalid': '组合名需为 1–32 位小写字母、数字或连字符（不能为 default）。',
      'panel.role.planner': 'Planner（规划 + 复核）',
      'panel.role.plannerDesc': '根会话只读调研、写计划，通过 dispatch_worker 交接并复核每次回交。',
      'panel.role.worker': 'Worker（执行计划）',
      'panel.role.workerDesc': '独立 spawn 子代理，拥有完整工具集，按计划执行并以 [HAND_BACK: ...] 回交。',
      'panel.role.fallback': 'Fallback（故障回退）',
      'panel.role.fallbackDesc': '可选：遭遇配额/限流/鉴权等可恢复错误时单次切换（不继承主模型推理强度）。',
      'panel.field.provider': 'Provider',
      'panel.field.model': '模型',
      'panel.field.effort': 'Reasoning effort',
      'panel.field.selectProvider': '选择 provider…',
      'panel.field.selectModel': '选择模型…',
      'panel.field.effortDefault': '模型默认',
      'panel.field.clear': '清除',
      'panel.loop.timeoutTitle': '单次派工超时（秒）',
      'panel.loop.timeoutDesc': '单次 dispatch_worker 执行的超时上限（10–7200 秒）。',
      'panel.loop.budgetTitle': '单轮最大派工次数',
      'panel.loop.budgetDesc': '每条用户消息允许调用 dispatch_worker 的最大次数（1–32）。',
      'panel.loop.protocolTitle': '双阶段 Plan/Execute 协议',
      'panel.loop.protocolDesc': '每条用户消息从规划模式开始：纯问答直接回复；小改动使用 mode: "quick"；复杂任务下发 mode: "plan_handoff" 与 replanIf 回交条件。所有返回均进入 [plan review]。',
      'panel.guard.toggleTitle': '规划模型只读护栏',
      'panel.guard.toggleDesc': '开启双模型后，拦截根会话上的写入、编辑、命令与通用子代理工具。',
      'panel.guard.allowedTitle': '豁免工具（plannerAllowedTools）',
      'panel.guard.allowedDesc': '点击工具标签允许规划模型直接调用。高风险写入/命令工具会标橙提示。',
      'panel.guard.addPlaceholder': '输入自定义工具名…',
      'panel.guard.addBtn': '添加',
      'panel.guard.riskWarn': '注意：{tools} 属于高风险写入、命令或委派工具，豁免后规划模型可绕过分工边界。',
      'panel.status.saving': '保存中…',
      'panel.status.saved': '已保存',
      'panel.status.loading': '正在读取配置…',
      'panel.status.readonly': '只读（未配置 defaultsFile）',
      'panel.footer.effective': '当前生效',
      'panel.footer.preset': '当前组合',
      'panel.footer.unset': '（未配置）',
    };

    /* Surface tokens match DSH's native MenuSurface & ModelSelect.module.css */
    const CSS = [
      /* While dual-model mode is enabled, hide ONLY DSH's native model selector trigger in the same toolbar row (unless Claude theme is active, where both controls stay linked) */
      'body:not([data-dsh-claude-style]) div:has(> .dsh-dm-group-enabled) [style*="--dsh-model-anchor"],',
      'body:not([data-dsh-claude-style]) div:has(> div > .dsh-dm-group-enabled) [style*="--dsh-model-anchor"],',
      'body:not([data-dsh-claude-style]) div:has(> div > div > .dsh-dm-group-enabled) [style*="--dsh-model-anchor"]{display:none!important}',
      /* Claude theme (dsh-claude-style) footer alignment */
      'body[data-dsh-claude-style] .dsh-dm-group{gap:2px;flex:0 0 auto;height:var(--dsh-claude-footer-control-height,28px)}',
      'body[data-dsh-claude-style] .dsh-dm-chip{height:var(--dsh-claude-footer-control-height,28px);padding:0 7px;border-radius:6px;font-size:calc(12.5px * var(--dsh-claude-interface-font-scale,1))}',
      'body[data-dsh-claude-style] .dsh-dm-sep{height:13px;margin:0 2px;background:var(--dsw-alias-border-l2)}',
      'body[data-dsh-claude-style] .dsh-dm-group-enabled{padding-right:4px;margin-right:2px;border-right:1px solid var(--dsw-alias-border-l2)}',
      '.dsh-dm-group{display:inline-flex;align-items:center;gap:2px;min-width:0}',
      '.dsh-dm-chip{display:inline-flex;align-items:center;gap:5px;height:28px;min-width:0;padding:0 8px;',
      'border:none;border-radius:var(--dsw-radius-sm);outline:none;background:transparent;',
      'color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:13px;line-height:20px;',
      'font-weight:400;cursor:pointer;white-space:nowrap}',
      '@media (hover:hover){.dsh-dm-chip:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-dm-chip:disabled{opacity:.55;cursor:not-allowed}',
      '.dsh-dm-chip:focus-visible{box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}',
      '.dsh-dm-chip-on{color:var(--dsw-alias-label-primary)}',
      '.dsh-dm-dot{width:6px;height:6px;border-radius:50%;flex:0 0 auto;background:var(--dsw-alias-label-dimmed);transition:background 140ms ease}',
      '.dsh-dm-dot-on{background:var(--dsw-alias-state-success-primary,#10b981)}',
      '.dsh-dm-dot-executing{background:var(--dsw-alias-state-warning-primary,#f59e0b)}',
      '.dsh-dm-dot-reviewing{background:var(--dsw-alias-state-business-primary,#3b82f6)}',
      '.dsh-dm-role{color:var(--dsw-alias-label-caption);font-size:12px;flex:0 0 auto}',
      '.dsh-dm-model{display:block;min-width:0;max-width:128px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}',
      '.dsh-dm-chip-on .dsh-dm-model,.dsh-dm-chip:hover .dsh-dm-model{color:var(--dsw-alias-label-primary)}',
      '.dsh-dm-caret{color:var(--dsw-alias-label-caption);font-size:11px;flex:0 0 auto;margin-left:1px;transition:transform 120ms ease}',
      '.dsh-dm-caret-open{transform:rotate(180deg)}',
      '.dsh-dm-sep{width:1px;height:14px;background:var(--dsw-alias-border-l2);flex:0 0 auto;margin:0 2px}',
      /* Native MenuSurface card material */
      '.dsh-dm-popover{position:fixed;z-index:1120;box-sizing:border-box;display:flex;flex-direction:column;',
      'padding:4px;border:0;border-radius:var(--dsw-radius-lg,12px);',
      'background:var(--dsw-specific-menu,var(--dsw-menu-surface-fill,rgba(48,49,54,0.78)));',
      '-webkit-backdrop-filter:blur(28px) saturate(1.6);backdrop-filter:blur(28px) saturate(1.6);',
      '--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);',
      'color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;overflow:hidden;',
      '--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);',
      '--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);',
      'animation:dsh-dm-in 140ms cubic-bezier(.22,.61,.36,1)}',
      '@keyframes dsh-dm-in{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:translateY(0)}}',
      '.dsh-dm-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px 4px}',
      '.dsh-dm-title{font-size:12px;font-weight:500;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-dm-current{display:flex;align-items:center;gap:6px;min-width:0;padding:0 8px 6px;font-size:12px;line-height:18px}',
      '.dsh-dm-current-label{flex:0 0 auto;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-dm-current-value{display:flex;align-items:center;gap:5px;flex:1 1 auto;min-width:0;color:var(--dsw-alias-label-secondary)}',
      '.dsh-dm-current-model{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-dm-current-sep{flex:0 0 auto;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-dm-current-effort{flex:0 1 auto;min-width:0;max-width:50%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
      'padding:0 6px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover);',
      'color:var(--dsw-alias-label-primary);font-size:11px;line-height:18px;font-weight:500}',
      '.dsh-dm-search-wrap{padding:2px 4px 4px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.dsh-dm-search{box-sizing:border-box;width:100%;height:30px;padding:0 8px;border:0;outline:none;',
      'border-radius:var(--dsw-radius-md);background:transparent;',
      'color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:20px}',
      '.dsh-dm-search::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.dsh-dm-search:focus{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-dm-body{display:flex;min-height:140px;max-height:280px}',
      '.dsh-dm-models{flex:1 1 auto;min-width:0;overflow-y:auto;padding:4px 0}',
      '.dsh-dm-efforts{width:136px;flex:0 0 136px;overflow-y:auto;padding:4px 0 4px 4px;margin-left:4px;border-left:1px solid var(--dsw-alias-border-l1)}',
      '.dsh-dm-group-label{padding:6px 8px 2px;font-size:11px;font-weight:500;color:var(--dsw-alias-label-tertiary);',
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-dm-item{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;box-sizing:border-box;',
      'min-height:32px;padding:5px 8px;border:none;border-radius:var(--dsw-radius-md);background:transparent;text-align:left;',
      'color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:20px;cursor:pointer}',
      '@media (hover:hover){.dsh-dm-item:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-dm-item-active{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-dm-item-selected{color:var(--dsw-alias-label-primary);font-weight:500}',
      '.dsh-dm-item-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-dm-check-mark{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary));font-size:13px;flex:0 0 auto}',
      '.dsh-dm-badge{font-size:11px;color:var(--dsw-alias-label-tertiary);flex:0 0 auto}',
      '.dsh-dm-badge-pill{max-width:76px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 5px;',
      'border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover);line-height:16px}',
      '.dsh-dm-row-status{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;min-width:0}',
      '.dsh-dm-effort-caption{padding:0 8px 4px;font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary);',
      'display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere}',
      '.dsh-dm-empty{padding:24px 12px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:12px;display:flex;flex-direction:column;align-items:center;gap:8px}',
      '.dsh-dm-retry{padding:3px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);',
      'background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;cursor:pointer}',
      '@media (hover:hover){.dsh-dm-retry:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
      '.dsh-dm-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 8px 5px;margin-top:2px;',
      'border-top:1px solid var(--dsw-alias-border-l1);font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-dm-check{display:inline-flex;align-items:center;gap:6px;cursor:pointer;user-select:none}',
      '.dsh-dm-check input{margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}',
      '.dsh-dm-error{color:var(--dsw-alias-state-error-primary);font-size:11px;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '@media (prefers-reduced-motion:reduce){.dsh-dm-popover{animation:none}.dsh-dm-dot,.dsh-dm-caret{transition:none}}',
      /* Claude-styled Graphical Settings Panel */
      '.dsh-dm-panel{--dsh-dm-accent:var(--dsh-claude-accent,#d97757);--dsh-dm-accent-soft:rgba(217,119,87,0.14);--dsh-dm-accent-border:rgba(217,119,87,0.42);',
      'box-sizing:border-box;width:100%;max-width:920px;margin:0 auto;padding:28px 32px 48px;',
      'color:var(--dsw-alias-label-primary);font-size:13.5px;line-height:1.55}',
      '.dsh-dm-panel-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:20px}',
      '.dsh-dm-panel-title{margin:0;font-family:"Anthropic Serif Web Text","Anthropic Serif","Claude Style Noto Serif","Noto Serif SC",Georgia,serif;',
      'font-size:28px;font-weight:500;line-height:1.2;letter-spacing:-0.015em;color:var(--dsw-alias-label-primary)}',
      '.dsh-dm-panel-sub{margin:6px 0 0;font-size:13px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-dm-panel-badge{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;font-size:12px;',
      'border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,0.03));color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.dsh-dm-panel-badge-saved{border-color:var(--dsh-dm-accent-border);color:var(--dsh-dm-accent);background:var(--dsh-dm-accent-soft)}',
      '.dsh-dm-panel-badge-err{border-color:rgba(239,68,68,0.45);color:#ef4444;background:rgba(239,68,68,0.1)}',
      '.dsh-dm-tabs{display:inline-flex;align-items:center;gap:4px;padding:4px;margin-bottom:18px;border-radius:11px;',
      'background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,0.04));border:1px solid var(--dsw-alias-border-l1)}',
      '.dsh-dm-tab{padding:6px 14px;border:none;border-radius:8px;background:transparent;cursor:pointer;',
      'color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:13px;font-weight:500;transition:background 140ms ease,color 140ms ease}',
      '.dsh-dm-tab:hover{color:var(--dsw-alias-label-primary)}',
      '.dsh-dm-tab-active{background:var(--dsh-dm-accent-soft);color:var(--dsh-dm-accent);box-shadow:inset 0 0 0 1px var(--dsh-dm-accent-border)}',
      '.dsh-dm-intro{margin:0 0 14px;font-size:13px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-dm-card{margin-bottom:14px;padding:18px 20px;border-radius:14px;',
      'background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,0.025));border:1px solid var(--dsw-alias-border-l1);transition:border-color 140ms ease}',
      '.dsh-dm-card:hover{border-color:var(--dsw-alias-border-l2,var(--dsw-alias-border-l1))}',
      '.dsh-dm-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:12px}',
      '.dsh-dm-card-head-tight{margin-bottom:0;align-items:center}',
      '.dsh-dm-card-title{margin:0;font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.dsh-dm-card-desc{margin:3px 0 0;font-size:12.5px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-dm-role-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}',
      '.dsh-dm-role-grid-2{grid-template-columns:repeat(2,minmax(0,1fr))}',
      '@media (max-width:720px){.dsh-dm-panel{padding:20px 16px 36px}.dsh-dm-role-grid,.dsh-dm-role-grid-2{grid-template-columns:minmax(0,1fr)}}',
      '.dsh-dm-field{display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.dsh-dm-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}',
      '.dsh-dm-select,.dsh-dm-input{box-sizing:border-box;width:100%;height:36px;padding:0 11px;border-radius:9px;',
      'border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1));',
      'background:var(--dsw-alias-bg-base,rgba(0,0,0,0.18));color:var(--dsw-alias-label-primary);',
      'font-family:inherit;font-size:13px;outline:none;transition:border-color 140ms ease,box-shadow 140ms ease}',
      '.dsh-dm-select:focus,.dsh-dm-input:focus{border-color:var(--dsh-dm-accent);box-shadow:0 0 0 2px var(--dsh-dm-accent-soft)}',
      '.dsh-dm-select:disabled,.dsh-dm-input:disabled{opacity:0.55;cursor:not-allowed}',
      '.dsh-dm-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:34px;padding:0 13px;',
      'border-radius:9px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1));',
      'background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,0.04));color:var(--dsw-alias-label-primary);',
      'font-family:inherit;font-size:12.5px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background 140ms ease,border-color 140ms ease}',
      '.dsh-dm-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsh-dm-accent-border)}',
      '.dsh-dm-btn:disabled{opacity:0.5;cursor:not-allowed}',
      '.dsh-dm-btn-accent{background:var(--dsh-dm-accent);border-color:var(--dsh-dm-accent);color:#fff}',
      '.dsh-dm-btn-accent:hover:not(:disabled){opacity:0.92;background:var(--dsh-dm-accent)}',
      '.dsh-dm-btn-ghost{height:28px;padding:0 10px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-dm-preset-list{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px}',
      '.dsh-dm-preset-chip{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 12px;border-radius:999px;',
      'border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base,rgba(0,0,0,0.14));',
      'color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12.5px;font-weight:500;cursor:pointer}',
      '.dsh-dm-preset-chip-active{border-color:var(--dsh-dm-accent);background:var(--dsh-dm-accent-soft);color:var(--dsh-dm-accent)}',
      '.dsh-dm-preset-del{border:none;background:transparent;color:inherit;opacity:0.7;cursor:pointer;padding:0 2px;font-size:14px;line-height:1}',
      '.dsh-dm-preset-del:hover{opacity:1;color:#ef4444}',
      '.dsh-dm-inline-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.dsh-dm-inline-row .dsh-dm-input{flex:1 1 200px;max-width:260px;height:34px}',
      '.dsh-dm-switch{position:relative;flex:0 0 auto;width:44px;height:24px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1));',
      'background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,0.08));cursor:pointer;padding:0;transition:background 160ms ease,border-color 160ms ease}',
      '.dsh-dm-switch[data-on="1"]{background:var(--dsh-dm-accent);border-color:var(--dsh-dm-accent)}',
      '.dsh-dm-switch-knob{position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:#fff;',
      'box-shadow:0 1px 2px rgba(0,0,0,0.3);transition:transform 160ms cubic-bezier(.22,.61,.36,1)}',
      '.dsh-dm-switch[data-on="1"] .dsh-dm-switch-knob{transform:translateX(20px)}',
      '.dsh-dm-tool-chips{display:flex;flex-wrap:wrap;gap:7px;margin-bottom:12px}',
      '.dsh-dm-tool-chip{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border-radius:8px;',
      'border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base,rgba(0,0,0,0.14));',
      'color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;cursor:pointer}',
      '.dsh-dm-tool-chip-on{border-color:var(--dsh-dm-accent);background:var(--dsh-dm-accent-soft);color:var(--dsh-dm-accent)}',
      '.dsh-dm-tool-chip-risk.dsh-dm-tool-chip-on{border-color:#f59e0b;background:rgba(245,158,11,0.14);color:#f59e0b}',
      '.dsh-dm-warn{margin-top:10px;padding:8px 12px;border-radius:9px;font-size:12px;line-height:1.45;',
      'border:1px solid rgba(245,158,11,0.38);background:rgba(245,158,11,0.1);color:#f59e0b}',
      '.dsh-dm-num-presets{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:8px}',
      '.dsh-dm-panel-foot{margin-top:16px;padding:12px 16px;border-radius:11px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;',
      'background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,0.03));border:1px solid var(--dsw-alias-border-l1);',
      'font-size:12.5px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-dm-panel-foot strong{color:var(--dsw-alias-label-primary);font-weight:500}',
    ].join('\n');

    function installStyles(ctx) {
      ctx.effect(() => {
        if (typeof document === 'undefined') return undefined;
        const style = document.createElement('style');
        style.setAttribute('data-plugin', '@local/dual-model-orchestrator');
        style.textContent = CSS;
        document.head.append(style);
        return () => { style.remove(); };
      }, 'dual-model-orchestrator: stylesheet');
    }

    function formatShortModel(catalogValue, route, fallbackText) {
      if (!route || !route.provider || !route.model) return fallbackText;
      let label = route.model;
      if (catalogValue && Array.isArray(catalogValue.groups)) {
        const group = catalogValue.groups.find((g) => g.id === route.provider);
        const model = group && Array.isArray(group.models)
          ? group.models.find((m) => m.id === route.model)
          : undefined;
        if (model && model.name) label = model.name;
      }
      return route.reasoningEffort ? label + ' · ' + route.reasoningEffort : label;
    }

    function resolveCurrentDisplay(catalogValue, route, t) {
      if (!route) return null;
      const rawProvider = route.provider === undefined || route.provider === null ? '' : String(route.provider);
      const rawModel = route.model === undefined || route.model === null ? '' : String(route.model);
      let providerLabel = rawProvider;
      let modelLabel = rawModel;
      let modelObj = null;
      if (catalogValue && Array.isArray(catalogValue.groups)) {
        const group = catalogValue.groups.find((g) => g && g.id === route.provider);
        if (group) {
          providerLabel = group.name || group.id || rawProvider;
          const models = Array.isArray(group.models) ? group.models : [];
          const found = models.find((m) => m && m.id === route.model);
          if (found) {
            modelObj = found;
            modelLabel = found.name || found.id || rawModel;
          }
        }
      }
      const reasoning = modelObj && modelObj.reasoning && typeof modelObj.reasoning === 'object'
        ? modelObj.reasoning
        : null;
      const efforts = reasoning && Array.isArray(reasoning.efforts)
        ? reasoning.efforts.filter((eff) => eff && eff.id !== undefined && eff.id !== null)
        : [];
      let effortLabel = '';
      if (route.reasoningEffort) {
        const match = efforts.find((eff) => eff.id === route.reasoningEffort);
        effortLabel = match ? (match.name || match.id) : String(route.reasoningEffort);
      } else if (!modelObj || efforts.length > 0) {
        const defaultMatch = reasoning && reasoning.defaultEffort
          ? efforts.find((eff) => eff.id === reasoning.defaultEffort)
          : null;
        effortLabel = defaultMatch
          ? t('effort.defaultNamed', { name: defaultMatch.name || defaultMatch.id })
          : t('effort.default');
      }
      const baseLabel = providerLabel + ' · ' + modelLabel;
      return {
        baseLabel,
        effortLabel,
        hasEffort: effortLabel !== '',
        fullLabel: effortLabel !== '' ? baseLabel + ' · ' + effortLabel : baseLabel,
      };
    }

    function formatRouteArg(route) {
      return route.reasoningEffort
        ? route.provider + '/' + route.model + '@' + route.reasoningEffort
        : route.provider + '/' + route.model;
    }

    function routeKeyOf(route) {
      if (!route || !route.provider || !route.model) return '';
      return formatRouteArg(route);
    }

    function routesMatch(a, b) {
      return routeKeyOf(a) === routeKeyOf(b);
    }

    function plannerSelectionOf(catalogValue, projection) {
      if (projection !== undefined && projection !== null) {
        if (projection.next !== undefined && projection.next !== null) return projection.next;
        if (projection.lastUsed !== undefined && projection.lastUsed !== null) return projection.lastUsed;
      }
      return catalogValue === null ? null : catalogValue.default || null;
    }

    function normalizeCatalogPayload(val) {
      if (!val || typeof val !== 'object') return null;
      const groups = Array.isArray(val.groups) ? val.groups : [];
      if (groups.length === 0) return null;
      return { groups, default: val.default || null };
    }

    async function fetchCatalogFromAnySource(ctx) {
      // 1. Primary DSH 0.3.0-rc.4 RPC: ctx.remote.models.catalog()
      try {
        if (ctx.remote && ctx.remote.models && typeof ctx.remote.models.catalog === 'function') {
          const res = await ctx.remote.models.catalog();
          if (res && res.ok === true) {
            const norm = normalizeCatalogPayload(res.value);
            if (norm) return norm;
          }
        }
      } catch {}

      // 2. Fallback RPC for older builds: ctx.remote.session.modelCatalog()
      try {
        if (ctx.remote && ctx.remote.session && typeof ctx.remote.session.modelCatalog === 'function') {
          const res = await ctx.remote.session.modelCatalog();
          if (res && res.ok === true) {
            const norm = normalizeCatalogPayload(res.value);
            if (norm) return norm;
          }
        }
      } catch {}

      // 3. Host HTTP fallback route: GET /api/dual-orchestrator/models
      try {
        if (typeof fetch === 'function') {
          const res = await fetch(MODELS_ROUTE, { method: 'GET', cache: 'no-store' });
          if (res.ok) {
            const json = await res.json();
            if (json && json.ok === true) {
              const norm = normalizeCatalogPayload(json.value);
              if (norm) return norm;
            }
          }
        }
      } catch {}

      return null;
    }

    function createCatalogStore(ctx) {
      const listeners = new Set();
      let state = { value: null, status: 'idle', loadedAt: 0 };
      let inflight = null;
      let retries = 0;
      let retryTimer = 0;
      let disposed = false;

      const emit = () => {
        for (const fn of [...listeners]) {
          try { fn(); } catch {}
        }
      };

      const clearRetry = () => {
        if (retryTimer !== 0) {
          clearTimeout(retryTimer);
          retryTimer = 0;
        }
      };

      const scheduleRetry = () => {
        if (disposed || retryTimer !== 0 || retries >= CATALOG_MAX_RETRIES) return;
        retryTimer = setTimeout(() => {
          retryTimer = 0;
          retries += 1;
          void load(true);
        }, CATALOG_RETRY_MS);
      };

      const load = (force) => {
        const fresh = state.value !== null && Date.now() - state.loadedAt < CATALOG_TTL_MS;
        if (!force && fresh) return Promise.resolve(state.value);
        if (inflight !== null) return inflight;
        if (state.value === null) {
          state = { ...state, status: 'loading' };
          emit();
        }
        const op = fetchCatalogFromAnySource(ctx)
          .then((value) => {
            if (disposed) return null;
            if (value !== null) {
              retries = 0;
              clearRetry();
              state = { value, status: 'ready', loadedAt: Date.now() };
            } else {
              state = { ...state, status: state.value === null ? 'error' : 'ready' };
              scheduleRetry();
            }
            emit();
            return value;
          })
          .finally(() => { inflight = null; });
        inflight = op;
        return op;
      };

      return {
        get: () => state,
        load,
        reset: () => {
          inflight = null;
          retries = 0;
          clearRetry();
          state = { value: null, status: 'idle', loadedAt: 0 };
          emit();
        },
        subscribe: (fn) => {
          listeners.add(fn);
          return () => { listeners.delete(fn); };
        },
        dispose: () => {
          disposed = true;
          clearRetry();
          listeners.clear();
        },
      };
    }

    function createDefaultsStore() {
      const listeners = new Set();
      let state = {
        planner: null,
        configPlanner: null,
        effectiveDefaultPlanner: null,
        worker: null,
        configWorker: null,
        effectiveDefault: null,
        loaded: false,
      };
      let inflight = null;

      const emit = () => {
        for (const fn of [...listeners]) {
          try { fn(); } catch {}
        }
      };

      const load = () => {
        if (inflight !== null) return inflight;
        if (typeof fetch !== 'function') return Promise.resolve(state);
        const op = fetch(DEFAULTS_ROUTE, { method: 'GET', cache: 'no-store' })
          .then((res) => (res.ok ? res.json() : null))
          .then((json) => {
            if (json && json.ok === true && json.value) {
              state = {
                planner: json.value.planner || null,
                configPlanner: json.value.configPlanner || null,
                effectiveDefaultPlanner: json.value.effectiveDefaultPlanner || null,
                worker: json.value.worker || null,
                configWorker: json.value.configWorker || null,
                effectiveDefault: json.value.effectiveDefault || null,
                loaded: true,
              };
              emit();
            }
            return state;
          })
          .catch(() => state)
          .finally(() => { inflight = null; });
        inflight = op;
        return op;
      };

      const setLocalPlanner = (route) => {
        state = { ...state, planner: route, effectiveDefaultPlanner: route || state.configPlanner, loaded: true };
        emit();
      };

      const setLocal = (route) => {
        state = { ...state, worker: route, effectiveDefault: route || state.configWorker, loaded: true };
        emit();
      };

      return {
        get: () => state,
        load,
        setLocalPlanner,
        setLocal,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => { listeners.delete(fn); };
        },
        dispose: () => { listeners.clear(); },
      };
    }

    async function runCommand(ctx, sessionId, line) {
      if (!ctx.remote || !ctx.remote.commands || typeof ctx.remote.commands.execute !== 'function') {
        throw new Error('commands.execute unavailable');
      }
      const res = await ctx.remote.commands.execute(sessionId, line, []);
      if (res && res.ok === false) {
        const msg = res.error && res.error.message ? res.error.message : 'command rejected';
        throw new Error(msg);
      }
      if (res && res.ok === true && res.value && res.value.result && res.value.result.kind === 'error') {
        throw new Error(res.value.result.text || 'command error');
      }
    }

    async function selectPlannerModel(ctx, sessionId, route) {
      if (!ctx.remote || !ctx.remote.session || typeof ctx.remote.session.selectModel !== 'function') {
        throw new Error('session.selectModel unavailable');
      }
      const res = await ctx.remote.session.selectModel({
        sessionId,
        provider: route.provider,
        model: route.model,
        ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      });
      if (!res || res.ok !== true) {
        const err = res && res.error;
        throw new Error(err && err.message ? err.message : 'rejected');
      }
    }

    function ModelPopover(props) {
      const {
        title,
        catalogValue,
        catalogStatus,
        onRetryCatalog,
        currentRoute,
        anchorRef,
        onSelect,
        onClose,
        showDefaultToggle,
        saveAsDefault,
        onToggleDefault,
        saving,
        error,
        t,
      } = props;

      const panelRef = React.useRef(null);
      const searchRef = React.useRef(null);
      const [query, setQuery] = React.useState('');
      const [hovered, setHovered] = React.useState(() => (
        currentRoute ? { provider: currentRoute.provider, model: currentRoute.model } : null
      ));
      const [pos, setPos] = React.useState(null);

      const groups = React.useMemo(() => {
        const rawGroups = catalogValue && Array.isArray(catalogValue.groups) ? catalogValue.groups : [];
        const q = query.trim().toLowerCase();
        const out = [];
        for (const group of rawGroups) {
          const models = Array.isArray(group.models) ? group.models : [];
          const filtered = q === ''
            ? models
            : models.filter((m) => (
              (m.name && m.name.toLowerCase().includes(q))
              || (m.id && m.id.toLowerCase().includes(q))
              || (group.name && group.name.toLowerCase().includes(q))
              || (group.id && group.id.toLowerCase().includes(q))
            ));
          if (filtered.length > 0) out.push({ id: group.id, name: group.name || group.id, models: filtered });
        }
        return out;
      }, [catalogValue, query]);

      const activeModelObj = React.useMemo(() => {
        const target = hovered || (currentRoute ? { provider: currentRoute.provider, model: currentRoute.model } : null);
        if (!target) return null;
        for (const g of groups) {
          if (g.id !== target.provider) continue;
          const m = g.models.find((c) => c.id === target.model);
          if (m) return { provider: g.id, model: m };
        }
        return null;
      }, [groups, hovered, currentRoute]);

      const efforts = activeModelObj && activeModelObj.model.reasoning && Array.isArray(activeModelObj.model.reasoning.efforts)
        ? activeModelObj.model.reasoning.efforts
        : [];
      const hasEfforts = efforts.length >= 2;
      const currentDisplay = React.useMemo(
        () => resolveCurrentDisplay(catalogValue, currentRoute, t),
        [catalogValue, currentRoute, t],
      );
      const currentText = currentDisplay
        ? t('current.label') + ' ' + currentDisplay.fullLabel
        : t('current.label') + ' ' + t('current.unset');
      const activeCaption = React.useMemo(() => {
        if (!activeModelObj) return '';
        const activeGroup = groups.find((g) => g.id === activeModelObj.provider);
        const providerLabel = (activeGroup && activeGroup.name) || activeModelObj.provider;
        const modelLabel = activeModelObj.model.name || activeModelObj.model.id;
        return providerLabel + ' · ' + modelLabel;
      }, [activeModelObj, groups]);
      const isActiveSelected = Boolean(
        currentRoute
        && activeModelObj
        && currentRoute.provider === activeModelObj.provider
        && currentRoute.model === activeModelObj.model.id
      );
      const isDefaultSelected = isActiveSelected && !currentRoute.reasoningEffort;

      React.useEffect(() => {
        if (searchRef.current) searchRef.current.focus();
      }, []);

      React.useEffect(() => {
        const update = () => {
          const el = anchorRef.current;
          if (!el) return;
          const rect = el.getBoundingClientRect();
          const margin = 8;
          const desiredW = hasEfforts ? PANEL_WIDTH : PANEL_WIDTH_SINGLE;
          const width = Math.max(220, Math.min(desiredW, window.innerWidth - margin * 2));
          const left = Math.max(margin, Math.min(rect.right - width, window.innerWidth - width - margin));
          const panelH = panelRef.current ? panelRef.current.offsetHeight : PANEL_HEIGHT_GUESS;
          const wantedBottom = Math.max(margin, window.innerHeight - rect.top + margin);
          const maxBottom = Math.max(margin, window.innerHeight - panelH - margin);
          const bottom = Math.min(wantedBottom, maxBottom);
          setPos({ left, bottom, width });
        };
        update();
        window.addEventListener('resize', update);
        window.addEventListener('scroll', update, true);
        return () => {
          window.removeEventListener('resize', update);
          window.removeEventListener('scroll', update, true);
        };
      }, [anchorRef, hasEfforts, groups.length]);

      React.useEffect(() => {
        const onPointerDown = (event) => {
          const target = event.target;
          if (anchorRef.current && anchorRef.current.contains(target)) return;
          if (panelRef.current && panelRef.current.contains(target)) return;
          onClose();
        };
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return;
          event.stopPropagation();
          onClose();
          if (anchorRef.current) anchorRef.current.focus();
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true);
          document.removeEventListener('keydown', onKeyDown, true);
        };
      }, [anchorRef, onClose]);

      if (pos === null) return null;

      return createPortal(React.createElement('div', {
        ref: panelRef,
        className: 'dsh-dm-popover',
        role: 'dialog',
        'aria-label': title,
        style: { left: pos.left + 'px', bottom: pos.bottom + 'px', width: pos.width + 'px' },
      },
        React.createElement('div', { className: 'dsh-dm-head' },
          React.createElement('span', { className: 'dsh-dm-title' }, title),
          saving ? React.createElement('span', { className: 'dsh-dm-badge' }, t('state.saving')) : null,
        ),
        React.createElement('div', { className: 'dsh-dm-current', title: currentText },
          React.createElement('span', { className: 'dsh-dm-current-label' }, t('current.label')),
          React.createElement('span', { className: 'dsh-dm-current-value' },
            currentDisplay
              ? React.createElement(React.Fragment, null,
                React.createElement('span', { className: 'dsh-dm-current-model' }, currentDisplay.baseLabel),
                currentDisplay.hasEffort
                  ? React.createElement(React.Fragment, null,
                    React.createElement('span', { className: 'dsh-dm-current-sep', 'aria-hidden': 'true' }, '·'),
                    React.createElement('span', { className: 'dsh-dm-current-effort' }, currentDisplay.effortLabel),
                  )
                  : null,
              )
              : React.createElement('span', { className: 'dsh-dm-current-model' }, t('current.unset')),
          ),
        ),
        React.createElement('div', { className: 'dsh-dm-search-wrap' },
          React.createElement('input', {
            ref: searchRef,
            type: 'text',
            className: 'dsh-dm-search',
            placeholder: t('search.placeholder'),
            value: query,
            onChange: (e) => setQuery(e.target.value),
          }),
        ),
        React.createElement('div', { className: 'dsh-dm-body' },
          React.createElement('div', { className: 'dsh-dm-models' },
            groups.length === 0
              ? React.createElement('div', { className: 'dsh-dm-empty' },
                React.createElement('span', null,
                  catalogStatus === 'loading'
                    ? t('empty.loading')
                    : catalogValue ? t('empty.match') : t('empty.catalog')),
                (!catalogValue && catalogStatus !== 'loading')
                  ? React.createElement('button', {
                    type: 'button',
                    className: 'dsh-dm-retry',
                    onClick: onRetryCatalog,
                  }, t('retry'))
                  : null,
              )
              : groups.map((group) => React.createElement('div', { key: group.id },
                React.createElement('div', { className: 'dsh-dm-group-label' }, group.name),
                group.models.map((model) => {
                  const isSelected = currentRoute && currentRoute.provider === group.id && currentRoute.model === model.id;
                  const isHovered = hovered && hovered.provider === group.id && hovered.model === model.id;
                  const modelEfforts = model.reasoning && Array.isArray(model.reasoning.efforts)
                    ? model.reasoning.efforts
                    : [];
                  const cls = 'dsh-dm-item'
                    + (isHovered ? ' dsh-dm-item-active' : '')
                    + (isSelected ? ' dsh-dm-item-selected' : '');
                  return React.createElement('button', {
                    key: model.id,
                    type: 'button',
                    className: cls,
                    onMouseEnter: () => setHovered({ provider: group.id, model: model.id }),
                    onFocus: () => setHovered({ provider: group.id, model: model.id }),
                    onClick: () => {
                      const defaultEffort = model.reasoning && model.reasoning.defaultEffort
                        ? model.reasoning.defaultEffort
                        : undefined;
                      const pickedEffort = isSelected && currentRoute.reasoningEffort
                        ? currentRoute.reasoningEffort
                        : defaultEffort;
                      onSelect({
                        provider: group.id,
                        model: model.id,
                        ...(pickedEffort ? { reasoningEffort: pickedEffort } : {}),
                      });
                    },
                  },
                    React.createElement('span', { className: 'dsh-dm-item-label' }, model.name || model.id),
                    isSelected
                      ? React.createElement('span', { className: 'dsh-dm-row-status' },
                        currentDisplay && currentDisplay.hasEffort
                          ? React.createElement('span', { className: 'dsh-dm-badge dsh-dm-badge-pill' }, currentDisplay.effortLabel)
                          : null,
                        React.createElement('span', { className: 'dsh-dm-check-mark' }, '✓'),
                      )
                      : modelEfforts.length >= 2
                        ? React.createElement('span', { className: 'dsh-dm-badge' }, '›')
                        : null,
                  );
                }),
              )),
          ),
          hasEfforts ? React.createElement('div', { className: 'dsh-dm-efforts' },
            React.createElement('div', { className: 'dsh-dm-group-label' }, t('effort.heading')),
            React.createElement('div', { className: 'dsh-dm-effort-caption', title: activeCaption }, activeCaption),
            React.createElement('button', {
              type: 'button',
              className: 'dsh-dm-item' + (
                isDefaultSelected
                  ? ' dsh-dm-item-selected'
                  : ''
              ),
              onClick: () => onSelect({ provider: activeModelObj.provider, model: activeModelObj.model.id }),
            },
              React.createElement('span', { className: 'dsh-dm-item-label' }, t('effort.default')),
              isDefaultSelected ? React.createElement('span', { className: 'dsh-dm-check-mark' }, '✓') : null,
            ),
            efforts.map((eff) => {
              const isSelected = isActiveSelected && currentRoute.reasoningEffort === eff.id;
              return React.createElement('button', {
                key: eff.id,
                type: 'button',
                className: 'dsh-dm-item' + (isSelected ? ' dsh-dm-item-selected' : ''),
                onClick: () => onSelect({
                  provider: activeModelObj.provider,
                  model: activeModelObj.model.id,
                  reasoningEffort: eff.id,
                }),
              },
                React.createElement('span', { className: 'dsh-dm-item-label' }, eff.name || eff.id),
                isSelected ? React.createElement('span', { className: 'dsh-dm-check-mark' }, '✓') : null,
              );
            }),
          ) : null,
        ),
        (showDefaultToggle || error) ? React.createElement('div', { className: 'dsh-dm-foot' },
          showDefaultToggle ? React.createElement('label', { className: 'dsh-dm-check' },
            React.createElement('input', {
              type: 'checkbox',
              checked: Boolean(saveAsDefault),
              onChange: (e) => onToggleDefault(e.target.checked),
            }),
            React.createElement('span', null, t('default.checkbox')),
          ) : React.createElement('span', null),
          error ? React.createElement('p', { className: 'dsh-dm-error', role: 'alert' }, t('state.failed', { message: error })) : null,
        ) : null,
      ), document.body);
    }

    function createDualModelBar({ ctx, catalog, defaults, t }) {
      return function DualModelBar(props) {
        const sessionId = props.sessionId;
        const modelProjection = props.useProjection('modelSelection');
        const dualProjection = props.useProjection('dualModel');
        const addressedChild = props.useSession((snapshot) => snapshot.subagent !== null && snapshot.subagent !== undefined);
        const listedChild = props.useSessions((state) => {
          const summary = state.byId[sessionId];
          return summary !== undefined && summary.origin === 'subagent';
        });

        const [, bump] = React.useState(0);
        const rerender = React.useCallback(() => { bump((v) => v + 1); }, []);
        const [openMenu, setOpenMenu] = React.useState(null); // null | 'planner' | 'worker'
        const [savePlannerAsDefault, setSavePlannerAsDefault] = React.useState(false);
        const [saveAsDefault, setSaveAsDefault] = React.useState(false);
        const [saving, setSaving] = React.useState(false);
        const [error, setError] = React.useState(null);

        const plannerRef = React.useRef(null);
        const workerRef = React.useRef(null);
        const prevSessionIdRef = React.useRef(sessionId);
        const prevEnabledRef = React.useRef(false);
        const prevNativeKeyRef = React.useRef('');
        const pendingDualKeyRef = React.useRef('');
        const enforcedSessionKeyRef = React.useRef('');

        React.useEffect(() => catalog.subscribe(rerender), [catalog, rerender]);
        React.useEffect(() => defaults.subscribe(rerender), [defaults, rerender]);
        React.useEffect(() => ctx.locale.subscribe(rerender), [ctx.locale, rerender]);
        React.useEffect(() => {
          void catalog.load(false);
          void defaults.load();
        }, [catalog, defaults]);

        const catalogState = catalog.get();
        const catalogValue = catalogState.value;
        const defaultsState = defaults.get();
        const enabled = Boolean(dualProjection && dualProjection.enabled);
        const phase = enabled ? (dualProjection && dualProjection.phase ? dualProjection.phase : 'planning') : 'idle';
        const nativeModelRoute = plannerSelectionOf(catalogValue, modelProjection);
        const dualPlannerRoute = (dualProjection && dualProjection.planner)
          ? dualProjection.planner
          : defaultsState.effectiveDefaultPlanner;
        const plannerRoute = dualPlannerRoute || nativeModelRoute;
        const workerRoute = (dualProjection && dualProjection.worker)
          ? dualProjection.worker
          : defaultsState.effectiveDefault;

        const nativeKey = routeKeyOf(nativeModelRoute);
        const dualPlannerKey = routeKeyOf(dualPlannerRoute);

        // Two-way sync between dual-model planner and DSH/Claude-theme model selector.
        // Dual-model is primary on enable/resume; user changes from the theme pill sync back to `/dual planner`.
        React.useEffect(() => {
          if (addressedChild || listedChild) return;

          const sessionChanged = prevSessionIdRef.current !== sessionId;
          if (sessionChanged) {
            prevSessionIdRef.current = sessionId;
            prevEnabledRef.current = enabled;
            prevNativeKeyRef.current = nativeKey;
            pendingDualKeyRef.current = '';
            enforcedSessionKeyRef.current = '';
          }

          const wasEnabled = prevEnabledRef.current;
          const prevNativeKey = prevNativeKeyRef.current;
          prevEnabledRef.current = enabled;
          prevNativeKeyRef.current = nativeKey;

          if (!enabled) {
            enforcedSessionKeyRef.current = '';
            return;
          }

          // Clear pending echo guard once modelSelection catches up
          if (pendingDualKeyRef.current !== '' && nativeKey === pendingDualKeyRef.current) {
            pendingDualKeyRef.current = '';
            return;
          }

          // 1. On initial mount / session switch / enabling dual-model: dual-model planner is primary
          if (!wasEnabled || sessionChanged || prevNativeKey === '') {
            if (dualPlannerRoute && nativeKey !== dualPlannerKey) {
              const enforceToken = sessionId + '|' + dualPlannerKey;
              if (enforcedSessionKeyRef.current !== enforceToken) {
                enforcedSessionKeyRef.current = enforceToken;
                pendingDualKeyRef.current = dualPlannerKey;
                void selectPlannerModel(ctx, sessionId, dualPlannerRoute).catch(() => {
                  pendingDualKeyRef.current = '';
                });
              }
            }
            return;
          }

          // 2. While already in dual-model mode: user changed model via Claude-theme / native selector
          if (
            nativeModelRoute
            && nativeKey !== ''
            && nativeKey !== prevNativeKey
            && nativeKey !== pendingDualKeyRef.current
            && !routesMatch(nativeModelRoute, dualPlannerRoute)
            && !saving
          ) {
            const line = '/dual planner ' + formatRouteArg(nativeModelRoute);
            pendingDualKeyRef.current = nativeKey;
            void runCommand(ctx, sessionId, line)
              .catch(() => {
                // ignore background sync failure; keep UI usable
              })
              .finally(() => {
                if (pendingDualKeyRef.current === nativeKey) {
                  pendingDualKeyRef.current = '';
                }
              });
          }
        }, [
          addressedChild,
          listedChild,
          sessionId,
          enabled,
          nativeKey,
          dualPlannerKey,
          nativeModelRoute,
          dualPlannerRoute,
          saving,
          ctx,
        ]);

        if (addressedChild || listedChild) return null;

        const handleToggle = () => {
          if (saving) return;
          setError(null);
          setSaving(true);
          if (!enabled && dualPlannerKey !== '') {
            pendingDualKeyRef.current = dualPlannerKey;
          } else {
            pendingDualKeyRef.current = '';
            enforcedSessionKeyRef.current = '';
          }
          const line = enabled ? '/dual off' : '/dual on';
          runCommand(ctx, sessionId, line)
            .catch((err) => {
              pendingDualKeyRef.current = '';
              setError(err instanceof Error ? err.message : String(err));
            })
            .finally(() => { setSaving(false); });
        };

        const handleOpenMenu = (which) => {
          setError(null);
          if (openMenu === which) {
            setOpenMenu(null);
            return;
          }
          void catalog.load(false);
          void defaults.load();
          setOpenMenu(which);
        };

        const handlePickPlanner = (route) => {
          setSaving(true);
          setError(null);
          const pickedKey = routeKeyOf(route);
          pendingDualKeyRef.current = pickedKey;
          enforcedSessionKeyRef.current = sessionId + '|' + pickedKey;
          const line = '/dual planner ' + formatRouteArg(route) + (savePlannerAsDefault ? ' default' : '');
          runCommand(ctx, sessionId, line)
            .then(() => {
              if (savePlannerAsDefault) defaults.setLocalPlanner(route);
              setOpenMenu(null);
            })
            .catch((err) => {
              pendingDualKeyRef.current = '';
              setError(err instanceof Error ? err.message : String(err));
            })
            .finally(() => { setSaving(false); });
        };

        const handlePickWorker = (route) => {
          setSaving(true);
          setError(null);
          const line = '/dual worker ' + formatRouteArg(route) + (saveAsDefault ? ' default' : '');
          runCommand(ctx, sessionId, line)
            .then(() => {
              if (saveAsDefault) defaults.setLocal(route);
              setOpenMenu(null);
            })
            .catch((err) => { setError(err instanceof Error ? err.message : String(err)); })
            .finally(() => { setSaving(false); });
        };

        const phaseLabel = enabled && (phase === 'planning' || phase === 'executing' || phase === 'reviewing')
          ? t('phase.' + phase)
          : '';
        const dotClass = !enabled
          ? 'dsh-dm-dot'
          : phase === 'executing'
            ? 'dsh-dm-dot dsh-dm-dot-executing'
            : phase === 'reviewing'
              ? 'dsh-dm-dot dsh-dm-dot-reviewing'
              : 'dsh-dm-dot dsh-dm-dot-on';
        const toggleTitle = enabled
          ? (phaseLabel ? t('toggle.title.on') + ' · ' + phaseLabel : t('toggle.title.on'))
          : t('toggle.title.off');

        const toggleBtn = React.createElement('button', {
          type: 'button',
          className: enabled ? 'dsh-dm-chip dsh-dm-chip-on' : 'dsh-dm-chip',
          disabled: saving,
          title: toggleTitle,
          'aria-pressed': enabled ? 'true' : 'false',
          onClick: handleToggle,
        },
          React.createElement('span', { className: dotClass, 'aria-hidden': 'true' }),
          React.createElement('span', null, t('toggle.label')),
        );

        if (!enabled) {
          return React.createElement('div', { className: 'dsh-dm-group' }, toggleBtn);
        }

        const plannerLabel = formatShortModel(catalogValue, plannerRoute, t('planner.unset'));
        const workerLabel = formatShortModel(catalogValue, workerRoute, t('worker.unset'));

        const plannerBtn = React.createElement('button', {
          ref: plannerRef,
          type: 'button',
          className: 'dsh-dm-chip',
          'aria-haspopup': 'dialog',
          'aria-expanded': openMenu === 'planner' ? 'true' : 'false',
          'aria-label': t('planner.prefix') + ': ' + plannerLabel,
          title: t('planner.title') + ' · ' + plannerLabel,
          onClick: () => handleOpenMenu('planner'),
        },
          React.createElement('span', null, t('planner.prefix')),
          React.createElement('span', { className: openMenu === 'planner' ? 'dsh-dm-caret dsh-dm-caret-open' : 'dsh-dm-caret', 'aria-hidden': 'true' }, '▾'),
        );

        const workerBtn = React.createElement('button', {
          ref: workerRef,
          type: 'button',
          className: 'dsh-dm-chip',
          'aria-haspopup': 'dialog',
          'aria-expanded': openMenu === 'worker' ? 'true' : 'false',
          'aria-label': t('worker.prefix') + ': ' + workerLabel,
          title: t('worker.title') + ' · ' + workerLabel,
          onClick: () => handleOpenMenu('worker'),
        },
          React.createElement('span', null, t('worker.prefix')),
          React.createElement('span', { className: openMenu === 'worker' ? 'dsh-dm-caret dsh-dm-caret-open' : 'dsh-dm-caret', 'aria-hidden': 'true' }, '▾'),
        );

        return React.createElement('div', { className: 'dsh-dm-group dsh-dm-group-enabled' },
          toggleBtn,
          React.createElement('span', { className: 'dsh-dm-sep', 'aria-hidden': 'true' }),
          plannerBtn,
          workerBtn,
          openMenu === 'planner' ? React.createElement(ModelPopover, {
            title: t('planner.title'),
            catalogValue,
            catalogStatus: catalogState.status,
            onRetryCatalog: () => { void catalog.load(true); },
            currentRoute: plannerRoute,
            anchorRef: plannerRef,
            onSelect: handlePickPlanner,
            onClose: () => setOpenMenu(null),
            showDefaultToggle: true,
            saveAsDefault: savePlannerAsDefault,
            onToggleDefault: setSavePlannerAsDefault,
            saving,
            error,
            t,
          }) : null,
          openMenu === 'worker' ? React.createElement(ModelPopover, {
            title: t('worker.title'),
            catalogValue,
            catalogStatus: catalogState.status,
            onRetryCatalog: () => { void catalog.load(true); },
            currentRoute: workerRoute,
            anchorRef: workerRef,
            onSelect: handlePickWorker,
            onClose: () => setOpenMenu(null),
            showDefaultToggle: true,
            saveAsDefault,
            onToggleDefault: setSaveAsDefault,
            saving,
            error,
            t,
          }) : null,
        );
      };
    }

    function createSettingsStore(defaultsStore) {
      const listeners = new Set();
      let state = {
        value: null,
        status: 'idle', // idle | loading | ready | saving | error
        error: '',
        savedFlash: false,
      };
      let inflight = null;
      let flashTimer = 0;

      const emit = () => {
        for (const fn of [...listeners]) {
          try { fn(); } catch {}
        }
      };

      const syncDefaults = (val) => {
        if (!defaultsStore || !val) return;
        if (Object.prototype.hasOwnProperty.call(val, 'planner')) {
          defaultsStore.setLocalPlanner(val.planner || null);
        }
        if (Object.prototype.hasOwnProperty.call(val, 'worker')) {
          defaultsStore.setLocal(val.worker || null);
        }
      };

      const load = () => {
        if (inflight !== null) return inflight;
        if (typeof fetch !== 'function') return Promise.resolve(state.value);
        state = { ...state, status: state.value ? state.status : 'loading', error: '' };
        emit();
        const op = fetch(SETTINGS_ROUTE, { method: 'GET', cache: 'no-store' })
          .then((res) => res.json())
          .then((json) => {
            if (json && json.ok === true && json.value) {
              state = { value: json.value, status: 'ready', error: '', savedFlash: false };
              syncDefaults(json.value);
            } else {
              state = {
                ...state,
                status: 'error',
                error: (json && json.error && json.error.message) || 'Failed to load settings',
              };
            }
            emit();
            return state.value;
          })
          .catch((err) => {
            state = { ...state, status: 'error', error: err instanceof Error ? err.message : String(err) };
            emit();
            return null;
          })
          .finally(() => { inflight = null; });
        inflight = op;
        return op;
      };

      const update = (patch) => {
        if (typeof fetch !== 'function') return Promise.resolve(null);
        state = { ...state, status: 'saving', error: '', savedFlash: false };
        emit();
        return fetch(SETTINGS_ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        })
          .then((res) => res.json())
          .then((json) => {
            if (json && json.ok === true && json.value) {
              state = { value: json.value, status: 'ready', error: '', savedFlash: true };
              syncDefaults(json.value);
              if (flashTimer) clearTimeout(flashTimer);
              flashTimer = setTimeout(() => {
                flashTimer = 0;
                state = { ...state, savedFlash: false };
                emit();
              }, 1800);
            } else {
              state = {
                ...state,
                status: 'error',
                error: (json && json.error && json.error.message) || 'Save rejected',
              };
            }
            emit();
            return state.value;
          })
          .catch((err) => {
            state = { ...state, status: 'error', error: err instanceof Error ? err.message : String(err) };
            emit();
            return null;
          });
      };

      return {
        get: () => state,
        load,
        update,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => { listeners.delete(fn); };
        },
        dispose: () => {
          if (flashTimer) clearTimeout(flashTimer);
          listeners.clear();
        },
      };
    }

    function DualPanelIcon() {
      return React.createElement('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': 'true',
      },
        React.createElement('circle', { cx: 4, cy: 4.5, r: 2, stroke: 'currentColor', strokeWidth: 1.4 }),
        React.createElement('circle', { cx: 12, cy: 11.5, r: 2, stroke: 'currentColor', strokeWidth: 1.4 }),
        React.createElement('path', { d: 'M6 4.5H10C11.1 4.5 12 5.4 12 6.5V9.5', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
        React.createElement('path', { d: 'M10 11.5H6C4.9 11.5 4 10.6 4 9.5V6.5', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeOpacity: 0.6 }),
      );
    }

    function RoleSelectCard(props) {
      const {
        title,
        desc,
        route,
        catalogValue,
        showEffort,
        disabled,
        onChange,
        t,
      } = props;

      const groups = catalogValue && Array.isArray(catalogValue.groups) ? catalogValue.groups : [];
      const selectedProvider = route && route.provider ? route.provider : '';
      const selectedModel = route && route.model ? route.model : '';
      const selectedEffort = route && route.reasoningEffort ? route.reasoningEffort : '';
      const activeGroup = groups.find((g) => g.id === selectedProvider) || null;
      const models = activeGroup && Array.isArray(activeGroup.models) ? activeGroup.models : [];
      const activeModel = models.find((m) => m.id === selectedModel) || null;
      const efforts = showEffort && activeModel && activeModel.reasoning && Array.isArray(activeModel.reasoning.efforts)
        ? activeModel.reasoning.efforts
        : [];

      const handleProviderChange = (e) => {
        const provider = e.target.value;
        if (!provider) {
          onChange(null);
          return;
        }
        const g = groups.find((item) => item.id === provider);
        const firstModel = g && Array.isArray(g.models) && g.models.length > 0 ? g.models[0].id : '';
        if (firstModel) onChange({ provider, model: firstModel });
      };

      const handleModelChange = (e) => {
        const model = e.target.value;
        if (!selectedProvider || !model) return;
        onChange({ provider: selectedProvider, model });
      };

      const handleEffortChange = (e) => {
        if (!selectedProvider || !selectedModel) return;
        const effort = e.target.value;
        onChange(effort ? { provider: selectedProvider, model: selectedModel, reasoningEffort: effort } : { provider: selectedProvider, model: selectedModel });
      };

      return React.createElement('section', { className: 'dsh-dm-card' },
        React.createElement('div', { className: 'dsh-dm-card-head' },
          React.createElement('div', null,
            React.createElement('h3', { className: 'dsh-dm-card-title' }, title),
            React.createElement('p', { className: 'dsh-dm-card-desc' }, desc),
          ),
          route ? React.createElement('button', {
            type: 'button',
            className: 'dsh-dm-btn dsh-dm-btn-ghost',
            disabled,
            onClick: () => onChange(null),
          }, t('panel.field.clear')) : null,
        ),
        React.createElement('div', { className: showEffort ? 'dsh-dm-role-grid' : 'dsh-dm-role-grid dsh-dm-role-grid-2' },
          React.createElement('label', { className: 'dsh-dm-field' },
            React.createElement('span', { className: 'dsh-dm-label' }, t('panel.field.provider')),
            React.createElement('select', {
              className: 'dsh-dm-select',
              value: selectedProvider,
              disabled,
              onChange: handleProviderChange,
            },
              React.createElement('option', { value: '' }, t('panel.field.selectProvider')),
              groups.map((g) => React.createElement('option', { key: g.id, value: g.id }, g.name || g.id)),
              selectedProvider && !activeGroup
                ? React.createElement('option', { value: selectedProvider }, selectedProvider)
                : null,
            ),
          ),
          React.createElement('label', { className: 'dsh-dm-field' },
            React.createElement('span', { className: 'dsh-dm-label' }, t('panel.field.model')),
            React.createElement('select', {
              className: 'dsh-dm-select',
              value: selectedModel,
              disabled: disabled || !selectedProvider,
              onChange: handleModelChange,
            },
              React.createElement('option', { value: '' }, t('panel.field.selectModel')),
              models.map((m) => React.createElement('option', { key: m.id, value: m.id }, m.name || m.id)),
              selectedModel && !activeModel
                ? React.createElement('option', { value: selectedModel }, selectedModel)
                : null,
            ),
          ),
          showEffort ? React.createElement('label', { className: 'dsh-dm-field' },
            React.createElement('span', { className: 'dsh-dm-label' }, t('panel.field.effort')),
            React.createElement('select', {
              className: 'dsh-dm-select',
              value: selectedEffort,
              disabled: disabled || !selectedModel || efforts.length === 0,
              onChange: handleEffortChange,
            },
              React.createElement('option', { value: '' }, t('panel.field.effortDefault')),
              efforts.map((eff) => React.createElement('option', { key: eff.id, value: eff.id }, eff.name || eff.id)),
              selectedEffort && !efforts.some((eff) => eff.id === selectedEffort)
                ? React.createElement('option', { value: selectedEffort }, selectedEffort)
                : null,
            ),
          ) : null,
        ),
      );
    }

    function createDualOrchestratorPanel({ ctx, catalog, settings, t }) {
      return function DualOrchestratorPanel() {
        const [, bump] = React.useState(0);
        const rerender = React.useCallback(() => { bump((v) => v + 1); }, []);
        const [tab, setTab] = React.useState('models'); // models | loop | guard
        const [presetDraft, setPresetDraft] = React.useState('');
        const [presetErr, setPresetErr] = React.useState('');
        const [toolDraft, setToolDraft] = React.useState('');
        const [timeoutDraft, setTimeoutDraft] = React.useState('');
        const [budgetDraft, setBudgetDraft] = React.useState('');

        React.useEffect(() => catalog.subscribe(rerender), [catalog, rerender]);
        React.useEffect(() => settings.subscribe(rerender), [settings, rerender]);
        React.useEffect(() => ctx.locale.subscribe(rerender), [ctx.locale, rerender]);
        React.useEffect(() => {
          void catalog.load(false);
          void settings.load();
        }, [catalog, settings]);

        const st = settings.get();
        const cfg = st.value;
        const catalogValue = catalog.get().value;

        React.useEffect(() => {
          if (cfg) {
            setTimeoutDraft(String(cfg.workerTimeoutSec ?? 900));
            setBudgetDraft(String(cfg.maxWorkersPerTurn ?? 8));
          }
        }, [cfg && cfg.workerTimeoutSec, cfg && cfg.maxWorkersPerTurn]);

        const writable = Boolean(cfg && cfg.writable);
        const busy = st.status === 'saving' || st.status === 'loading';
        const locked = !cfg || !writable || st.status === 'saving';

        const statusBadge = st.status === 'saving'
          ? React.createElement('span', { className: 'dsh-dm-panel-badge' }, t('panel.status.saving'))
          : st.status === 'error'
            ? React.createElement('span', { className: 'dsh-dm-panel-badge dsh-dm-panel-badge-err', title: st.error }, st.error)
            : st.savedFlash
              ? React.createElement('span', { className: 'dsh-dm-panel-badge dsh-dm-panel-badge-saved' }, '✓ ' + t('panel.status.saved'))
              : (cfg && !writable)
                ? React.createElement('span', { className: 'dsh-dm-panel-badge' }, t('panel.status.readonly'))
                : null;

        const presets = (cfg && cfg.presets && typeof cfg.presets === 'object') ? cfg.presets : {};
        const presetNames = Object.keys(presets).sort();
        const activePreset = (cfg && cfg.activePreset) || 'default';
        const allowedTools = (cfg && Array.isArray(cfg.plannerAllowedTools)) ? cfg.plannerAllowedTools : [];
        const defaultDenied = (cfg && Array.isArray(cfg.defaultDeniedTools)) ? cfg.defaultDeniedTools : [];
        const allToolChips = Array.from(new Set([...defaultDenied, ...allowedTools])).sort();
        const riskedAllowed = allowedTools.filter((name) => HIGH_RISK_TOOLS.has(name));

        const handleSavePreset = () => {
          const clean = presetDraft.trim().toLowerCase();
          if (!PRESET_NAME_RE.test(clean) || clean === 'default') {
            setPresetErr(t('panel.presets.invalid'));
            return;
          }
          setPresetErr('');
          setPresetDraft('');
          void settings.update({
            savePreset: {
              name: clean,
              planner: cfg.planner || null,
              worker: cfg.worker || null,
              fallback: cfg.fallback || null,
            },
          });
        };

        const handleCommitTimeout = () => {
          const num = Number(timeoutDraft);
          if (!Number.isFinite(num)) {
            if (cfg) setTimeoutDraft(String(cfg.workerTimeoutSec));
            return;
          }
          const clamped = Math.min(7200, Math.max(10, Math.round(num)));
          setTimeoutDraft(String(clamped));
          if (cfg && clamped !== cfg.workerTimeoutSec) void settings.update({ workerTimeoutSec: clamped });
        };

        const handleCommitBudget = () => {
          const num = Number(budgetDraft);
          if (!Number.isFinite(num)) {
            if (cfg) setBudgetDraft(String(cfg.maxWorkersPerTurn));
            return;
          }
          const clamped = Math.min(32, Math.max(1, Math.round(num)));
          setBudgetDraft(String(clamped));
          if (cfg && clamped !== cfg.maxWorkersPerTurn) void settings.update({ maxWorkersPerTurn: clamped });
        };

        const toggleAllowedTool = (toolName) => {
          const next = allowedTools.includes(toolName)
            ? allowedTools.filter((x) => x !== toolName)
            : [...allowedTools, toolName];
          void settings.update({ plannerAllowedTools: next });
        };

        const handleAddTool = () => {
          const clean = toolDraft.trim();
          if (!clean) return;
          setToolDraft('');
          if (!allowedTools.includes(clean)) {
            void settings.update({ plannerAllowedTools: [...allowedTools, clean] });
          }
        };

        const effectivePlannerText = cfg && cfg.effectiveDefaultPlanner
          ? formatRouteArg(cfg.effectiveDefaultPlanner)
          : t('panel.footer.unset');
        const effectiveWorkerText = cfg && cfg.effectiveDefaultWorker
          ? formatRouteArg(cfg.effectiveDefaultWorker)
          : t('panel.footer.unset');

        return React.createElement('div', { className: 'dsh-dm-panel' },
          React.createElement('header', { className: 'dsh-dm-panel-head' },
            React.createElement('div', null,
              React.createElement('h1', { className: 'dsh-dm-panel-title' }, t('panel.title')),
              React.createElement('p', { className: 'dsh-dm-panel-sub' }, t('panel.subtitle')),
            ),
            statusBadge,
          ),
          React.createElement('nav', { className: 'dsh-dm-tabs', role: 'tablist' },
            ['models', 'loop', 'guard'].map((key) => React.createElement('button', {
              key,
              type: 'button',
              role: 'tab',
              'aria-selected': tab === key ? 'true' : 'false',
              className: tab === key ? 'dsh-dm-tab dsh-dm-tab-active' : 'dsh-dm-tab',
              onClick: () => setTab(key),
            }, t('panel.tab.' + key))),
          ),
          !cfg ? React.createElement('section', { className: 'dsh-dm-card' },
            React.createElement('div', { className: 'dsh-dm-inline-row' },
              React.createElement('span', null, st.status === 'error' ? st.error : t('panel.status.loading')),
              st.status === 'error' ? React.createElement('button', {
                type: 'button',
                className: 'dsh-dm-btn',
                onClick: () => { void settings.load(); },
              }, t('retry')) : null,
            ),
          ) : null,
          cfg && tab === 'models' ? React.createElement(React.Fragment, null,
            React.createElement('p', { className: 'dsh-dm-intro' }, t('panel.models.intro')),
            React.createElement('section', { className: 'dsh-dm-card' },
              React.createElement('div', { className: 'dsh-dm-card-head' },
                React.createElement('h3', { className: 'dsh-dm-card-title' }, t('panel.presets.title')),
              ),
              React.createElement('div', { className: 'dsh-dm-preset-list' },
                React.createElement('button', {
                  type: 'button',
                  className: activePreset === 'default' ? 'dsh-dm-preset-chip dsh-dm-preset-chip-active' : 'dsh-dm-preset-chip',
                  disabled: locked,
                  onClick: () => { void settings.update({ selectPreset: 'default' }); },
                }, t('panel.presets.default')),
                presetNames.map((name) => React.createElement('span', {
                  key: name,
                  className: activePreset === name ? 'dsh-dm-preset-chip dsh-dm-preset-chip-active' : 'dsh-dm-preset-chip',
                },
                  React.createElement('button', {
                    type: 'button',
                    style: { border: 'none', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer', padding: 0 },
                    disabled: locked,
                    onClick: () => { void settings.update({ selectPreset: name }); },
                  }, name),
                  React.createElement('button', {
                    type: 'button',
                    className: 'dsh-dm-preset-del',
                    'aria-label': t('panel.presets.delete') + ' ' + name,
                    disabled: locked,
                    onClick: () => { void settings.update({ deletePreset: name }); },
                  }, '×'),
                )),
              ),
              React.createElement('div', { className: 'dsh-dm-inline-row' },
                React.createElement('input', {
                  type: 'text',
                  className: 'dsh-dm-input',
                  value: presetDraft,
                  placeholder: t('panel.presets.placeholder'),
                  disabled: locked,
                  onChange: (e) => { setPresetDraft(e.target.value); setPresetErr(''); },
                  onKeyDown: (e) => { if (e.key === 'Enter') handleSavePreset(); },
                }),
                React.createElement('button', {
                  type: 'button',
                  className: 'dsh-dm-btn dsh-dm-btn-accent',
                  disabled: locked || presetDraft.trim() === '',
                  onClick: handleSavePreset,
                }, t('panel.presets.create')),
              ),
              presetErr ? React.createElement('p', { className: 'dsh-dm-warn', role: 'alert' }, presetErr) : null,
            ),
            React.createElement(RoleSelectCard, {
              title: t('panel.role.planner'),
              desc: t('panel.role.plannerDesc'),
              route: cfg.planner,
              catalogValue,
              showEffort: true,
              disabled: locked,
              onChange: (route) => { void settings.update({ planner: route }); },
              t,
            }),
            React.createElement(RoleSelectCard, {
              title: t('panel.role.worker'),
              desc: t('panel.role.workerDesc'),
              route: cfg.worker,
              catalogValue,
              showEffort: true,
              disabled: locked,
              onChange: (route) => { void settings.update({ worker: route }); },
              t,
            }),
            React.createElement(RoleSelectCard, {
              title: t('panel.role.fallback'),
              desc: t('panel.role.fallbackDesc'),
              route: cfg.fallback,
              catalogValue,
              showEffort: false,
              disabled: locked,
              onChange: (route) => { void settings.update({ fallback: route }); },
              t,
            }),
          ) : null,
          cfg && tab === 'loop' ? React.createElement(React.Fragment, null,
            React.createElement('section', { className: 'dsh-dm-card' },
              React.createElement('h3', { className: 'dsh-dm-card-title' }, t('panel.loop.protocolTitle')),
              React.createElement('p', { className: 'dsh-dm-card-desc' }, t('panel.loop.protocolDesc')),
            ),
            React.createElement('section', { className: 'dsh-dm-card' },
              React.createElement('div', { className: 'dsh-dm-role-grid dsh-dm-role-grid-2' },
                React.createElement('div', { className: 'dsh-dm-field' },
                  React.createElement('span', { className: 'dsh-dm-label' }, t('panel.loop.timeoutTitle')),
                  React.createElement('input', {
                    type: 'number',
                    min: 10,
                    max: 7200,
                    className: 'dsh-dm-input',
                    value: timeoutDraft,
                    disabled: locked,
                    onChange: (e) => setTimeoutDraft(e.target.value),
                    onBlur: handleCommitTimeout,
                    onKeyDown: (e) => { if (e.key === 'Enter') handleCommitTimeout(); },
                  }),
                  React.createElement('span', { className: 'dsh-dm-card-desc' }, t('panel.loop.timeoutDesc')),
                  React.createElement('div', { className: 'dsh-dm-num-presets' },
                    [300, 900, 1800, 3600].map((sec) => React.createElement('button', {
                      key: sec,
                      type: 'button',
                      className: cfg.workerTimeoutSec === sec ? 'dsh-dm-preset-chip dsh-dm-preset-chip-active' : 'dsh-dm-preset-chip',
                      disabled: locked,
                      onClick: () => { void settings.update({ workerTimeoutSec: sec }); },
                    }, sec + 's')),
                  ),
                ),
                React.createElement('div', { className: 'dsh-dm-field' },
                  React.createElement('span', { className: 'dsh-dm-label' }, t('panel.loop.budgetTitle')),
                  React.createElement('input', {
                    type: 'number',
                    min: 1,
                    max: 32,
                    className: 'dsh-dm-input',
                    value: budgetDraft,
                    disabled: locked,
                    onChange: (e) => setBudgetDraft(e.target.value),
                    onBlur: handleCommitBudget,
                    onKeyDown: (e) => { if (e.key === 'Enter') handleCommitBudget(); },
                  }),
                  React.createElement('span', { className: 'dsh-dm-card-desc' }, t('panel.loop.budgetDesc')),
                  React.createElement('div', { className: 'dsh-dm-num-presets' },
                    [4, 8, 12, 16].map((cnt) => React.createElement('button', {
                      key: cnt,
                      type: 'button',
                      className: cfg.maxWorkersPerTurn === cnt ? 'dsh-dm-preset-chip dsh-dm-preset-chip-active' : 'dsh-dm-preset-chip',
                      disabled: locked,
                      onClick: () => { void settings.update({ maxWorkersPerTurn: cnt }); },
                    }, String(cnt))),
                  ),
                ),
              ),
            ),
          ) : null,
          cfg && tab === 'guard' ? React.createElement(React.Fragment, null,
            React.createElement('section', { className: 'dsh-dm-card' },
              React.createElement('div', { className: 'dsh-dm-card-head dsh-dm-card-head-tight' },
                React.createElement('div', null,
                  React.createElement('h3', { className: 'dsh-dm-card-title' }, t('panel.guard.toggleTitle')),
                  React.createElement('p', { className: 'dsh-dm-card-desc' }, t('panel.guard.toggleDesc')),
                ),
                React.createElement('button', {
                  type: 'button',
                  role: 'switch',
                  className: 'dsh-dm-switch',
                  'data-on': cfg.plannerReadOnly ? '1' : '0',
                  'aria-checked': cfg.plannerReadOnly ? 'true' : 'false',
                  'aria-label': t('panel.guard.toggleTitle'),
                  disabled: locked,
                  onClick: () => { void settings.update({ plannerReadOnly: !cfg.plannerReadOnly }); },
                }, React.createElement('span', { className: 'dsh-dm-switch-knob' })),
              ),
            ),
            React.createElement('section', { className: 'dsh-dm-card' },
              React.createElement('div', { className: 'dsh-dm-card-head' },
                React.createElement('div', null,
                  React.createElement('h3', { className: 'dsh-dm-card-title' }, t('panel.guard.allowedTitle')),
                  React.createElement('p', { className: 'dsh-dm-card-desc' }, t('panel.guard.allowedDesc')),
                ),
              ),
              React.createElement('div', { className: 'dsh-dm-tool-chips' },
                allToolChips.map((toolName) => {
                  const isOn = allowedTools.includes(toolName);
                  const isRisk = HIGH_RISK_TOOLS.has(toolName);
                  const cls = 'dsh-dm-tool-chip'
                    + (isOn ? ' dsh-dm-tool-chip-on' : '')
                    + (isRisk ? ' dsh-dm-tool-chip-risk' : '');
                  return React.createElement('button', {
                    key: toolName,
                    type: 'button',
                    className: cls,
                    'aria-pressed': isOn ? 'true' : 'false',
                    disabled: locked,
                    onClick: () => toggleAllowedTool(toolName),
                  }, toolName);
                }),
              ),
              React.createElement('div', { className: 'dsh-dm-inline-row' },
                React.createElement('input', {
                  type: 'text',
                  className: 'dsh-dm-input',
                  value: toolDraft,
                  placeholder: t('panel.guard.addPlaceholder'),
                  disabled: locked,
                  onChange: (e) => setToolDraft(e.target.value),
                  onKeyDown: (e) => { if (e.key === 'Enter') handleAddTool(); },
                }),
                React.createElement('button', {
                  type: 'button',
                  className: 'dsh-dm-btn',
                  disabled: locked || toolDraft.trim() === '',
                  onClick: handleAddTool,
                }, t('panel.guard.addBtn')),
              ),
              riskedAllowed.length > 0
                ? React.createElement('div', { className: 'dsh-dm-warn', role: 'alert' },
                  t('panel.guard.riskWarn', { tools: riskedAllowed.join(', ') }),
                )
                : null,
            ),
          ) : null,
          cfg ? React.createElement('footer', { className: 'dsh-dm-panel-foot' },
            React.createElement('span', null,
              t('panel.footer.effective') + ': ',
              React.createElement('strong', null, effectivePlannerText + ' → ' + effectiveWorkerText),
            ),
            React.createElement('span', null,
              t('panel.footer.preset') + ': ',
              React.createElement('strong', null, activePreset),
            ),
          ) : null,
          busy ? null : null,
        );
      };
    }

    const inject = ['slots', 'locale', 'remote', 'remote:session', 'remote:commands'];

    function apply(ctx) {
      const catalog = createCatalogStore(ctx);
      const defaults = createDefaultsStore();
      const settings = createSettingsStore(defaults);
      const t = ctx.locale.bind(NS);
      installStyles(ctx);
      ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'dual-model-orchestrator: dictionaries');
      ctx.effect(() => () => {
        catalog.dispose();
        defaults.dispose();
        settings.dispose();
      }, 'dual-model-orchestrator: stores');
      ctx.on('connection/reset', () => {
        catalog.reset();
        void catalog.load(false);
        void defaults.load();
        void settings.load();
      });
      void catalog.load(false);
      void defaults.load();

      const Bar = createDualModelBar({ ctx, catalog, defaults, t });
      ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
        name: 'conversation.input.right',
        id: 'dual-model-orchestrator',
        order: -1,
      }, Bar));

      const Panel = createDualOrchestratorPanel({ ctx, catalog, settings, t });
      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 21,
        label: () => ctx.locale.bind(NS)('panel.label'),
        locale: NS,
      }, DualPanelIcon)), 'dual-model-orchestrator: sidebar entry');

      ctx.effect(() => ctx.slots.inject('main', function* () {
        yield ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
        }, Panel);
      }), 'dual-model-orchestrator: settings panel');
    }

    return { inject, apply };
  },
});
