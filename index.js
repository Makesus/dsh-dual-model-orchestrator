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
const SETTINGS_ROUTE = '/api/dual-orchestrator/settings'
const PRESET_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
const MAX_PRESETS = 16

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
  fallback: null,
  plannerReadOnly: true,
  plannerAllowedTools: Object.freeze([]),
  workerTimeoutSec: 900,
  maxWorkersPerTurn: 8,
  defaultsFile: '',
})

/** Recoverable provider failure codes eligible for one-shot fallback switching. */
export const FALLBACK_FAILURE_CODES = new Set([
  'QUOTA',
  'RATE_LIMIT',
  'AUTH',
  'MISSING_CREDENTIAL',
  'NO_ADAPTER',
  'ACCOUNT_QUOTA',
  'ACCOUNT_TOKEN_INVALID',
  'ACCOUNT_SIGN_IN_REQUIRED',
])

export function isFallbackFailureCode(code) {
  return typeof code === 'string' && FALLBACK_FAILURE_CODES.has(code)
}

/**
 * Pure one-shot fallback route selector (aligned with dsh-agent-teams rules).
 * Effort IDs belong to the primary provider/model capability, so fallback
 * routes intentionally omit `reasoningEffort` and use the target model default.
 */
export function selectFallbackRoute(current, fallback, failureCode, alreadySwitched) {
  if (alreadySwitched || !fallback || !isFallbackFailureCode(failureCode)) {
    return { retry: false, switched: Boolean(alreadySwitched), selection: current }
  }
  if (current && current.provider === fallback.provider && current.model === fallback.model) {
    return { retry: false, switched: false, selection: current }
  }
  return {
    retry: true,
    switched: true,
    selection: { provider: fallback.provider, model: fallback.model },
  }
}

/**
 * Return the active route metadata for status/output reporting.
 * Never attributes the primary model's `reasoningEffort` to a fallback route.
 */
export function effectiveRoute(route, fallbackActive = false) {
  if (!route) return null
  if (fallbackActive) return { provider: route.provider, model: route.model }
  return route.reasoningEffort
    ? { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort }
    : { provider: route.provider, model: route.model }
}

function nonNegativeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** Duck-type the Host `SubagentDepthError` refusal without importing host internals. */
export function isHostDepthRefusal(error) {
  if (error === null || typeof error !== 'object') return false
  return error.name === 'SubagentDepthError'
    && nonNegativeInteger(error.attemptedDepth) !== undefined
    && nonNegativeInteger(error.maxDepth) !== undefined
}

/** Rewrite a Host depth refusal into an actionable error message. */
export function explainDelegationRefusal(error) {
  if (!isHostDepthRefusal(error)) return error
  const detail = error instanceof Error ? error.message : String(error)
  return new Error(
    `工作模型启动失败：宿主拒绝了递归深度 ${error.attemptedDepth}（当前上限为 ${error.maxDepth}）。`
    + `请在 插件 → Subagent → Limits（或配置 subagent.maxDepth）中将上限至少调高至 ${error.attemptedDepth}。（host: ${detail}）`,
    { cause: error },
  )
}

function extractFailureCode(errorOrResult) {
  if (!errorOrResult || typeof errorOrResult !== 'object') return ''
  if (typeof errorOrResult.code === 'string' && errorOrResult.code.trim() !== '') {
    return errorOrResult.code.trim()
  }
  if (typeof errorOrResult.error?.code === 'string' && errorOrResult.error.code.trim() !== '') {
    return errorOrResult.error.code.trim()
  }
  if (typeof errorOrResult.diagnostic === 'string') {
    const match = errorOrResult.diagnostic.match(/\b(ACCOUNT_QUOTA|ACCOUNT_TOKEN_INVALID|ACCOUNT_SIGN_IN_REQUIRED|MISSING_CREDENTIAL|RATE_LIMIT|NO_ADAPTER|QUOTA|AUTH)\b/)
    if (match) return match[1]
  }
  if (typeof errorOrResult.message === 'string') {
    const match = errorOrResult.message.match(/\b(ACCOUNT_QUOTA|ACCOUNT_TOKEN_INVALID|ACCOUNT_SIGN_IN_REQUIRED|MISSING_CREDENTIAL|RATE_LIMIT|NO_ADAPTER|QUOTA|AUTH)\b/)
    if (match) return match[1]
  }
  return ''
}

function describeRouteFailure(provider, model, error) {
  const message = error instanceof Error ? error.message : String(error)
  const code = extractFailureCode(error)
  const hint = code === 'UNKNOWN_MODEL' || code === 'NO_ADAPTER' || code === 'INVALID_CONFIG'
    ? ' 请检查服务商与模型 ID 是否匹配，以及该推理强度是否受目标模型支持。'
    : ''
  return `无法使用模型路由 "${provider}/${model}"：${message}${code ? ` (code ${code})` : ''}。${hint}`
}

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
  const rawFallback = parseRouteSpec(input.fallback)
  // Fallback routes never carry over a primary reasoningEffort.
  const fallback = rawFallback ? { provider: rawFallback.provider, model: rawFallback.model } : null
  const plannerAllowedTools = Array.isArray(input.plannerAllowedTools)
    ? [...new Set(input.plannerAllowedTools.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim()))]
    : []
  let defaultsFile = defaultDefaultsFile()
  if (input.defaultsFile === false || input.defaultsFile === '') defaultsFile = ''
  else if (typeof input.defaultsFile === 'string') defaultsFile = resolve(input.defaultsFile.trim())
  return {
    planner,
    worker,
    fallback,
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

const VALID_PHASES = new Set(['idle', 'planning', 'executing', 'reviewing'])
const VALID_OUTCOMES = new Set(['completed', 'replan_needed', 'needs_decision', 'checkpoint', 'failed'])
const REPLAN_OUTCOMES = new Set(['replan_needed', 'needs_decision', 'checkpoint', 'failed'])
const VALID_MODES = new Set(['plan_handoff', 'followup', 'quick'])

const dualModelStateSchema = {
  parse(value) {
    if (!isRecord(value)) throw new Error('dualModel state must be an object')
    if (typeof value.enabled !== 'boolean') throw new Error('dualModel.enabled must be boolean')
    const planner = routeValidator.parse(value.planner ?? null)
    const worker = routeValidator.parse(value.worker ?? null)
    const phase = typeof value.phase === 'string' && VALID_PHASES.has(value.phase)
      ? value.phase
      : (value.enabled ? 'planning' : 'idle')
    const dispatchCount = Number.isSafeInteger(value.dispatchCount) && value.dispatchCount >= 0
      ? value.dispatchCount
      : 0
    const replanCount = Number.isSafeInteger(value.replanCount) && value.replanCount >= 0
      ? value.replanCount
      : 0
    const lastOutcome = value.lastOutcome === null || value.lastOutcome === undefined
      ? null
      : typeof value.lastOutcome === 'string' && VALID_OUTCOMES.has(value.lastOutcome)
        ? value.lastOutcome
        : null
    const running = value.running === null || value.running === undefined
      ? null
      : isRecord(value.running) && typeof value.running.commandId === 'string' && typeof value.running.args === 'string'
        ? { commandId: value.running.commandId, args: value.running.args }
        : null
    return { enabled: value.enabled, planner, worker, phase, dispatchCount, replanCount, lastOutcome, running }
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
    const phase = typeof value.phase === 'string' && VALID_PHASES.has(value.phase)
      ? value.phase
      : (value.enabled ? 'planning' : 'idle')
    const dispatchCount = Number.isSafeInteger(value.dispatchCount) && value.dispatchCount >= 0
      ? value.dispatchCount
      : 0
    const replanCount = Number.isSafeInteger(value.replanCount) && value.replanCount >= 0
      ? value.replanCount
      : 0
    const lastOutcome = value.lastOutcome === null || value.lastOutcome === undefined
      ? null
      : typeof value.lastOutcome === 'string' && VALID_OUTCOMES.has(value.lastOutcome)
        ? value.lastOutcome
        : null
    return { enabled: value.enabled, planner, worker, phase, dispatchCount, replanCount, lastOutcome }
  },
  safeParse(value) {
    try {
      return { success: true, data: this.parse(value) }
    } catch (error) {
      return { success: false, error }
    }
  },
}

/**
 * Parse a structured hand-back tag emitted by the execution model.
 * Uses the last matching `[HAND_BACK: ...]` marker if multiple appear.
 */
export function parseWorkerHandBack(output, stopReason = 'completed') {
  const text = typeof output === 'string' ? output : ''
  const matches = [...text.matchAll(/\[HAND_BACK:\s*(completed|replan_needed|needs_decision|checkpoint)\]/gi)]
  const lastTag = matches.length > 0 ? matches[matches.length - 1][1].toLowerCase() : null
  if (stopReason !== 'completed') {
    if (lastTag && lastTag !== 'completed') return lastTag
    return 'failed'
  }
  return lastTag ?? 'completed'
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
      return { ...state, enabled: true, planner: state.planner ?? null, worker: nextWorker, phase: 'planning', running: null }
    }
    if (parsed.action === 'off') {
      return { ...state, enabled: false, planner: state.planner ?? null, worker: state.worker, phase: 'idle', running: null }
    }
    if (parsed.action === 'planner') {
      return { ...state, planner: parsed.planner, running: null }
    }
    if (parsed.action === 'planner_reset') {
      return { ...state, planner: null, running: null }
    }
    if (parsed.action === 'worker') {
      return { ...state, worker: parsed.worker, running: null }
    }
    if (parsed.action === 'worker_reset') {
      return { ...state, worker: null, running: null }
    }
    return { ...state, running: null }
  }
  if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
    if (!state.enabled) return state
    return { ...state, phase: 'planning' }
  }
  if (event.type === 'tool/call' && event.data?.name === TOOL_NAME) {
    return {
      ...state,
      dispatchCount: state.dispatchCount + 1,
      phase: state.enabled ? 'executing' : state.phase,
    }
  }
  if (event.type === 'tool/result' && event.data?.name === TOOL_NAME) {
    const rawOutcome = event.data?.value?.outcome ?? event.data?.result?.outcome
    const outcome = typeof rawOutcome === 'string' && VALID_OUTCOMES.has(rawOutcome)
      ? rawOutcome
      : (event.data?.isError === true ? 'failed' : 'completed')
    const replanCount = REPLAN_OUTCOMES.has(outcome)
      ? (state.replanCount ?? 0) + 1
      : (state.replanCount ?? 0)
    return {
      ...state,
      lastOutcome: outcome,
      replanCount,
      phase: state.enabled ? 'reviewing' : state.phase,
    }
  }
  return state
}

export const dualModelProjectionDefinition = {
  key: PROJECTION_KEY,
  stateVersion: 3,
  stateSchema: dualModelStateSchema,
  init: () => ({
    enabled: false,
    planner: null,
    worker: null,
    phase: 'idle',
    dispatchCount: 0,
    replanCount: 0,
    lastOutcome: null,
    running: null,
  }),
  apply: applyDualModelProjection,
  wire: {
    viewSchema: dualModelViewSchema,
    view: (state) => ({
      enabled: state.enabled,
      planner: state.planner ?? null,
      worker: state.worker,
      phase: state.phase ?? (state.enabled ? 'planning' : 'idle'),
      dispatchCount: state.dispatchCount,
      replanCount: state.replanCount ?? 0,
      lastOutcome: state.lastOutcome ?? null,
    }),
  },
}

/** Build a self-contained execution brief for the worker model. */
export function buildWorkerBrief(args) {
  const mode = typeof args.mode === 'string' && VALID_MODES.has(args.mode) ? args.mode : 'plan_handoff'
  const sections = [
    'You are the EXECUTION MODEL in a two-phase Plan/Execute orchestrator receiving a hand-off from the read-only PLANNER.',
    'You have the full toolset. Carry out the plan as written, in order, and verify with real command/file checks.',
    'Handle small deviations yourself (a moved path, a missing import, a flaky retry). Do not improvise around broken assumptions or unmade design decisions — stop and hand back for [plan review] instead.',
    `Hand-off mode: ${mode}`,
    '',
    '=== EXECUTION PLAN ===',
    String(args.task ?? '').trim(),
  ]
  if (Array.isArray(args.files) && args.files.length > 0) {
    const cleaned = args.files.filter(f => typeof f === 'string' && f.trim() !== '').map(f => `- ${f.trim()}`)
    if (cleaned.length > 0) {
      sections.push('', '=== TARGET FILES ===', cleaned.join('\n'))
    }
  }
  if (typeof args.acceptance === 'string' && args.acceptance.trim() !== '') {
    sections.push('', '=== VERIFICATION & ACCEPTANCE ===', args.acceptance.trim())
  }
  const replanBullets = [
    '- A verification command fails twice or something the plan assumed is missing or behaves differently.',
    '- You would need to choose between approaches the plan did not choose, or edit files outside the plan scope.',
  ]
  if (Array.isArray(args.replanIf) && args.replanIf.length > 0) {
    for (const item of args.replanIf) {
      if (typeof item === 'string' && item.trim() !== '') replanBullets.push(`- ${item.trim()}`)
    }
  }
  sections.push('', '=== RE-PLAN / HAND-BACK CONDITIONS ===', replanBullets.join('\n'))
  if (typeof args.checkpoint === 'string' && args.checkpoint.trim() !== '') {
    sections.push('', '=== REVIEW CHECKPOINT ===', args.checkpoint.trim())
  }
  sections.push(
    '',
    '=== HAND-BACK FORMAT ===',
    'Include concise sections for: Done, Verification (exact commands + outputs), and Divergence / Blockers (if any).',
    'End your final reply with exactly one hand-back tag on its own line:',
    '- [HAND_BACK: completed] — plan completed and verified with evidence.',
    '- [HAND_BACK: replan_needed] — a plan assumption failed or a verification failed twice; stop without improvising.',
    '- [HAND_BACK: needs_decision] — a design or product decision not covered by the plan is needed.',
    '- [HAND_BACK: checkpoint] — paused at the requested review checkpoint.',
  )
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

function sanitizeFallbackRoute(value) {
  const parsed = parseRouteSpec(value)
  return parsed ? { provider: parsed.provider, model: parsed.model } : null
}

function sanitizeToolList(value) {
  if (!Array.isArray(value)) return undefined
  return [...new Set(
    value
      .filter((item) => typeof item === 'string' && item.trim() !== '')
      .map((item) => item.trim()),
  )]
}

function sanitizePresets(value) {
  const out = {}
  if (!isRecord(value)) return out
  let count = 0
  for (const [rawName, rawPreset] of Object.entries(value)) {
    if (count >= MAX_PRESETS) break
    const name = rawName.trim().toLowerCase()
    if (!PRESET_NAME_RE.test(name) || name === 'default' || !isRecord(rawPreset)) continue
    out[name] = {
      planner: parseRouteSpec(rawPreset.planner),
      worker: parseRouteSpec(rawPreset.worker),
      fallback: sanitizeFallbackRoute(rawPreset.fallback),
    }
    count += 1
  }
  return out
}

function readDefaultsFile(filePath) {
  const empty = {
    planner: null,
    worker: null,
    fallback: undefined,
    presets: {},
    activePreset: 'default',
    plannerReadOnly: undefined,
    plannerAllowedTools: undefined,
    workerTimeoutSec: undefined,
    maxWorkersPerTurn: undefined,
    baseModels: {},
  }
  if (!filePath) return empty
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!isRecord(raw)) return empty
    const baseModels = {}
    if (isRecord(raw.baseModels)) {
      for (const [sid, val] of Object.entries(raw.baseModels)) {
        const parsed = parseRouteSpec(val)
        if (parsed) baseModels[sid] = parsed
      }
    }
    const presets = sanitizePresets(raw.presets)
    const rawActive = typeof raw.activePreset === 'string' ? raw.activePreset.trim().toLowerCase() : 'default'
    const activePreset = rawActive === 'default' || Object.prototype.hasOwnProperty.call(presets, rawActive)
      ? rawActive
      : 'default'
    const workerTimeoutSec = Number.isSafeInteger(raw.workerTimeoutSec)
      ? integerOr(raw.workerTimeoutSec, DEFAULT_CONFIG.workerTimeoutSec, 10, 7200)
      : undefined
    const maxWorkersPerTurn = Number.isSafeInteger(raw.maxWorkersPerTurn)
      ? integerOr(raw.maxWorkersPerTurn, DEFAULT_CONFIG.maxWorkersPerTurn, 1, 32)
      : undefined
    return {
      planner: parseRouteSpec(raw.planner),
      worker: parseRouteSpec(raw.worker),
      fallback: Object.prototype.hasOwnProperty.call(raw, 'fallback')
        ? (raw.fallback === null ? null : sanitizeFallbackRoute(raw.fallback))
        : undefined,
      presets,
      activePreset,
      plannerReadOnly: typeof raw.plannerReadOnly === 'boolean' ? raw.plannerReadOnly : undefined,
      plannerAllowedTools: sanitizeToolList(raw.plannerAllowedTools),
      workerTimeoutSec,
      maxWorkersPerTurn,
      baseModels,
    }
  } catch {
    return empty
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
  'DUAL-MODEL ORCHESTRATOR (TWO-PHASE PLAN / EXECUTE PROTOCOL)',
  'Every user message starts in PLAN mode on the read-only planner model.',
  'When dual-model mode is ENABLED, write, edit, command, and generic subagent tools are blocked by guard. Match your planning depth to the task:',
  '- Pure questions, reviews, or explanations: answer directly using read-only tools; do NOT call `' + TOOL_NAME + '`.',
  '- Small, settled follow-ups: hand off immediately with `mode: "quick"` and a 1–2 sentence brief.',
  '- Complex or multi-file tasks: investigate read-only, settle every design/API/ordering decision up front, and call `' + TOOL_NAME + '` with a self-contained execution plan (`mode: "plan_handoff"`): ordered steps, target files & symbols, exact changes, verification commands with expected results, pitfalls, and explicit `replanIf` triggers so the execution model hands back rather than improvising.',
  'Treat every `' + TOOL_NAME + '` return as a `[plan review]` turn:',
  '- Compare what the execution model did and verified against your plan.',
  '- Always inspect `worker` (and `fallbackUsed` when present) so you accurately report which model executed the task.',
  '- If `outcome` is `replan_needed`, `needs_decision`, `checkpoint`, or `failed`, either dispatch a corrected/remaining plan (`mode: "followup"`) or escalate the decision/blocker to the user. Never do the execution model\'s edits directly.',
  '- When complete and verified with evidence, summarize concisely for the user and stop.',
  'When dual-model mode is DISABLED, work normally as a single model and do not call `' + TOOL_NAME + '`.',
].join('\n')

const DISPATCH_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['childId', 'worker', 'stopReason', 'outcome', 'output'],
  properties: {
    childId: { type: 'string' },
    worker: { type: 'string' },
    requestedWorker: { type: 'string' },
    fallbackUsed: { type: 'boolean' },
    fallbackReason: { type: 'string' },
    stopReason: { type: 'string' },
    outcome: {
      type: 'string',
      enum: ['completed', 'replan_needed', 'needs_decision', 'checkpoint', 'failed'],
    },
    mode: { type: 'string' },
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
      description: 'Self-contained execution plan for the worker model. Include ordered steps, target files/symbols, exact changes, and expected outputs because the execution model starts with a clean session.',
    },
    title: {
      type: 'string',
      description: 'Short label for this worker task (shown in the subagent catalog).',
    },
    mode: {
      type: 'string',
      enum: ['plan_handoff', 'followup', 'quick'],
      description: 'Hand-off mode: plan_handoff for a full plan, followup for continuing/re-planning after a [plan review], or quick for a small settled edit.',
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
    replanIf: {
      type: 'array',
      items: { type: 'string' },
      description: 'Specific signs that the plan is wrong or blocked and the worker must stop and hand back for [plan review] rather than improvising.',
    },
    checkpoint: {
      type: 'string',
      description: 'Optional milestone where the worker should pause and hand back for planner review before continuing.',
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
  let liveFallback = loadedDefaults.fallback !== undefined ? loadedDefaults.fallback : config.fallback
  let savedPresets = loadedDefaults.presets || {}
  let activePreset = loadedDefaults.activePreset || 'default'
  let livePlannerReadOnly = loadedDefaults.plannerReadOnly !== undefined ? loadedDefaults.plannerReadOnly : config.plannerReadOnly
  let livePlannerAllowedTools = loadedDefaults.plannerAllowedTools !== undefined ? loadedDefaults.plannerAllowedTools : [...config.plannerAllowedTools]
  let liveWorkerTimeoutSec = loadedDefaults.workerTimeoutSec !== undefined ? loadedDefaults.workerTimeoutSec : config.workerTimeoutSec
  let liveMaxWorkersPerTurn = loadedDefaults.maxWorkersPerTurn !== undefined ? loadedDefaults.maxWorkersPerTurn : config.maxWorkersPerTurn
  const savedBaseModels = loadedDefaults.baseModels || {}
  const turnDispatchState = new WeakMap()
  const deniedSet = new Set()
  function rebuildDeniedSet() {
    deniedSet.clear()
    for (const tool of DEFAULT_DENIED_PLANNER_TOOLS) deniedSet.add(tool)
    for (const allowed of livePlannerAllowedTools) deniedSet.delete(allowed)
  }
  rebuildDeniedSet()

  const projectionHandle = await ctx.sessionProjections.register(dualModelProjectionDefinition)

  function getSessionState(session) {
    let view = null
    try {
      const snap = ctx.sessionProjections.getProjections?.(session, [PROJECTION_KEY])
      view = snap?.values?.[PROJECTION_KEY] ?? null
    } catch {}
    if (!isRecord(view) && typeof ctx.sessionProjections.stateOf === 'function') {
      try {
        view = ctx.sessionProjections.stateOf(session, PROJECTION_KEY) ?? null
      } catch {}
    }
    if (isRecord(view) && typeof view.enabled === 'boolean') {
      const phase = typeof view.phase === 'string' && VALID_PHASES.has(view.phase)
        ? view.phase
        : (view.enabled ? 'planning' : 'idle')
      const lastOutcome = typeof view.lastOutcome === 'string' && VALID_OUTCOMES.has(view.lastOutcome)
        ? view.lastOutcome
        : null
      return {
        enabled: view.enabled,
        planner: parseRouteSpec(view.planner),
        worker: parseRouteSpec(view.worker),
        phase,
        dispatchCount: Number.isSafeInteger(view.dispatchCount) ? view.dispatchCount : 0,
        replanCount: Number.isSafeInteger(view.replanCount) ? view.replanCount : 0,
        lastOutcome,
      }
    }
    return { enabled: false, planner: null, worker: null, phase: 'idle', dispatchCount: 0, replanCount: 0, lastOutcome: null }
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
        fallback: liveFallback,
        presets: savedPresets,
        activePreset,
        plannerReadOnly: livePlannerReadOnly,
        plannerAllowedTools: livePlannerAllowedTools,
        workerTimeoutSec: liveWorkerTimeoutSec,
        maxWorkersPerTurn: liveMaxWorkersPerTurn,
        baseModels: savedBaseModels,
      })
      return true
    } catch (error) {
      logWarn(`could not write defaults file ${config.defaultsFile}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  function settingsSnapshot() {
    return {
      planner: savedDefaultPlanner,
      worker: savedDefaultWorker,
      fallback: liveFallback,
      effectiveDefaultPlanner: effectiveDefaultPlanner(),
      effectiveDefaultWorker: effectiveDefaultWorker(),
      presets: savedPresets,
      activePreset,
      plannerReadOnly: livePlannerReadOnly,
      plannerAllowedTools: [...livePlannerAllowedTools],
      defaultDeniedTools: [...DEFAULT_DENIED_PLANNER_TOOLS],
      workerTimeoutSec: liveWorkerTimeoutSec,
      maxWorkersPerTurn: liveMaxWorkersPerTurn,
      defaultsFile: config.defaultsFile || '',
      writable: Boolean(config.defaultsFile),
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

  function normalizeRouteEffort(route) {
    if (!route) return null
    if (!route.reasoningEffort || route.reasoningEffort === 'default') {
      return { provider: route.provider, model: route.model }
    }
    return { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort }
  }

  async function validateRoute(route, signal) {
    if (signal?.aborted === true) {
      return { ok: false, message: '模型路由校验已取消。' }
    }
    const llm = ctx.get?.('llm')
    if (!llm) return { ok: true }
    const normalized = normalizeRouteEffort(route)
    if (typeof llm.listModels === 'function') {
      try {
        const models = await llm.listModels(normalized.provider, signal)
        if (Array.isArray(models) && models.length > 0) {
          const matched = models.find(item => item.id === normalized.model)
          if (!matched) {
            const available = models.slice(0, 8).map(item => item.id).join(', ')
            const suffix = available ? `（可用：${available}${models.length > 8 ? '，…' : ''}）` : ''
            return {
              ok: false,
              message: `服务商 "${normalized.provider}" 的模型列表中未找到 "${normalized.model}"${suffix}。`,
            }
          }
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        logWarn(`route validation skipped for ${formatRoute(normalized)}: ${msg}`)
      }
    }
    if (typeof llm.resolveCallConfig === 'function') {
      try {
        await llm.resolveCallConfig({
          provider: normalized.provider,
          model: normalized.model,
          ...(normalized.reasoningEffort ? { reasoningEffort: normalized.reasoningEffort } : {}),
        }, signal)
      } catch (error) {
        return { ok: false, message: describeRouteFailure(normalized.provider, normalized.model, error) }
      }
    }
    return { ok: true, route: normalized }
  }

  function statusSummary(session) {
    const st = getSessionState(session)
    const effectivePlanner = effectivePlannerOf(st)
    const effectiveWorker = effectiveWorkerOf(st)
    const pSource = st.planner ? '会话指定' : savedDefaultPlanner ? '新会话默认' : config.planner ? '插件配置' : '沿用 DSH 模型'
    const wSource = st.worker ? '会话指定' : savedDefaultWorker ? '新会话默认' : config.worker ? '插件配置' : '未设置'
    return [
      `双模型模式：${st.enabled ? '已开启（规划只读）' : '已关闭'}`,
      `当前阶段：${st.phase}`,
      `当前规划模型：${formatRoute(effectivePlanner)}（来源：${pSource}）`,
      `当前工作模型：${formatRoute(effectiveWorker)}（来源：${wSource}）`,
      `回退工作模型：${formatRoute(liveFallback)}`,
      `默认规划模型：${formatRoute(effectiveDefaultPlanner())}`,
      `默认工作模型：${formatRoute(effectiveDefaultWorker())}`,
      `本会话已派工：${st.dispatchCount} 次（回退/重规划：${st.replanCount} 次，上次结果：${st.lastOutcome ?? '无'}）`,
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
      handler: async ({ agent, rawInput, signal }) => {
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
          const check = await validateRoute(parsed.planner, signal)
          if (!check.ok) return { kind: 'error', text: check.message }
          setSavedDefaultPlanner(check.route ?? parsed.planner)
          return { kind: 'success', text: `已将新会话默认规划模型设为：${formatRoute(check.route ?? parsed.planner)}。` }
        }
        if (parsed.action === 'default') {
          const check = await validateRoute(parsed.worker, signal)
          if (!check.ok) return { kind: 'error', text: check.message }
          setSavedDefaultWorker(check.route ?? parsed.worker)
          return { kind: 'success', text: `已将新会话默认工作模型设为：${formatRoute(check.route ?? parsed.worker)}。` }
        }
        if (parsed.action === 'planner') {
          const check = await validateRoute(parsed.planner, signal)
          if (!check.ok) return { kind: 'error', text: check.message }
          const resolvedPlanner = check.route ?? parsed.planner
          const saved = parsed.saveDefault ? setSavedDefaultPlanner(resolvedPlanner) : false
          const st = getSessionState(agent.session)
          if (st.enabled) {
            const sid = String(agent.session.id ?? '')
            if (sid && !savedBaseModels[sid]) {
              const cur = currentAgentModelSafe(agent)
              if (cur && !routesEqual(cur, resolvedPlanner)) {
                savedBaseModels[sid] = cur
                persistDefaults()
              }
            }
            selectAgentModelSafe(agent, resolvedPlanner)
          }
          return {
            kind: 'success',
            text: `已设置当前会话规划模型：${formatRoute(resolvedPlanner)}${parsed.saveDefault ? (saved ? '（同时已保存为新会话默认）' : '（保存默认失败，仅本次会话生效）') : ''}。`,
          }
        }
        if (parsed.action === 'worker') {
          const check = await validateRoute(parsed.worker, signal)
          if (!check.ok) return { kind: 'error', text: check.message }
          const resolvedWorker = check.route ?? parsed.worker
          const saved = parsed.saveDefault ? setSavedDefaultWorker(resolvedWorker) : false
          return {
            kind: 'success',
            text: `已设置当前会话工作模型：${formatRoute(resolvedWorker)}${parsed.saveDefault ? (saved ? '（同时已保存为新会话默认）' : '（保存默认失败，仅本次会话生效）') : ''}。`,
          }
        }
        if (parsed.action === 'on') {
          if (parsed.worker) {
            const check = await validateRoute(parsed.worker, signal)
            if (!check.ok) return { kind: 'error', text: check.message }
            if (parsed.saveDefault) setSavedDefaultWorker(check.route ?? parsed.worker)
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
      if (!st.enabled || !livePlannerReadOnly) return undefined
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
          const workerLine = value.fallbackUsed && value.requestedWorker
            ? `Worker: ${value.worker} (fallback from ${value.requestedWorker}${value.fallbackReason ? `: ${value.fallbackReason}` : ''}; session: ${value.childId})`
            : `Worker: ${value.worker} (session: ${value.childId})`
          const lines = []
          if (value.outcome !== 'completed' || value.stopReason !== 'completed') {
            lines.push(
              `[plan review] Execution model handed back with outcome "${value.outcome}" (stopReason: ${value.stopReason}). Review what it did against the plan and either dispatch a corrected/remaining plan (mode: "followup") or report the blocker/decision to the user.`,
              '',
            )
          }
          lines.push(
            workerLine,
            `Stop reason: ${value.stopReason}`,
            `Outcome: ${value.outcome}`,
          )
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
        const requestedWorker = normalizeRouteEffort(effectiveWorkerOf(st))
        if (!requestedWorker) {
          throw new Error('尚未选择工作模型。请用户在输入框右侧「工作」选择框中指定工作模型，或执行 /dual worker <provider/model>。')
        }

        // Per-turn dispatch budget
        const turnKey = lastUserSeqOf(agent.session)
        let budget = turnDispatchState.get(agent.session)
        if (!budget || budget.turnKey !== turnKey) {
          budget = { turnKey, count: 0 }
          turnDispatchState.set(agent.session, budget)
        }
        if (budget.count >= liveMaxWorkersPerTurn) {
          throw new Error(`本轮用户任务已达到最大派工次数上限（${liveMaxWorkersPerTurn}）。请先基于已有结果向用户汇报，或等待用户下一步指令。`)
        }
        budget.count += 1

        const brief = buildWorkerBrief(args)
        const label = nonEmptyString(args.title) ?? clip(String(args.task ?? ''), 60)

        async function runAttempt(route) {
          const agentOptions = {
            provider: route.provider,
            model: route.model,
            ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
          }
          let activation
          try {
            activation = await ctx.subagents.startActivation({
              provider: 'spawn',
              label,
              prompt: [{ type: 'text', text: brief }],
              parent: agent,
              signal: exec.signal,
              delivery: 'caller',
              agentOptions,
            })
          } catch (error) {
            throw explainDelegationRefusal(error)
          }
          void Promise.resolve(activation.result).catch(() => {})
          const timeoutMs = liveWorkerTimeoutSec * 1000
          const timeout = createTimeoutRace(timeoutMs, () => {
            void Promise.resolve(activation.dispose?.()).catch(() => {})
          })
          let result
          try {
            result = await Promise.race([activation.result, timeout.promise])
          } finally {
            timeout.clear()
          }
          return { activation, result }
        }

        let activeWorker = requestedWorker
        let fallbackUsed = false
        let fallbackReason = ''
        let attempt
        try {
          attempt = await runAttempt(activeWorker)
        } catch (error) {
          const failureCode = extractFailureCode(error)
          const fb = selectFallbackRoute(activeWorker, liveFallback, failureCode, fallbackUsed)
          if (!fb.retry || exec.signal?.aborted) throw error
          fallbackUsed = true
          fallbackReason = failureCode
          activeWorker = fb.selection
          logWarn(`worker ${formatRoute(requestedWorker)} failed (${failureCode}); retrying once with fallback ${formatRoute(activeWorker)}`)
          attempt = await runAttempt(activeWorker)
        }

        // Also support one-shot fallback when the host returns a settled failure result
        const initialStopReason = typeof attempt.result?.stopReason === 'string' ? attempt.result.stopReason : 'unknown'
        if (initialStopReason !== 'completed' && !fallbackUsed && !exec.signal?.aborted) {
          const failureCode = extractFailureCode(attempt.result)
          const fb = selectFallbackRoute(activeWorker, liveFallback, failureCode, fallbackUsed)
          if (fb.retry) {
            fallbackUsed = true
            fallbackReason = failureCode
            activeWorker = fb.selection
            logWarn(`worker ${formatRoute(requestedWorker)} ended with ${initialStopReason} (${failureCode}); retrying once with fallback ${formatRoute(activeWorker)}`)
            attempt = await runAttempt(activeWorker)
          }
        }

        const result = attempt.result
        const output = contentBlocksText(result?.output)
        const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'unknown'
        const outcome = parseWorkerHandBack(output, stopReason)
        const mode = typeof args.mode === 'string' && VALID_MODES.has(args.mode) ? args.mode : undefined
        const reportedRoute = effectiveRoute(activeWorker, fallbackUsed)
        const payload = {
          childId: String(attempt.activation.childId ?? ''),
          worker: formatRoute(reportedRoute),
          ...(fallbackUsed ? { requestedWorker: formatRoute(requestedWorker), fallbackUsed: true, fallbackReason } : {}),
          stopReason,
          outcome,
          ...(mode ? { mode } : {}),
          output,
          ...(result?.diagnostic ? { diagnostic: String(result.diagnostic) } : {}),
          ...(stopReason !== 'completed' ? { isError: true } : {}),
        }
        if (stopReason !== 'completed') {
          logWarn(`worker ${payload.worker} (${payload.childId}) ended with stopReason=${stopReason}`)
        } else if (outcome !== 'completed') {
          logInfo(`worker ${payload.worker} (${payload.childId}) handed back with outcome=${outcome}`)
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
              const check = await validateRoute(pRoute, request.signal)
              if (!check.ok) return Response.json({ ok: false, error: { code: 'unknown-model', message: check.message } }, { status: 400 })
              setSavedDefaultPlanner(check.route ?? pRoute)
            }
          }
          if (Object.prototype.hasOwnProperty.call(body, 'worker')) {
            if (body.worker === null) {
              setSavedDefaultWorker(null)
            } else {
              const route = parseRouteSpec(body.worker)
              if (!route) return Response.json({ ok: false, error: { code: 'invalid-route', message: 'Invalid worker model route' } }, { status: 400 })
              const check = await validateRoute(route, request.signal)
              if (!check.ok) return Response.json({ ok: false, error: { code: 'unknown-model', message: check.message } }, { status: 400 })
              setSavedDefaultWorker(check.route ?? route)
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

      cCtx.effect(() => registerFetch({
        path: SETTINGS_ROUTE,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method === 'GET') {
            return Response.json({ ok: true, value: settingsSnapshot() }, { headers: { 'cache-control': 'no-store' } })
          }
          let body = {}
          try {
            body = await request.json()
          } catch {
            return Response.json({ ok: false, error: { code: 'bad-request', message: 'Invalid JSON body' } }, { status: 400 })
          }
          if (!isRecord(body)) {
            return Response.json({ ok: false, error: { code: 'bad-request', message: 'Body must be a JSON object' } }, { status: 400 })
          }

          if (typeof body.deletePreset === 'string') {
            const name = body.deletePreset.trim().toLowerCase()
            if (name === 'default' || !PRESET_NAME_RE.test(name)) {
              return Response.json({ ok: false, error: { code: 'invalid-preset', message: 'Invalid preset name' } }, { status: 400 })
            }
            if (Object.prototype.hasOwnProperty.call(savedPresets, name)) {
              const nextPresets = { ...savedPresets }
              delete nextPresets[name]
              savedPresets = nextPresets
              if (activePreset === name) activePreset = 'default'
            }
          }

          if (isRecord(body.savePreset)) {
            const name = typeof body.savePreset.name === 'string' ? body.savePreset.name.trim().toLowerCase() : ''
            if (!PRESET_NAME_RE.test(name) || name === 'default') {
              return Response.json({ ok: false, error: { code: 'invalid-preset', message: 'Preset name must match /^[a-z0-9][a-z0-9-]{0,31}$/ and not be "default"' } }, { status: 400 })
            }
            if (!Object.prototype.hasOwnProperty.call(savedPresets, name) && Object.keys(savedPresets).length >= MAX_PRESETS) {
              return Response.json({ ok: false, error: { code: 'too-many-presets', message: `Maximum ${MAX_PRESETS} presets allowed` } }, { status: 400 })
            }
            const nextPlanner = body.savePreset.planner === null || body.savePreset.planner === undefined
              ? savedDefaultPlanner
              : parseRouteSpec(body.savePreset.planner)
            const nextWorker = body.savePreset.worker === null || body.savePreset.worker === undefined
              ? savedDefaultWorker
              : parseRouteSpec(body.savePreset.worker)
            const nextFallback = body.savePreset.fallback === undefined
              ? liveFallback
              : (body.savePreset.fallback === null ? null : sanitizeFallbackRoute(body.savePreset.fallback))
            savedPresets = {
              ...savedPresets,
              [name]: { planner: nextPlanner, worker: nextWorker, fallback: nextFallback },
            }
            activePreset = name
          }

          if (Object.prototype.hasOwnProperty.call(body, 'presets')) {
            if (!isRecord(body.presets)) {
              return Response.json({ ok: false, error: { code: 'invalid-presets', message: 'presets must be an object' } }, { status: 400 })
            }
            savedPresets = sanitizePresets(body.presets)
            if (activePreset !== 'default' && !Object.prototype.hasOwnProperty.call(savedPresets, activePreset)) {
              activePreset = 'default'
            }
          }

          if (typeof body.selectPreset === 'string') {
            const name = body.selectPreset.trim().toLowerCase()
            if (name === 'default') {
              activePreset = 'default'
            } else if (Object.prototype.hasOwnProperty.call(savedPresets, name)) {
              const preset = savedPresets[name]
              activePreset = name
              savedDefaultPlanner = preset.planner ?? null
              savedDefaultWorker = preset.worker ?? null
              liveFallback = preset.fallback ?? null
            } else {
              return Response.json({ ok: false, error: { code: 'unknown-preset', message: `Preset "${name}" not found` } }, { status: 404 })
            }
          } else if (typeof body.activePreset === 'string') {
            const name = body.activePreset.trim().toLowerCase()
            if (name === 'default' || Object.prototype.hasOwnProperty.call(savedPresets, name)) {
              activePreset = name
            } else {
              return Response.json({ ok: false, error: { code: 'unknown-preset', message: `Preset "${name}" not found` } }, { status: 404 })
            }
          }

          if (Object.prototype.hasOwnProperty.call(body, 'planner')) {
            if (body.planner === null) {
              savedDefaultPlanner = null
            } else {
              const pRoute = parseRouteSpec(body.planner)
              if (!pRoute) return Response.json({ ok: false, error: { code: 'invalid-route', message: 'Invalid planner model route' } }, { status: 400 })
              const check = await validateRoute(pRoute, request.signal)
              if (!check.ok) return Response.json({ ok: false, error: { code: 'unknown-model', message: check.message } }, { status: 400 })
              savedDefaultPlanner = check.route ?? pRoute
            }
          }

          if (Object.prototype.hasOwnProperty.call(body, 'worker')) {
            if (body.worker === null) {
              savedDefaultWorker = null
            } else {
              const wRoute = parseRouteSpec(body.worker)
              if (!wRoute) return Response.json({ ok: false, error: { code: 'invalid-route', message: 'Invalid worker model route' } }, { status: 400 })
              const check = await validateRoute(wRoute, request.signal)
              if (!check.ok) return Response.json({ ok: false, error: { code: 'unknown-model', message: check.message } }, { status: 400 })
              savedDefaultWorker = check.route ?? wRoute
            }
          }

          if (Object.prototype.hasOwnProperty.call(body, 'fallback')) {
            if (body.fallback === null) {
              liveFallback = null
            } else {
              const fRoute = sanitizeFallbackRoute(body.fallback)
              if (!fRoute) return Response.json({ ok: false, error: { code: 'invalid-route', message: 'Invalid fallback model route' } }, { status: 400 })
              const check = await validateRoute(fRoute, request.signal)
              if (!check.ok) return Response.json({ ok: false, error: { code: 'unknown-model', message: check.message } }, { status: 400 })
              liveFallback = { provider: fRoute.provider, model: fRoute.model }
            }
          }

          if (Object.prototype.hasOwnProperty.call(body, 'plannerReadOnly')) {
            if (typeof body.plannerReadOnly !== 'boolean') {
              return Response.json({ ok: false, error: { code: 'invalid-config', message: 'plannerReadOnly must be a boolean' } }, { status: 400 })
            }
            livePlannerReadOnly = body.plannerReadOnly
          }

          if (Object.prototype.hasOwnProperty.call(body, 'plannerAllowedTools')) {
            const tools = sanitizeToolList(body.plannerAllowedTools)
            if (!tools) {
              return Response.json({ ok: false, error: { code: 'invalid-config', message: 'plannerAllowedTools must be an array of strings' } }, { status: 400 })
            }
            livePlannerAllowedTools = tools
            rebuildDeniedSet()
          }

          if (Object.prototype.hasOwnProperty.call(body, 'workerTimeoutSec')) {
            if (typeof body.workerTimeoutSec !== 'number' || !Number.isFinite(body.workerTimeoutSec)) {
              return Response.json({ ok: false, error: { code: 'invalid-config', message: 'workerTimeoutSec must be a number' } }, { status: 400 })
            }
            liveWorkerTimeoutSec = integerOr(Math.round(body.workerTimeoutSec), liveWorkerTimeoutSec, 10, 7200)
          }

          if (Object.prototype.hasOwnProperty.call(body, 'maxWorkersPerTurn')) {
            if (typeof body.maxWorkersPerTurn !== 'number' || !Number.isFinite(body.maxWorkersPerTurn)) {
              return Response.json({ ok: false, error: { code: 'invalid-config', message: 'maxWorkersPerTurn must be a number' } }, { status: 400 })
            }
            liveMaxWorkersPerTurn = integerOr(Math.round(body.maxWorkersPerTurn), liveMaxWorkersPerTurn, 1, 32)
          }

          if (activePreset !== 'default' && Object.prototype.hasOwnProperty.call(savedPresets, activePreset)) {
            if (
              Object.prototype.hasOwnProperty.call(body, 'planner')
              || Object.prototype.hasOwnProperty.call(body, 'worker')
              || Object.prototype.hasOwnProperty.call(body, 'fallback')
            ) {
              savedPresets = {
                ...savedPresets,
                [activePreset]: {
                  planner: savedDefaultPlanner,
                  worker: savedDefaultWorker,
                  fallback: liveFallback,
                },
              }
            }
          }

          persistDefaults()
          return Response.json({ ok: true, value: { ...settingsSnapshot(), saved: true } }, { headers: { 'cache-control': 'no-store' } })
        },
      }), 'dual-model-orchestrator: settings route')
      return undefined
    })
  }

  logInfo(`active defaultWorker=${formatRoute(effectiveDefaultWorker())} plannerReadOnly=${livePlannerReadOnly} timeout=${liveWorkerTimeoutSec}s maxWorkersPerTurn=${liveMaxWorkersPerTurn}`)
}

export const __test = Object.freeze({
  DEFAULT_CONFIG,
  DEFAULT_DENIED_PLANNER_TOOLS,
  FALLBACK_FAILURE_CODES,
  VALID_PHASES,
  VALID_OUTCOMES,
  PROJECTION_KEY,
  COMMAND_NAME,
  TOOL_NAME,
  SETTINGS_ROUTE,
  routesEqual,
  extractFailureCode,
  describeRouteFailure,
  dualModelStateSchema,
  dualModelViewSchema,
})
