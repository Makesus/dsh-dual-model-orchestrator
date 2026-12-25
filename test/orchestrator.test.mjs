import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  __test,
  apply,
  applyDualModelProjection,
  buildWorkerBrief,
  dualModelProjectionDefinition,
  effectiveRoute,
  explainDelegationRefusal,
  formatRoute,
  isFallbackFailureCode,
  isHostDepthRefusal,
  normalizeConfig,
  parseDualCommand,
  parseRouteSpec,
  parseWorkerHandBack,
  selectFallbackRoute,
} from '../index.js'

function createFakeHarness({ config = {}, llmModels = null } = {}) {
  const disposers = []
  let projectionDef = null
  let commandDef = null
  let toolGuard = null
  let toolDef = null
  let promptSection = null
  const fetchRoutes = new Map()
  const activations = []
  const logs = []

  const sessionState = new WeakMap()
  function foldSession(session) {
    let state = dualModelProjectionDefinition.init()
    for (const event of session.events) {
      state = dualModelProjectionDefinition.apply(state, event)
    }
    sessionState.set(session, state)
    return state
  }

  const ctx = {
    logger: {
      info: (m) => logs.push(['info', m]),
      warn: (m) => logs.push(['warn', m]),
    },
    effect(fn) {
      const gen = fn()
      if (gen && typeof gen[Symbol.iterator] === 'function') {
        for (const item of gen) {
          if (typeof item === 'function') disposers.push(item)
        }
      }
    },
    get(name) {
      if (name === 'llm' && llmModels !== null) {
        return {
          async listModels(provider) {
            return (llmModels[provider] ?? []).map((id) => ({ id }))
          },
        }
      }
      return undefined
    },
    inject(deps, fn) {
      if (deps.includes('connection')) {
        const cCtx = {
          connection: {
            fetch: {
              register(route) {
                fetchRoutes.set(route.path, route)
                return () => fetchRoutes.delete(route.path)
              },
            },
          },
          effect(fn2) {
            const d = fn2()
            if (typeof d === 'function') disposers.push(d)
          },
        }
        fn(cCtx)
      }
    },
    sessionProjections: {
      async register(def) {
        projectionDef = def
        return { dispose() {} }
      },
      getProjections(session) {
        const state = foldSession(session)
        return {
          values: {
            [projectionDef.key]: projectionDef.wire.view(state),
          },
        }
      },
    },
    commands: {
      register(def) {
        commandDef = def
        return () => { commandDef = null }
      },
    },
    tools: {
      guard(fn) {
        toolGuard = fn
        return () => { toolGuard = null }
      },
      register(def) {
        toolDef = def
        return () => { toolDef = null }
      },
    },
    systemPrompt: {
      section(def) {
        promptSection = def
        return () => { promptSection = null }
      },
    },
    subagents: {
      async startActivation(spec) {
        activations.push(spec)
        return {
          childId: `child-${activations.length}`,
          result: Promise.resolve({
            stopReason: spec._stopReason ?? 'completed',
            output: [{ type: 'text', text: `done: ${spec.label}` }],
          }),
          async dispose() {},
        }
      },
    },
  }

  function makeSession({ id = 'sess-1', origin = undefined } = {}) {
    const events = []
    return {
      id,
      header: origin ? { origin } : {},
      events,
      snapshotEvents() { return [...events] },
    }
  }

  let seq = 0
  async function runCommand(agent, rawInput) {
    const commandId = `cmd-${++seq}`
    agent.session.events.push({
      seq,
      type: 'command/run',
      data: { commandId, name: 'dual', args: rawInput, source: { kind: 'user' } },
    })
    const result = await commandDef.handler({ commandId, agent, rawInput, attachments: [], signal: new AbortController().signal })
    agent.session.events.push({
      seq: ++seq,
      type: 'command/done',
      data: { commandId, kind: result.kind, text: result.text },
    })
    return result
  }

  function addUserMessage(agent, text) {
    agent.session.events.push({
      seq: ++seq,
      type: 'user/message',
      data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
    })
  }

  return {
    ctx,
    config,
    activations,
    logs,
    fetchRoutes,
    makeSession,
    runCommand,
    addUserMessage,
    getGuard: () => toolGuard,
    getTool: () => toolDef,
    getPrompt: () => promptSection,
    getView: (session) => ctx.sessionProjections.getProjections(session).values.dualModel,
    dispose: () => { for (const d of disposers.reverse()) d() },
  }
}

test('parseRouteSpec & formatRoute handle provider/model[@effort] and objects', () => {
  assert.deepEqual(parseRouteSpec('deepseek-official/deepseek-flash'), {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
  })
  assert.deepEqual(parseRouteSpec('minimax-cn/MiniMax-M3@high'), {
    provider: 'minimax-cn',
    model: 'MiniMax-M3',
    reasoningEffort: 'high',
  })
  assert.deepEqual(parseRouteSpec({ provider: 'a', model: 'b', effort: 'low' }), {
    provider: 'a',
    model: 'b',
    reasoningEffort: 'low',
  })
  assert.equal(parseRouteSpec('invalid'), null)
  assert.equal(parseRouteSpec('/model'), null)
  assert.equal(parseRouteSpec('provider/'), null)
  assert.equal(formatRoute({ provider: 'p', model: 'm', reasoningEffort: 'max' }), 'p/m@max')
  assert.equal(formatRoute(null), '(未设置)')
})

test('normalizeConfig applies defaults and bounds', () => {
  const cfg = normalizeConfig({
    worker: 'minimax-cn/MiniMax-M3@high',
    plannerReadOnly: false,
    plannerAllowedTools: ['pwsh', 'pwsh', '  '],
    workerTimeoutSec: 5,
    maxWorkersPerTurn: 999,
    defaultsFile: false,
  })
  assert.deepEqual(cfg.worker, { provider: 'minimax-cn', model: 'MiniMax-M3', reasoningEffort: 'high' })
  assert.equal(cfg.plannerReadOnly, false)
  assert.deepEqual(cfg.plannerAllowedTools, ['pwsh'])
  assert.equal(cfg.workerTimeoutSec, 10)
  assert.equal(cfg.maxWorkersPerTurn, 32)
  assert.equal(cfg.defaultsFile, '')
})

test('parseDualCommand covers all subcommands', () => {
  assert.deepEqual(parseDualCommand(''), { action: 'status' })
  assert.deepEqual(parseDualCommand('status'), { action: 'status' })
  assert.deepEqual(parseDualCommand('off'), { action: 'off' })
  assert.deepEqual(parseDualCommand('on'), { action: 'on', worker: null, saveDefault: false })
  assert.deepEqual(parseDualCommand('on p/m@low default'), {
    action: 'on',
    worker: { provider: 'p', model: 'm', reasoningEffort: 'low' },
    saveDefault: true,
  })
  assert.deepEqual(parseDualCommand('worker p/m default'), {
    action: 'worker',
    worker: { provider: 'p', model: 'm' },
    saveDefault: true,
  })
  assert.deepEqual(parseDualCommand('worker reset'), { action: 'worker_reset' })
  assert.deepEqual(parseDualCommand('default p/m@high'), {
    action: 'default',
    worker: { provider: 'p', model: 'm', reasoningEffort: 'high' },
  })
  assert.deepEqual(parseDualCommand('default reset'), { action: 'default_reset' })
  assert.equal(parseDualCommand('bogus').action, 'invalid')
})

test('projection folds standard events purely and ignores failed commands', () => {
  let state = dualModelProjectionDefinition.init()
  assert.equal(dualModelProjectionDefinition.stateVersion, 3)
  const unchanged = applyDualModelProjection(state, { type: 'assistant/message', data: {} })
  assert.equal(unchanged, state)

  state = applyDualModelProjection(state, { type: 'command/run', data: { commandId: '1', name: 'dual', args: 'on p/m@high' } })
  state = applyDualModelProjection(state, { type: 'command/done', data: { commandId: '1', kind: 'success' } })
  assert.deepEqual(dualModelProjectionDefinition.wire.view(state), {
    enabled: true,
    planner: null,
    worker: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    phase: 'planning',
    dispatchCount: 0,
    replanCount: 0,
    lastOutcome: null,
  })

  // Failed command must NOT overwrite worker or enabled
  state = applyDualModelProjection(state, { type: 'command/run', data: { commandId: '2', name: 'dual', args: 'off' } })
  state = applyDualModelProjection(state, { type: 'command/done', data: { commandId: '2', kind: 'error' } })
  assert.equal(state.enabled, true)
  assert.equal(state.phase, 'planning')

  // Dispatch transitions to executing, tool/result transitions to reviewing and tracks replanCount
  state = applyDualModelProjection(state, { type: 'tool/call', data: { name: 'dispatch_worker' } })
  assert.equal(state.phase, 'executing')
  assert.equal(state.dispatchCount, 1)

  state = applyDualModelProjection(state, {
    type: 'tool/result',
    data: { name: 'dispatch_worker', value: { outcome: 'replan_needed' } },
  })
  assert.equal(state.phase, 'reviewing')
  assert.equal(state.replanCount, 1)
  assert.equal(state.lastOutcome, 'replan_needed')

  // Next user message returns to planning phase
  state = applyDualModelProjection(state, {
    type: 'user/message',
    data: { source: { kind: 'user' } },
  })
  assert.equal(state.phase, 'planning')

  const view = dualModelProjectionDefinition.wire.view(state)
  assert.deepEqual(__test.dualModelViewSchema.parse(view), view)
  assert.deepEqual(__test.dualModelStateSchema.parse(state), state)

  // Off transitions back to idle
  state = applyDualModelProjection(state, { type: 'command/run', data: { commandId: '3', name: 'dual', args: 'off' } })
  state = applyDualModelProjection(state, { type: 'command/done', data: { commandId: '3', kind: 'success' } })
  assert.equal(state.enabled, false)
  assert.equal(state.phase, 'idle')
})

test('parseWorkerHandBack handles tags, case insensitivity, last-tag-wins, and stopReason failures', () => {
  assert.equal(parseWorkerHandBack('all good\n[HAND_BACK: completed]', 'completed'), 'completed')
  assert.equal(parseWorkerHandBack('no tag here', 'completed'), 'completed')
  assert.equal(parseWorkerHandBack('blocked\n[hand_back: REPLAN_NEEDED]', 'completed'), 'replan_needed')
  assert.equal(parseWorkerHandBack('[HAND_BACK: completed]\nwait actually\n[HAND_BACK: needs_decision]', 'completed'), 'needs_decision')
  assert.equal(parseWorkerHandBack('paused\n[HAND_BACK: checkpoint]', 'completed'), 'checkpoint')
  assert.equal(parseWorkerHandBack('crashed', 'error'), 'failed')
  assert.equal(parseWorkerHandBack('[HAND_BACK: completed]', 'error'), 'failed')
  assert.equal(parseWorkerHandBack('[HAND_BACK: replan_needed]', 'error'), 'replan_needed')
})

test('buildWorkerBrief includes execution plan, mode, files, acceptance, replanIf, checkpoint, and hand-back format', () => {
  const brief = buildWorkerBrief({
    task: 'Create hello.txt',
    mode: 'plan_handoff',
    files: ['tmp/hello.txt'],
    acceptance: 'File exists and contains timestamp',
    replanIf: ['tmp directory is read-only'],
    checkpoint: 'After creating hello.txt before running cleanup',
  })
  assert.match(brief, /EXECUTION MODEL/)
  assert.match(brief, /Hand-off mode: plan_handoff/)
  assert.match(brief, /=== EXECUTION PLAN ===/)
  assert.match(brief, /Create hello\.txt/)
  assert.match(brief, /=== TARGET FILES ===/)
  assert.match(brief, /tmp\/hello\.txt/)
  assert.match(brief, /=== VERIFICATION & ACCEPTANCE ===/)
  assert.match(brief, /File exists and contains timestamp/)
  assert.match(brief, /=== RE-PLAN \/ HAND-BACK CONDITIONS ===/)
  assert.match(brief, /tmp directory is read-only/)
  assert.match(brief, /=== REVIEW CHECKPOINT ===/)
  assert.match(brief, /After creating hello\.txt before running cleanup/)
  assert.match(brief, /\[HAND_BACK: completed\]/)
  assert.match(brief, /\[HAND_BACK: replan_needed\]/)
  assert.match(brief, /\[HAND_BACK: needs_decision\]/)
  assert.match(brief, /\[HAND_BACK: checkpoint\]/)
})

test('dispatch_worker emits outcome and [plan review] guidance on replan_needed hand-back', async () => {
  const h = createFakeHarness({
    llmModels: { 'deepseek-official': ['deepseek-flash'] },
  })
  h.ctx.subagents.startActivation = async (spec) => {
    h.activations.push(spec)
    return {
      childId: 'child-replan',
      result: Promise.resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'Assumption failed.\n[HAND_BACK: replan_needed]' }],
      }),
      async dispose() {},
    }
  }
  await apply(h.ctx, { worker: 'deepseek-official/deepseek-flash', defaultsFile: false })
  const root = { session: h.makeSession({ id: 'root-rp' }) }
  await h.runCommand(root, 'on')
  h.addUserMessage(root, 'refactor module')
  const tool = h.getTool()
  const out = await tool.execute(
    { task: 'step 1', mode: 'plan_handoff', replanIf: ['missing export'] },
    { agent: root, signal: new AbortController().signal },
  )
  assert.equal(out.outcome, 'replan_needed')
  assert.equal(out.mode, 'plan_handoff')
  assert.equal(out.isError, undefined)
  const rendered = tool.output.render({}, out)
  assert.match(rendered[0].text, /\[plan review\]/)
  assert.match(rendered[0].text, /Outcome: replan_needed/)
  h.dispose()
})

test('getSessionState falls back to ctx.sessionProjections.stateOf when getProjections is unavailable', async () => {
  const h = createFakeHarness()
  const stateMap = new WeakMap()
  h.ctx.sessionProjections = {
    async register(def) {
      return { dispose() {} }
    },
    stateOf(session) {
      return stateMap.get(session)
    },
  }
  await apply(h.ctx, { defaultsFile: false })
  const root = { session: h.makeSession({ id: 'root-stateof' }) }
  stateMap.set(root.session, {
    enabled: true,
    planner: null,
    worker: { provider: 'deepseek-official', model: 'deepseek-flash' },
    phase: 'reviewing',
    dispatchCount: 3,
    replanCount: 1,
    lastOutcome: 'checkpoint',
  })
  assert.match(String(h.getGuard()({ agent: root, name: 'write' })), /只读护栏/)
  const status = await h.runCommand(root, 'status')
  assert.equal(status.kind, 'success')
  assert.match(status.text, /当前阶段：reviewing/)
  assert.match(status.text, /回退\/重规划：1 次/)
  assert.match(status.text, /上次结果：checkpoint/)
  h.dispose()
})

test('apply wires command, read-only guard, dispatch_worker, and default persistence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dual-orch-'))
  const defaultsFile = join(dir, 'defaults.json')
  try {
    const h = createFakeHarness({
      llmModels: {
        'deepseek-official': ['deepseek-flash'],
        'minimax-cn': ['MiniMax-M3'],
      },
    })
    await apply(h.ctx, {
      worker: 'deepseek-official/deepseek-flash',
      plannerAllowedTools: ['pwsh'],
      maxWorkersPerTurn: 2,
      defaultsFile,
    })

    let activeModel = { provider: 'deepseek-official', model: 'deepseek-flash' }
    const root = {
      session: h.makeSession({ id: 'root-1' }),
      model: {
        current: () => ({ ...activeModel }),
        select: (sel) => { activeModel = { ...sel } },
      },
    }
    const child = { session: h.makeSession({ id: 'child-1', origin: 'subagent' }) }

    // Disabled by default: write allowed, dispatch_worker blocked
    assert.equal(h.getGuard()({ agent: root, name: 'write' }), undefined)
    assert.match(String(h.getGuard()({ agent: root, name: 'dispatch_worker' })), /未开启/)

    // Enable dual-model mode
    const onRes = await h.runCommand(root, 'on')
    assert.equal(onRes.kind, 'success')
    assert.equal(h.getView(root.session).enabled, true)

    // Root planner is read-only (except plannerAllowedTools=['pwsh'] and dispatch_worker)
    assert.match(String(h.getGuard()({ agent: root, name: 'write' })), /只读护栏/)
    assert.match(String(h.getGuard()({ agent: root, name: 'edit' })), /只读护栏/)
    assert.equal(h.getGuard()({ agent: root, name: 'pwsh' }), undefined)
    assert.equal(h.getGuard()({ agent: root, name: 'dispatch_worker' }), undefined)

    // Subagent worker is NEVER blocked
    assert.equal(h.getGuard()({ agent: child, name: 'write' }), undefined)
    assert.equal(h.getGuard()({ agent: child, name: 'edit' }), undefined)

    // Reject unknown model route
    const badRes = await h.runCommand(root, 'worker deepseek-official/no-such-model')
    assert.equal(badRes.kind, 'error')

    // Set worker AND persist as default for new sessions
    const setRes = await h.runCommand(root, 'worker minimax-cn/MiniMax-M3 default')
    assert.equal(setRes.kind, 'success')
    const persisted = JSON.parse(readFileSync(defaultsFile, 'utf8'))
    assert.deepEqual(persisted.worker, { provider: 'minimax-cn', model: 'MiniMax-M3' })

    // Dispatch worker uses chosen model and spawns isolated subagent
    h.addUserMessage(root, 'do task 1')
    const tool = h.getTool()
    const out1 = await tool.execute(
      { task: 'write hello', title: 'Write hello', files: ['hello.txt'], acceptance: 'exists' },
      { agent: root, signal: new AbortController().signal },
    )
    assert.equal(out1.worker, 'minimax-cn/MiniMax-M3')
    assert.equal(out1.stopReason, 'completed')
    assert.equal(h.activations.length, 1)
    assert.equal(h.activations[0].provider, 'spawn')
    assert.equal(h.activations[0].delivery, 'caller')
    assert.deepEqual(h.activations[0].agentOptions, { provider: 'minimax-cn', model: 'MiniMax-M3' })

    // Second dispatch allowed, third hits maxWorkersPerTurn=2
    await tool.execute({ task: 'second' }, { agent: root, signal: new AbortController().signal })
    await assert.rejects(
      () => tool.execute({ task: 'third' }, { agent: root, signal: new AbortController().signal }),
      /上限/,
    )

    // New user message resets turn budget
    h.addUserMessage(root, 'do task 2')
    const out3 = await tool.execute({ task: 'after reset' }, { agent: root, signal: new AbortController().signal })
    assert.equal(out3.stopReason, 'completed')

    // Defaults HTTP route GET & POST
    const defaultsRoute = h.fetchRoutes.get('/api/dual-orchestrator/defaults')
    assert.ok(defaultsRoute)
    const getResp = await defaultsRoute.fetch(new Request('http://local/api/dual-orchestrator/defaults', { method: 'GET' }))
    const getJson = await getResp.json()
    assert.equal(getJson.ok, true)
    assert.deepEqual(getJson.value.worker, { provider: 'minimax-cn', model: 'MiniMax-M3' })

    // Set separated planner model AND persist default
    const planRes = await h.runCommand(root, 'planner minimax-cn/MiniMax-M3 default')
    assert.equal(planRes.kind, 'success')
    assert.deepEqual(activeModel, { provider: 'minimax-cn', model: 'MiniMax-M3' })
    assert.deepEqual(h.getView(root.session).planner, { provider: 'minimax-cn', model: 'MiniMax-M3' })

    // Off restores single-model behavior AND original DSH model
    await h.runCommand(root, 'off')
    assert.equal(h.getView(root.session).enabled, false)
    assert.deepEqual(activeModel, { provider: 'deepseek-official', model: 'deepseek-flash' })
    assert.equal(h.getGuard()({ agent: root, name: 'write' }), undefined)

    h.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fallback selection rules match dsh-agent-teams invariants', () => {
  assert.equal(isFallbackFailureCode('QUOTA'), true)
  assert.equal(isFallbackFailureCode('RATE_LIMIT'), true)
  assert.equal(isFallbackFailureCode('ACCOUNT_QUOTA'), true)
  assert.equal(isFallbackFailureCode('ACCOUNT_TOKEN_INVALID'), true)
  assert.equal(isFallbackFailureCode('UNKNOWN_RANDOM_ERROR'), false)

  const primary = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' }
  const fallback = { provider: 'openai', model: 'gpt-5.5' }

  const switched = selectFallbackRoute(primary, fallback, 'RATE_LIMIT', false)
  assert.equal(switched.retry, true)
  assert.equal(switched.switched, true)
  assert.deepEqual(switched.selection, { provider: 'openai', model: 'gpt-5.5' })

  // Never retry twice
  const second = selectFallbackRoute(switched.selection, fallback, 'RATE_LIMIT', true)
  assert.equal(second.retry, false)
  assert.equal(second.switched, true)

  // Never fallback on non-recoverable code
  const nonRecoverable = selectFallbackRoute(primary, fallback, 'BAD_REQUEST', false)
  assert.equal(nonRecoverable.retry, false)
  assert.equal(nonRecoverable.switched, false)

  // Never fallback to identical route
  const same = selectFallbackRoute(primary, { provider: 'deepseek-official', model: 'deepseek-flash' }, 'QUOTA', false)
  assert.equal(same.retry, false)

  // effectiveRoute drops primary reasoningEffort when fallback is active
  assert.deepEqual(effectiveRoute(primary, true), { provider: 'deepseek-official', model: 'deepseek-flash' })
  assert.deepEqual(effectiveRoute(primary, false), primary)

  // normalizeConfig strips reasoningEffort from fallback
  const cfg = normalizeConfig({ fallback: 'openai/gpt-5.5@high', defaultsFile: false })
  assert.deepEqual(cfg.fallback, { provider: 'openai', model: 'gpt-5.5' })
})

test('explainDelegationRefusal translates Host SubagentDepthError into actionable message', () => {
  const depthErr = Object.assign(new Error('depth exceeded'), {
    name: 'SubagentDepthError',
    attemptedDepth: 2,
    maxDepth: 1,
  })
  assert.equal(isHostDepthRefusal(depthErr), true)
  const translated = explainDelegationRefusal(depthErr)
  assert.match(translated.message, /递归深度 2/)
  assert.match(translated.message, /上限为 1/)
  assert.match(translated.message, /subagent\.maxDepth/)

  const other = new Error('network down')
  assert.equal(isHostDepthRefusal(other), false)
  assert.equal(explainDelegationRefusal(other), other)
})

test('dispatch_worker performs one-shot fallback without leaking primary reasoningEffort and reports active route', async () => {
  const h = createFakeHarness({
    llmModels: {
      'deepseek-official': ['deepseek-flash'],
      'minimax-cn': ['MiniMax-M3'],
    },
  })
  let callIndex = 0
  h.ctx.subagents.startActivation = async (spec) => {
    h.activations.push(spec)
    callIndex += 1
    if (callIndex === 1) {
      return {
        childId: 'child-primary',
        result: Promise.resolve({
          stopReason: 'error',
          diagnostic: 'provider returned RATE_LIMIT',
          output: [{ type: 'text', text: 'rate limited' }],
        }),
        async dispose() {},
      }
    }
    return {
      childId: 'child-fallback',
      result: Promise.resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'completed on fallback' }],
      }),
      async dispose() {},
    }
  }

  await apply(h.ctx, {
    worker: 'deepseek-official/deepseek-flash@high',
    fallback: 'minimax-cn/MiniMax-M3',
    defaultsFile: false,
  })

  const root = { session: h.makeSession({ id: 'root-fb' }) }
  await h.runCommand(root, 'on')
  h.addUserMessage(root, 'run with fallback')
  const tool = h.getTool()
  const out = await tool.execute({ task: 'do work' }, { agent: root, signal: new AbortController().signal })

  assert.equal(h.activations.length, 2)
  assert.deepEqual(h.activations[0].agentOptions, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
  })
  // Fallback must NOT inherit primary reasoningEffort
  assert.deepEqual(h.activations[1].agentOptions, {
    provider: 'minimax-cn',
    model: 'MiniMax-M3',
  })
  assert.equal(out.worker, 'minimax-cn/MiniMax-M3')
  assert.equal(out.requestedWorker, 'deepseek-official/deepseek-flash@high')
  assert.equal(out.fallbackUsed, true)
  assert.equal(out.fallbackReason, 'RATE_LIMIT')
  assert.equal(out.stopReason, 'completed')

  h.dispose()
})

test('validateRoute runs resolveCallConfig, normalizes default effort sentinel, and lists available models', async () => {
  const seenConfigs = []
  const h = createFakeHarness()
  h.ctx.get = (name) => {
    if (name !== 'llm') return undefined
    return {
      async listModels() {
        return [{ id: 'model-a' }, { id: 'model-b' }]
      },
      async resolveCallConfig(cfg) {
        seenConfigs.push(cfg)
        if (cfg.reasoningEffort === 'ultra') {
          throw Object.assign(new Error('unsupported effort'), { code: 'INVALID_CONFIG' })
        }
        return cfg
      },
    }
  }

  await apply(h.ctx, { defaultsFile: false })
  const root = { session: h.makeSession({ id: 'root-val' }) }

  const missing = await h.runCommand(root, 'worker p/nope')
  assert.equal(missing.kind, 'error')
  assert.match(missing.text, /model-a, model-b/)

  const badEffort = await h.runCommand(root, 'worker p/model-a@ultra')
  assert.equal(badEffort.kind, 'error')
  assert.match(badEffort.text, /INVALID_CONFIG/)

  const defaultEffort = await h.runCommand(root, 'worker p/model-a@default')
  assert.equal(defaultEffort.kind, 'success')
  assert.deepEqual(seenConfigs.at(-1), { provider: 'p', model: 'model-a' })

  h.dispose()
})

test('settings HTTP route supports live guard updates, clamping, presets, and persistence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dual-settings-'))
  const defaultsFile = join(dir, 'defaults.json')
  try {
    const h = createFakeHarness({
      llmModels: {
        'deepseek-official': ['deepseek-flash'],
        'minimax-cn': ['MiniMax-M3'],
      },
    })
    await apply(h.ctx, {
      worker: 'deepseek-official/deepseek-flash',
      plannerReadOnly: true,
      defaultsFile,
    })

    const settingsRoute = h.fetchRoutes.get(__test.SETTINGS_ROUTE)
    assert.ok(settingsRoute)

    const root = { session: h.makeSession({ id: 'root-settings' }) }
    await h.runCommand(root, 'on')
    assert.match(String(h.getGuard()({ agent: root, name: 'pwsh' })), /只读护栏/)

    // GET initial snapshot
    const get1 = await (await settingsRoute.fetch(new Request('http://local/api/dual-orchestrator/settings', { method: 'GET' }))).json()
    assert.equal(get1.ok, true)
    assert.equal(get1.value.writable, true)
    assert.equal(get1.value.activePreset, 'default')
    assert.equal(get1.value.plannerReadOnly, true)

    // POST live updates: exempt pwsh, clamp timeout/budget, set planner/worker/fallback, save preset
    const post1 = await (await settingsRoute.fetch(new Request('http://local/api/dual-orchestrator/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        planner: 'deepseek-official/deepseek-flash',
        worker: 'minimax-cn/MiniMax-M3',
        fallback: 'deepseek-official/deepseek-flash@high',
        plannerAllowedTools: ['pwsh'],
        workerTimeoutSec: 99999,
        maxWorkersPerTurn: 0,
        savePreset: {
          name: 'glm-fast',
          planner: 'deepseek-official/deepseek-flash',
          worker: 'minimax-cn/MiniMax-M3',
          fallback: 'deepseek-official/deepseek-flash',
        },
      }),
    }))).json()
    assert.equal(post1.ok, true)
    assert.equal(post1.value.workerTimeoutSec, 7200)
    assert.equal(post1.value.maxWorkersPerTurn, 1)
    assert.deepEqual(post1.value.fallback, { provider: 'deepseek-official', model: 'deepseek-flash' })
    assert.equal(post1.value.activePreset, 'glm-fast')
    assert.ok(post1.value.presets['glm-fast'])

    // Live guard update takes effect immediately without restart
    assert.equal(h.getGuard()({ agent: root, name: 'pwsh' }), undefined)

    // Turn off plannerReadOnly live
    const post2 = await (await settingsRoute.fetch(new Request('http://local/api/dual-orchestrator/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plannerReadOnly: false }),
    }))).json()
    assert.equal(post2.ok, true)
    assert.equal(h.getGuard()({ agent: root, name: 'write' }), undefined)

    // Delete preset resets activePreset back to default
    const post3 = await (await settingsRoute.fetch(new Request('http://local/api/dual-orchestrator/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deletePreset: 'glm-fast' }),
    }))).json()
    assert.equal(post3.ok, true)
    assert.equal(post3.value.activePreset, 'default')
    assert.equal(post3.value.presets['glm-fast'], undefined)

    // Persisted file matches live state
    const persisted = JSON.parse(readFileSync(defaultsFile, 'utf8'))
    assert.equal(persisted.plannerReadOnly, false)
    assert.deepEqual(persisted.plannerAllowedTools, ['pwsh'])
    assert.equal(persisted.workerTimeoutSec, 7200)
    assert.equal(persisted.maxWorkersPerTurn, 1)

    h.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
