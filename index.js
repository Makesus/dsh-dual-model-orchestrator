/**
 * Dual-model orchestrator (planner + worker dispatch) — Host half.
 *
 * The session's selected model stays the planner. When dual-model mode is
 * enabled for a root session, effectful/write/command/delegation tools are
 * denied by a synchronous `ctx.tools.guard()` so the planner stays read-only
 * and delegates self-contained briefs to a chosen worker model via
 * `dispatch_worker`, which starts an isolated `spawn` subagent with
 * `agentOptions = workerRoute`.
 *
 * All per-session state is folded purely from standard committed
 * `command/run` + `command/done` and `tool/result` events through
 * `ctx.sessionProjections`, keeping resume, fork, and replay exact with zero
 * custom session event types.
 *
 * A global default worker route can be persisted via `/dual default <route>`
 * or the composer popover's "Set as default for new sessions" checkbox into
 * `$DSH_HOME/dual-model-orchestrator/defaults.json`.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const name = 'dual-model-orchestrator'
export const inject = ['commands', 'sessionProjections', 'subagents', 'tools', 'systemPrompt']

const PLUGIN_LABEL = 'dual-model-orchestrator'
const PROJECTION_KEY = 'dualModel'
const COMMAND_NAME = 'dual'
const TOOL_NAME = 'dispatch_worker'
const DEFAULTS_ROUTE = '/api/dual-orchestrator/defaults'
const MODELS_ROUTE = '/api/dual-orchestrator/models'

const DEFAULT_DENIED_PLANNER_TOOLS = Object.freeze([
  'apply_patch',
  'bash',
  'cua_run_code',
  'edit',
  'edit_file',
  'plugin_manager',
  'pwsh',
  'run_code',
  'run_command',
  'schedule_create',
  'schedule_edit',
  'send_message',
  'str_replace_editor',
  'subagent',
  'subagent_fork',
  'workflow',
  'write',
  'write_file',
])

const DEFAULT_CONFIG = Object.freeze({
  planner: null,
  worker: null,
  plannerReadOnly: true,
  plannerAllowedTools: Object.freeze([]),
  workerTimeoutSec: 900,
  maxWorkersPerTurn: 8,
  defaultsFile: '',
})

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function integerOr(value, fallback, min, max) {
  if (!Number.isSafeInteger(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function clip(text, max) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (max <= 0) return ''
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

function defaultDefaultsFile() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, 'dual-model-orchestrator', 'defaults.json')
}

/**
 * Parse a route string (`provider/model` or `provider/model@effort`) or object
 * `{ provider, model, reasoningEffort? }`. Returns `null` when invalid.
 */
export function parseRouteSpec(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    const slash = trimmed.indexOf('/')
    if (slash <= 0 || slash === trimmed.length - 1) return null
    const provider = trimmed.slice(0, slash).trim()
    const rest = trimmed.slice(slash + 1).trim()
    if (!provider || !rest) return null
    const at = rest.indexOf('@')
    let model = rest
    let reasoningEffort
    if (at >= 0) {
      model = rest.slice(0, at).trim()
      reasoningEffort = nonEmptyString(rest.slice(at + 1))
      if (!model) return null
    }
    return reasoningEffort ? { provider, model, reasoningEffort } : { provider, model }
  }
  if (!isRecord(value)) return null
  const provider = nonEmptyString(value.provider)
  const model = nonEmptyString(value.model)
  if (!provider || !model) return null
  const reasoningEffort = nonEmptyString(value.reasoningEffort ?? value.effort)
  return reasoningEffort ? { provider, model, reasoningEffort } : { provider, model }
}

/** Format a route object back into `provider/model[@effort]`. */
export function formatRoute(route) {
  if (!route) return '(未设置)'
  return route.reasoningEffort
    ? `${route.provider}/${route.model}@${route.reasoningEffort}`
    : `${route.provider}/${route.model}`
}

function routesEqual(a, b) {
  if (a === b) return true
  if (!a || !b) return false
  return a.provider === b.provider
    && a.model === b.model
    && (a.reasoningEffort ?? '') === (b.reasoningEffort ?? '')
}

/** Normalize raw plugin configuration defensively. */
export function normalizeConfig(raw) {
  const input = isRecord(raw) ? raw : {}
  const planner = parseRouteSpec(input.planner)
  const worker = parseRouteSpec(input.worker)
  const plannerAllowedTools = Array.isArray(input.plannerAllowedTools)
    ? [...new Set(input.plannerAllowedTools.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim()))]
    : []
  let defaultsFile = defaultDefaultsFile()
  if (input.defaultsFile === false || input.defaultsFile === '') defaultsFile = ''
  else if (typeof input.defaultsFile === 'string') defaultsFile = resolve(input.defaultsFile.trim())
  return {
    planner,
    worker,
    plannerReadOnly: typeof input.plannerReadOnly === 'boolean' ? input.plannerReadOnly : DEFAULT_CONFIG.plannerReadOnly,
    plannerAllowedTools,
    workerTimeoutSec: integerOr(input.workerTimeoutSec, DEFAULT_CONFIG.workerTimeoutSec, 10, 7200),
    maxWorkersPerTurn: integerOr(input.maxWorkersPerTurn, DEFAULT_CONFIG.maxWorkersPerTurn, 1, 32),
    defaultsFile,
  }
}

/**
 * Parse `/dual` command arguments into a structured intent.
 * Pure helper shared by the command handler and the session projection fold.
 */
export function parseDualCommand(rawArgs) {
  const text = typeof rawArgs === 'string' ? rawArgs.trim() : ''
  if (text === '' || text === 'status') return { action: 'status' }
  const tokens = text.split(/\s+/).filter(Boolean)
  const sub = tokens[0].toLowerCase()

  if (sub === 'on') {
    if (tokens.length === 1) return { action: 'on', worker: null, saveDefault: false }
    const route = parseRouteSpec(tokens[1])
    if (!route) return { action: 'invalid', message: `无法解析工作模型路由：${tokens[1]}` }
    const saveDefault = tokens[2]?.toLowerCase() === 'default' || tokens[2]?.toLowerCase() === '--default'
    return { action: 'on', worker: route, saveDefault }
  }

  if (sub === 'off') return { action: 'off' }

  if (sub === 'planner') {
    if (tokens.length < 2) return { action: 'invalid', message: '用法：/dual planner <provider/model[@effort]> [default] 或 /dual planner reset' }
    if (tokens[1].toLowerCase() === 'reset' || tokens[1].toLowerCase() === 'default') {
      return { action: 'planner_reset' }
    }
    const route = parseRouteSpec(tokens[1])
    if (!route) return { action: 'invalid', message: `无法解析规划模型路由：${tokens[1]}` }
    const saveDefault = tokens[2]?.toLowerCase() === 'default' || tokens[2]?.toLowerCase() === '--default'
    return { action: 'planner', planner: route, saveDefault }
  }

  if (sub === 'worker') {
    if (tokens.length < 2) return { action: 'invalid', message: '用法：/dual worker <provider/model[@effort]> [default] 或 /dual worker reset' }
    if (tokens[1].toLowerCase() === 'reset' || tokens[1].toLowerCase() === 'default') {
      return { action: 'worker_reset' }
    }
    const route = parseRouteSpec(tokens[1])
    if (!route) return { action: 'invalid', message: `无法解析工作模型路由：${tokens[1]}` }
    const saveDefault = tokens[2]?.toLowerCase() === 'default' || tokens[2]?.toLowerCase() === '--default'
    return { action: 'worker', worker: route, saveDefault }
  }

  if (sub === 'default-planner') {
    if (tokens.length < 2) return { action: 'invalid', message: '用法：/dual default-planner <provider/model[@effort]|reset>' }
    if (tokens[1].toLowerCase() === 'reset' || tokens[1].toLowerCase() === 'clear') {
      return { action: 'default_planner_reset' }
    }
    const route = parseRouteSpec(tokens[1])
    if (!route) return { action: 'invalid', message: `无法解析默认规划模型路由：${tokens[1]}` }
    return { action: 'default_planner', planner: route }
  }

  if (sub === 'default') {
    if (tokens.length < 2) return { action: 'invalid', message: '用法：/dual default <provider/model[@effort]|reset>' }
    if (tokens[1].toLowerCase() === 'reset' || tokens[1].toLowerCase() === 'clear') {
      return { action: 'default_reset' }
    }
    const route = parseRouteSpec(tokens[1])
    if (!route) return { action: 'invalid', message: `无法解析默认工作模型路由：${tokens[1]}` }
    return { action: 'default', worker: route }
  }

  return {
    action: 'invalid',
    message: '用法：/dual <on [route] | off | planner <route|reset> [default] | worker <route|reset> [default] | default <route|reset> | default-planner <route|reset> | status>',
  }
}

function makeRouteValidator() {
  return {
    parse(value) {
      if (value === null) return null
      const route = parseRouteSpec(value)
      if (!route || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Invalid dualModel route')
      }
      return route
    },
    safeParse(value) {
      try {
        return { success: true, data: this.parse(value) }
      } catch (error) {
        return { success: false, error }
      }
    },
  }
}

const routeValidator = makeRouteValidator()

const dualModelStateSchema = {
  parse(value) {
    if (!isRecord(value)) throw new Error('dualModel state must be an object')
    if (typeof value.enabled !== 'boolean') throw new Error('dualModel.enabled must be boolean')
    const planner = routeValidator.parse(value.planner ?? null)
    const worker = routeValidator.parse(value.worker ?? null)
    const dispatchCount = Number.isSafeInteger(value.dispatchCount) && value.dispatchCount >= 0
      ? value.dispatchCount
      : 0
    const running = value.running === null || value.running === undefined
      ? null
      : isRecord(value.running) && typeof value.running.commandId === 'string' && typeof value.running.args === 'string'
        ? { commandId: value.running.commandId, args: value.running.args }
        : null
    return { enabled: value.enabled, planner, worker, dispatchCount, running }
  },
  safeParse(value) {
    try {
      return { success: true, data: this.parse(value) }
    } catch (error) {
      return { success: false, error }
    }
  },
}

const dualModelViewSchema = {
  parse(value) {
    if (!isRecord(value)) throw new Error('dualModel view must be an object')
    if (typeof value.enabled !== 'boolean') throw new Error('dualModel.view.enabled must be boolean')
    const planner = routeValidator.parse(value.planner ?? null)
    const worker = routeValidator.parse(value.worker ?? null)
    const dispatchCount = Number.isSafeInteger(value.dispatchCount) && value.dispatchCount >= 0
      ? value.dispatchCount
      : 0
    return { enabled: value.enabled, planner, worker, dispatchCount }
  },
  safeParse(value) {
    try {
      return { success: true, data: this.parse(value) }
    } catch (error) {
      return { success: false, error }
    }
  },
}

/** Pure projection reducer for `dualModel`. */
export function applyDualModelProjection(state, event) {
  if (!event || typeof event !== 'object') return state
  if (event.type === 'command/run' && event.data?.name === COMMAND_NAME) {
    if (typeof event.data.commandId !== 'string' || typeof event.data.args !== 'string') return state
    return {
      ...state,
      running: { commandId: event.data.commandId, args: event.data.args },
    }
  }
  if (event.type === 'command/done' && state.running !== null && event.data?.commandId === state.running.commandId) {
    const args = state.running.args
    if (event.data.kind !== 'success') {
      return { ...state, running: null }
    }
    const parsed = parseDualCommand(args)
    if (parsed.action === 'on') {
      const nextWorker = parsed.worker !== null ? parsed.worker : state.worker
      return { enabled: true, planner: state.planner ?? null, worker: nextWorker, dispatchCount: state.dispatchCount, running: null }
    }
    if (parsed.action === 'off') {
      return { enabled: false, planner: state.planner ?? null, worker: state.worker, dispatchCount: state.dispatchCount, running: null }
    }
    if (parsed.action === 'planner') {
      return { enabled: state.enabled, planner: parsed.planner, worker: state.worker, dispatchCount: state.dispatchCount, running: null }
    }
    if (parsed.action === 'planner_reset') {
      return { enabled: state.enabled, planner: null, worker: state.worker, dispatchCount: state.dispatchCount, running: null }
    }
    if (parsed.action === 'worker') {
      return { enabled: state.enabled, planner: state.planner ?? null, worker: parsed.worker, dispatchCount: state.dispatchCount, running: null }
    }
    if (parsed.action === 'worker_reset') {
      return { enabled: state.enabled, planner: state.planner ?? null, worker: null, dispatchCount: state.dispatchCount, running: null }
    }
    return { ...state, running: null }
  }
  if (event.type === 'tool/call' && event.data?.name === TOOL_NAME) {
    return { ...state, dispatchCount: state.dispatchCount + 1 }
  }
  return state
}

export const dualModelProjectionDefinition = {
  key: PROJECTION_KEY,
  stateVersion: 2,
  stateSchema: dualModelStateSchema,
  init: () => ({ enabled: false, planner: null, worker: null, dispatchCount: 0, running: null }),
  apply: applyDualModelProjection,
  wire: {
    viewSchema: dualModelViewSchema,
    view: (state) => ({
      enabled: state.enabled,
      planner: state.planner ?? null,
      worker: state.worker,
      dispatchCount: state.dispatchCount,
    }),
  },
}

/** Build a self-contained worker brief from structured dispatch_worker args. */
export function buildWorkerBrief(args) {
  const sections = [
    'You are the WORKER agent executing a delegated task from a read-only PLANNER.',
    'You have the full toolset. Execute the task thoroughly, verify your work with real command/file checks, and report concrete evidence (paths, outputs, failures).',
    'Do not ask the planner to do edits or run commands for you. If something blocks you, state the exact blocker and what you already tried.',
    '',
    '=== TASK ===',
    String(args.task ?? '').trim(),
  ]
  if (Array.isArray(args.files) && args.files.length > 0) {
    const cleaned = args.files.filter(f => typeof f === 'string' && f.trim() !== '').map(f => `- ${f.trim()}`)
    if (cleaned.length > 0) {
      sections.push('', '=== RELEVANT FILES ===', cleaned.join('\n'))
    }
  }
  if (typeof args.acceptance === 'string' && args.acceptance.trim() !== '') {
    sections.push('', '=== ACCEPTANCE CRITERIA ===', args.acceptance.trim())
  }
  return sections.join('\n')
}

function contentBlocksText(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block?.type === 'image') parts.push('[image omitted]')
    else if (block?.type === 'file') parts.push(`[file: ${block.attachment?.name ?? 'unnamed'}]`)
  }
  return parts.join('\n').trim()
}

function readDefaultsFile(filePath) {
  if (!filePath) return { planner: null, worker: null, baseModels: {} }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!isRecord(raw)) return { planner: null, worker: null, baseModels: {} }
    const baseModels = {}
    if (isRecord(raw.baseModels)) {
      for (const [sid, val] of Object.entries(raw.baseModels)) {
        const parsed = parseRouteSpec(val)
        if (parsed) baseModels[sid] = parsed
      }
    }
    return {
      planner: parseRouteSpec(raw.planner),
      worker: parseRouteSpec(raw.worker),
      baseModels,
    }
  } catch {
    return { planner: null, worker: null, baseModels: {} }
  }
}

function writeDefaultsFile(filePath, data) {
  if (!filePath) return false
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return true
}

function isRootAgent(agent) {
  if (!agent?.session) return false
  const origin = agent.session.header?.origin
  return origin === undefined || origin === null
}

function lastUserSeqOf(session) {
  let lastSeq
  try {
    for (const event of session.snapshotEvents()) {
      if (event.type === 'user/message' && event.data?.source?.kind === 'user') lastSeq = event.seq
    }
  } catch {}
  return String(lastSeq ?? 'none')
}

function createTimeoutRace(timeoutMs, onTimeout) {
  let timer
  const promise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { onTimeout() } catch {}
      reject(new Error(`工作模型执行超时（${Math.round(timeoutMs / 1000)} 秒）`))
    }, timeoutMs)
  })
  return {
    promise,
    clear: () => { if (timer !== undefined) clearTimeout(timer) },
  }
}

const PLANNER_GUIDANCE_TEXT = [
  'DUAL-MODEL ORCHESTRATOR',
  `This session may enable dual-model mode via /dual on (or the composer toggle).`,
  `When dual-model mode is ENABLED, you are the read-only PLANNER: file-writing, command-execution, and generic subagent tools are blocked by guard. Investigate with read-only tools, design the plan, and call \`${TOOL_NAME}\` with a self-contained brief (task, relevant files, and acceptance criteria) to delegate execution to the user-selected worker model.`,
  `Review the worker's returned output and evidence carefully. If criteria are not met, dispatch a targeted follow-up brief. Never claim completion without evidence from the worker report.`,
  `When dual-model mode is DISABLED, work normally as a single model and do not call \`${TOOL_NAME}\`.`,
].join('\n')

const DISPATCH_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['childId', 'worker', 'stopReason', 'output'],
  properties: {
    childId: { type: 'string' },
    worker: { type: 'string' },
    stopReason: { type: 'string' },
    diagnostic: { type: 'string' },
    output: { type: 'string' },
    isError: { type: 'boolean' },
  },
  additionalProperties: false,
}

const DISPATCH_PARAMETERS_SCHEMA = {
  type: 'object',
  required: ['task'],
  properties: {
    task: {
      type: 'string',
      description: 'Self-contained instructions for the worker model. Include exact context, constraints, and expected outputs because the worker starts with a clean session.',
    },
    title: {
      type: 'string',
      description: 'Short label for this worker task (shown in the subagent catalog).',
    },
    files: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional list of relevant file paths to inspect or modify.',
    },
    acceptance: {
      type: 'string',
      description: 'Concrete acceptance criteria and verification commands the worker must run before reporting back.',
    },
  },
  additionalProperties: false,
}

/** Host entry point. */
export async function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const logger = ctx.logger
  const logInfo = (msg) => { try { logger?.info?.(`${PLUGIN_LABEL}: ${msg}`) } catch {} }
  const logWarn = (msg) => { try { logger?.warn?.(`${PLUGIN_LABEL}: ${msg}`) } catch {} }

  const loadedDefaults = readDefaultsFile(config.defaultsFile)
  let savedDefaultPlanner = loadedDefaults.planner
  let savedDefaultWorker = loadedDefaults.worker
  const savedBaseModels = loadedDefaults.baseModels || {}
  const turnDispatchState = new WeakMap()
  const deniedSet = new Set(DEFAULT_DENIED_PLANNER_TOOLS)
  for (const allowed of config.plannerAllowedTools) deniedSet.delete(allowed)

  const projectionHandle = await ctx.sessionProjections.register(dualModelProjectionDefinition)

  function getSessionState(session) {
    try {
      const snap = ctx.sessionProjections.getProjections(session, [PROJECTION_KEY])
      const view = snap?.values?.[PROJECTION_KEY]
      if (isRecord(view) && typeof view.enabled === 'boolean') {
        return {
          enabled: view.enabled,
          planner: parseRouteSpec(view.planner),
          worker: parseRouteSpec(view.worker),
          dispatchCount: Number.isSafeInteger(view.dispatchCount) ? view.dispatchCount : 0,
        }
      }
    } catch {}
    return { enabled: false, planner: null, worker: null, dispatchCount: 0 }
  }

  function effectiveDefaultPlanner() {
    return savedDefaultPlanner ?? config.planner
  }

  function effectiveDefaultWorker() {
    return savedDefaultWorker ?? config.worker
  }

  function effectivePlannerOf(sessionState) {
    return sessionState.planner ?? effectiveDefaultPlanner()
  }

  function effectiveWorkerOf(sessionState) {
    return sessionState.worker ?? effectiveDefaultWorker()
  }

  function persistDefaults() {
    if (!config.defaultsFile) return true
    try {
      writeDefaultsFile(config.defaultsFile, {
        planner: savedDefaultPlanner,
        worker: savedDefaultWorker,
        baseModels: savedBaseModels,
      })
      return true
    } catch (error) {
      logWarn(`could not write defaults file ${config.defaultsFile}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  function setSavedDefaultPlanner(route) {
    savedDefaultPlanner = route
    return persistDefaults()
  }

  function setSavedDefaultWorker(route) {
    savedDefaultWorker = route
    return persistDefaults()
  }

  function selectAgentModelSafe(agent, route) {
    if (!route || typeof agent?.model?.select !== 'function') return false
    try {
      agent.model.select({
        provider: route.provider,
        model: route.model,
        ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      })
      return true
    } catch (error) {
      logWarn(`failed to switch agent model to ${formatRoute(route)}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  function currentAgentModelSafe(agent) {
    try {
      if (typeof agent?.model?.current === 'function') {
        const cur = agent.model.current()
        return parseRouteSpec(cur)
      }
    } catch {}
    return null
  }

  async function validateRoute(route) {
    const llm = ctx.get?.('llm')
    if (!llm || typeof llm.listModels !== 'function') return { ok: true }
    try {
      const models = await llm.listModels(route.provider)
      if (Array.isArray(models) && models.length > 0) {
        const matched = models.find(item => item.id === route.model)
        if (!matched) {
          return { ok: false, message: `服务商 "${route.provider}" 的模型列表中未找到 "${route.model}"。` }
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      logWarn(`route validation skipped for ${formatRoute(route)}: ${msg}`)
    }
    return { ok: true }
  }

  function statusSummary(session) {
    const st = getSessionState(session)
    const effectivePlanner = effectivePlannerOf(st)
    const effectiveWorker = effectiveWorkerOf(st)
    const pSource = st.planner ? '会话指定' : savedDefaultPlanner ? '新会话默认' : config.planner ? '插件配置' : '沿用 DSH 模型'
    const wSource = st.worker ? '会话指定' : savedDefaultWorker ? '新会话默认' : config.worker ? '插件配置' : '未设置'
    return [
      `双模型模式：${st.enabled ? '已开启（规划只读）' : '已关闭'}`,
      `当前规划模型：${formatRoute(effectivePlanner)}（来源：${pSource}）`,
      `当前工作模型：${formatRoute(effectiveWorker)}（来源：${wSource}）`,
      `默认规划模型：${formatRoute(effectiveDefaultPlanner())}`,
      `默认工作模型：${formatRoute(effectiveDefaultWorker())}`,
      `本会话已派工：${st.dispatchCount} 次`,
    ].join('\n')
  }

  ctx.effect(function* () {
    // Keep handle alive for fiber lifetime
    yield () => { try { projectionHandle?.dispose?.() } catch {} }

    // 1. `/dual` command
    const stopCommand = ctx.commands.register({
      name: COMMAND_NAME,
      description: '控制双模型编排（规划模型 + 工作模型派工）：on / off / planner / worker / default / status',
      input: { hint: 'on [route] | off | planner <route|reset> [default] | worker <route|reset> [default] | default <route|reset> | status' },
      handler: async ({ agent, rawInput }) => {
        if (!isRootAgent(agent)) {
          return { kind: 'error', text: '双模型编排仅支持在根会话中切换，子代理会话不可修改。' }
        }
        const parsed = parseDualCommand(rawInput)
        if (parsed.action === 'invalid') {
          return { kind: 'error', text: parsed.message }
        }
        if (parsed.action === 'status') {
          return { kind: 'success', text: statusSummary(agent.session) }
        }
        if (parsed.action === 'off') {
          const sid = String(agent.session.id ?? '')
          const base = sid ? savedBaseModels[sid] : null
          if (base) {
            selectAgentModelSafe(agent, base)
            delete savedBaseModels[sid]
            persistDefaults()
          }
          return {
            kind: 'success',
            text: `已关闭双模型编排，当前会话恢复普通单模型模式${base ? `（已还原为 ${formatRoute(base)}）` : ''}。`,
          }
        }
        if (parsed.action === 'planner_reset') {
          const st = getSessionState(agent.session)
          const fallback = effectiveDefaultPlanner()
          if (st.enabled && fallback) selectAgentModelSafe(agent, fallback)
          return {
            kind: 'success',
            text: `已清除当前会话的规划模型覆盖，回退使用默认规划模型：${formatRoute(fallback)}。`,
          }
        }
        if (parsed.action === 'worker_reset') {
          return {
            kind: 'success',
            text: `已清除当前会话的工作模型覆盖，将回退使用默认工作模型：${formatRoute(effectiveDefaultWorker())}。`,
          }
        }
        if (parsed.action === 'default_planner_reset') {
          setSavedDefaultPlanner(null)
          return {
            kind: 'success',
            text: `已清除保存的新会话默认规划模型，回退到插件配置：${formatRoute(config.planner)}。`,
          }
        }
        if (parsed.action === 'default_reset') {
          setSavedDefaultWorker(null)
          return {
            kind: 'success',
            text: `已清除保存的新会话默认工作模型，回退到插件配置：${formatRoute(config.worker)}。`,
          }
        }
        if (parsed.action === 'default_planner') {
          const check = await validateRoute(parsed.planner)
          if (!check.ok) return { kind: 'error', text: check.message }
          setSavedDefaultPlanner(parsed.planner)
          return { kind: 'success', text: `已将新会话默认规划模型设为：${formatRoute(parsed.planner)}。` }
        }
        if (parsed.action === 'default') {
          const check = await validateRoute(parsed.worker)
          if (!check.ok) return { kind: 'error', text: check.message }
          setSavedDefaultWorker(parsed.worker)
          return { kind: 'success', text: `已将新会话默认工作模型设为：${formatRoute(parsed.worker)}。` }
        }
        if (parsed.action === 'planner') {
          const check = await validateRoute(parsed.planner)
          if (!check.ok) return { kind: 'error', text: check.message }
          const saved = parsed.saveDefault ? setSavedDefaultPlanner(parsed.planner) : false
          const st = getSessionState(agent.session)
          if (st.enabled) {
            const sid = String(agent.session.id ?? '')
            if (sid && !savedBaseModels[sid]) {
              const cur = currentAgentModelSafe(agent)
              if (cur && !routesEqual(cur, parsed.planner)) {
                savedBaseModels[sid] = cur
                persistDefaults()
              }
            }
            selectAgentModelSafe(agent, parsed.planner)
          }
          return {
            kind: 'success',
            text: `已设置当前会话规划模型：${formatRoute(parsed.planner)}${parsed.saveDefault ? (saved ? '（同时已保存为新会话默认）' : '（保存默认失败，仅本次会话生效）') : ''}。`,
          }
        }
        if (parsed.action === 'worker') {
          const check = await validateRoute(parsed.worker)
          if (!check.ok) return { kind: 'error', text: check.message }
          const saved = parsed.saveDefault ? setSavedDefaultWorker(parsed.worker) : false
          return {
            kind: 'success',
            text: `已设置当前会话工作模型：${formatRoute(parsed.worker)}${parsed.saveDefault ? (saved ? '（同时已保存为新会话默认）' : '（保存默认失败，仅本次会话生效）') : ''}。`,
          }
        }
        if (parsed.action === 'on') {
          if (parsed.worker) {
            const check = await validateRoute(parsed.worker)
            if (!check.ok) return { kind: 'error', text: check.message }
            if (parsed.saveDefault) setSavedDefaultWorker(parsed.worker)
          }
          const st = getSessionState(agent.session)
          const planner = effectivePlannerOf(st)
          if (planner) {
            const sid = String(agent.session.id ?? '')
            if (sid && !savedBaseModels[sid]) {
              const cur = currentAgentModelSafe(agent)
              if (cur && !routesEqual(cur, planner)) {
                savedBaseModels[sid] = cur
                persistDefaults()
              }
            }
            selectAgentModelSafe(agent, planner)
          }
          const effective = parsed.worker ?? effectiveWorkerOf(st)
          const pHint = planner ? `规划模型：${formatRoute(planner)}。` : '规划模型沿用当前 DSH 模型，可在「规划」中选择独立模型。'
          const wHint = effective
            ? `工作模型：${formatRoute(effective)}。`
            : '尚未设置工作模型，请在输入框右侧「工作」选择框中选择。'
          return {
            kind: 'success',
            text: `已开启双模型编排（规划模型只读，通过 ${TOOL_NAME} 派工）。${pHint}${wHint}`,
          }
        }
        return { kind: 'error', text: '未知的 /dual 子命令。' }
      },
    })
    yield stopCommand

    // 2. Read-only planner guard (synchronous, order-independent)
    const stopGuard = ctx.tools.guard((exec) => {
      const agent = exec?.agent
      if (!agent || !isRootAgent(agent)) return undefined
      const st = getSessionState(agent.session)
      if (exec.name === TOOL_NAME) {
        if (!st.enabled) {
          return '双模型编排当前未开启。请直接使用常规工具完成任务，或提醒用户开启「双模型」开关。'
        }
        return undefined
      }
      if (!st.enabled || !config.plannerReadOnly) return undefined
      if (deniedSet.has(exec.name)) {
        return `[双模型只读护栏] 当前处于规划模型模式，禁止直接调用 "${exec.name}"。请将需要修改文件、运行命令或测试的工作整理为自包含简报，调用 ${TOOL_NAME} 交给工作模型执行。`
      }
      return undefined
    })
    yield stopGuard

    // 3. `dispatch_worker` tool
    const stopTool = ctx.tools.register({
      name: TOOL_NAME,
      description: 'Dispatch a self-contained execution task to the user-selected worker model subagent (with the full toolset). Use only when dual-model mode is enabled; the planner stays read-only and reviews the returned result.',
      parameters: DISPATCH_PARAMETERS_SCHEMA,
      host: 'independent',
      output: {
        schema: DISPATCH_OUTPUT_SCHEMA,
        render: (_args, value) => {
          const lines = [
            `Worker: ${value.worker} (session: ${value.childId})`,
            `Stop reason: ${value.stopReason}`,
          ]
          if (value.diagnostic) lines.push(`Diagnostic: ${value.diagnostic}`)
          lines.push('', value.output || '(no output)')
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      execute: async (args, exec) => {
        const agent = exec.agent
        if (!agent || !isRootAgent(agent)) {
          throw new Error(`${TOOL_NAME} 仅可由根规划会话调用。`)
        }
        const st = getSessionState(agent.session)
        if (!st.enabled) {
          throw new Error('双模型编排当前未开启，无法调用 dispatch_worker。')
        }
        const worker = effectiveWorkerOf(st)
        if (!worker) {
          throw new Error('尚未选择工作模型。请用户在输入框右侧「工作」选择框中指定工作模型，或执行 /dual worker <provider/model>。')
        }

        // Per-turn dispatch budget
        const turnKey = lastUserSeqOf(agent.session)
        let budget = turnDispatchState.get(agent.session)
        if (!budget || budget.turnKey !== turnKey) {
          budget = { turnKey, count: 0 }
          turnDispatchState.set(agent.session, budget)
        }
        if (budget.count >= config.maxWorkersPerTurn) {
          throw new Error(`本轮用户任务已达到最大派工次数上限（${config.maxWorkersPerTurn}）。请先基于已有结果向用户汇报，或等待用户下一步指令。`)
        }
        budget.count += 1

        const brief = buildWorkerBrief(args)
        const label = nonEmptyString(args.title) ?? clip(String(args.task ?? ''), 60)
        const agentOptions = {
          provider: worker.provider,
          model: worker.model,
          ...(worker.reasoningEffort ? { reasoningEffort: worker.reasoningEffort } : {}),
        }

        const activation = await ctx.subagents.startActivation({
          provider: 'spawn',
          label,
          prompt: [{ type: 'text', text: brief }],
          parent: agent,
          signal: exec.signal,
          delivery: 'caller',
          agentOptions,
        })

        const timeoutMs = config.workerTimeoutSec * 1000
        const timeout = createTimeoutRace(timeoutMs, () => {
          void Promise.resolve(activation.dispose?.()).catch(() => {})
        })
        let result
        try {
          result = await Promise.race([activation.result, timeout.promise])
        } finally {
          timeout.clear()
        }

        const output = contentBlocksText(result?.output)
        const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'unknown'
        const payload = {
          childId: String(activation.childId ?? ''),
          worker: formatRoute(worker),
          stopReason,
          output,
          ...(result?.diagnostic ? { diagnostic: String(result.diagnostic) } : {}),
          ...(stopReason !== 'completed' ? { isError: true } : {}),
        }
        if (stopReason !== 'completed') {
          logWarn(`worker ${payload.worker} (${payload.childId}) ended with stopReason=${stopReason}`)
        }
        return payload
      },
    })
    yield stopTool

    // 4. Concise system prompt protocol section
    const stopPrompt = ctx.systemPrompt.section({
      name: 'dual-model-orchestrator',
      order: 3400,
      text: PLANNER_GUIDANCE_TEXT,
      retirement: 'Dual-model orchestration is no longer active.',
    })
    yield stopPrompt
  }, 'dual-model-orchestrator lifecycle')

  // 5. Optional lightweight HTTP endpoint for reading/updating saved default worker
  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], (cCtx) => {
      const registerFetch = cCtx.connection?.fetch?.register?.bind(cCtx.connection.fetch)
      if (typeof registerFetch !== 'function') return undefined
      cCtx.effect(() => registerFetch({
        path: DEFAULTS_ROUTE,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method === 'GET') {
            return Response.json({
              ok: true,
              value: {
                planner: savedDefaultPlanner,
                configPlanner: config.planner,
                effectiveDefaultPlanner: effectiveDefaultPlanner(),
                worker: savedDefaultWorker,
                configWorker: config.worker,
                effectiveDefault: effectiveDefaultWorker(),
              },
            }, { headers: { 'cache-control': 'no-store' } })
          }
          let body = {}
          try {
            body = await request.json()
          } catch {
            return Response.json({ ok: false, error: { code: 'bad-request', message: 'Invalid JSON body' } }, { status: 400 })
          }
          if (Object.prototype.hasOwnProperty.call(body, 'planner')) {
            if (body.planner === null) {
              setSavedDefaultPlanner(null)
            } else {
              const pRoute = parseRouteSpec(body.planner)
              if (!pRoute) return Response.json({ ok: false, error: { code: 'invalid-route', message: 'Invalid planner model route' } }, { status: 400 })
              const check = await validateRoute(pRoute)
              if (!check.ok) return Response.json({ ok: false, error: { code: 'unknown-model', message: check.message } }, { status: 400 })
              setSavedDefaultPlanner(pRoute)
            }
          }
          if (Object.prototype.hasOwnProperty.call(body, 'worker')) {
            if (body.worker === null) {
              setSavedDefaultWorker(null)
            } else {
              const route = parseRouteSpec(body.worker)
              if (!route) return Response.json({ ok: false, error: { code: 'invalid-route', message: 'Invalid worker model route' } }, { status: 400 })
              const check = await validateRoute(route)
              if (!check.ok) return Response.json({ ok: false, error: { code: 'unknown-model', message: check.message } }, { status: 400 })
              setSavedDefaultWorker(route)
            }
          }
          return Response.json({
            ok: true,
            value: {
              planner: savedDefaultPlanner,
              effectiveDefaultPlanner: effectiveDefaultPlanner(),
              worker: savedDefaultWorker,
              effectiveDefault: effectiveDefaultWorker(),
              saved: true,
            },
          }, { headers: { 'cache-control': 'no-store' } })
        },
      }), 'dual-model-orchestrator: defaults route')

      cCtx.effect(() => registerFetch({
        path: MODELS_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const llm = cCtx.get?.('llm')
          if (!llm || typeof llm.listProviders !== 'function') {
            return Response.json({ ok: true, value: { groups: [], default: null } }, { headers: { 'cache-control': 'no-store' } })
          }
          let providers = []
          try {
            providers = llm.listProviders() ?? []
          } catch {
            return Response.json({ ok: true, value: { groups: [], default: null } }, { headers: { 'cache-control': 'no-store' } })
          }
          const groups = []
          for (const provider of providers) {
            if (!provider?.id) continue
            try {
              const rawModels = typeof llm.listModels === 'function'
                ? await llm.listModels(provider.id, request.signal)
                : []
              const models = []
              for (const model of Array.isArray(rawModels) ? rawModels : []) {
                if (!model?.id) continue
                let reasoning
                if (typeof llm.resolveModelInfo === 'function') {
                  try {
                    const resolved = await llm.resolveModelInfo(provider.id, model.id, request.signal)
                    if (resolved?.reasoning && Array.isArray(resolved.reasoning.efforts) && resolved.reasoning.efforts.length > 0) {
                      reasoning = {
                        efforts: resolved.reasoning.efforts.map((effort) => ({
                          id: effort.id,
                          name: effort.name || effort.id,
                          ...(effort.description !== undefined ? { description: effort.description } : {}),
                        })),
                        ...(resolved.reasoning.defaultEffort !== undefined ? { defaultEffort: resolved.reasoning.defaultEffort } : {}),
                      }
                    }
                  } catch {}
                }
                models.push({
                  id: model.id,
                  name: model.name || model.id,
                  ...(reasoning ? { reasoning } : {}),
                })
              }
              if (models.length > 0) {
                groups.push({
                  id: provider.id,
                  name: provider.name || provider.id,
                  models,
                })
              }
            } catch {}
          }
          return Response.json({ ok: true, value: { groups, default: effectiveDefaultWorker() } }, { headers: { 'cache-control': 'no-store' } })
        },
      }), 'dual-model-orchestrator: models route')
      return undefined
    })
  }

  logInfo(`active defaultWorker=${formatRoute(effectiveDefaultWorker())} plannerReadOnly=${config.plannerReadOnly} timeout=${config.workerTimeoutSec}s maxWorkersPerTurn=${config.maxWorkersPerTurn}`)
}

export const __test = Object.freeze({
  DEFAULT_CONFIG,
  DEFAULT_DENIED_PLANNER_TOOLS,
  PROJECTION_KEY,
  COMMAND_NAME,
  TOOL_NAME,
  routesEqual,
  dualModelStateSchema,
  dualModelViewSchema,
})
