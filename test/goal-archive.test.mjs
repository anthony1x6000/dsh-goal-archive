import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, inject } from '../index.js'

// Flush the promise chain around a started archive without timers.
const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

function makeAgent(id, { origin, status = 'idle', nextTurn = [], nextStep = [] } = {}) {
  return {
    id,
    status,
    session: { id, header: { id, ...(origin === undefined ? {} : { origin }) } },
    inbox: { nextTurn, nextStep },
  }
}

function makeGoals() {
  const current = new Map()
  return {
    current,
    set(agent, goal) {
      if (goal === undefined) current.delete(agent)
      else current.set(agent, goal)
    },
    get(agent) {
      return current.get(agent)
    },
  }
}

function makeRegistry() {
  const archived = []
  const calls = []
  let failure
  const registry = {
    calls,
    get archived() {
      return archived
    },
    get archivedSessionIds() {
      return archived
    },
    fail(error) {
      failure = error
    },
    archiveSession(id) {
      calls.push(id)
      if (failure !== undefined) return Promise.reject(failure)
      if (!archived.includes(id)) archived.push(id)
      return Promise.resolve()
    },
  }
  return registry
}

function fakeHost({ goals, registry, agents = new Map() } = {}) {
  const handlers = new Map()
  const cleanups = []
  const logs = { info: [], warn: [] }
  const ctx = {
    logger: {
      info: (...args) => logs.info.push(args.map(String).join(' ')),
      warn: (...args) => logs.warn.push(args.map(String).join(' ')),
    },
    agents: {
      get(id) {
        return agents.get(id)
      },
      list() {
        return [...agents.values()]
      },
    },
    on(event, handler) {
      const set = handlers.get(event) ?? new Set()
      handlers.set(event, set)
      set.add(handler)
      const off = () => set.delete(handler)
      cleanups.push(off)
      return off
    },
    get(name) {
      if (name === 'goals') return (typeof goals === 'function' ? goals() : goals) ?? undefined
      if (name === 'workspaceRegistry') return (typeof registry === 'function' ? registry() : registry) ?? undefined
      return undefined
    },
    effect(setup) {
      const result = setup()
      if (typeof result === 'function') cleanups.push(result)
    },
    dispose() {
      for (const cleanup of cleanups.splice(0).reverse()) cleanup()
    },
  }
  const emit = (event, ...args) => {
    for (const handler of [...(handlers.get(event) ?? [])]) handler(...args)
  }
  return { ctx, logs, emit, agents, handlers }
}

const goal = (id = 'g1', phase = 'complete', revision = 2) => ({
  id,
  revision,
  objective: 'ship it',
  phase,
  maxGoalRounds: 10,
  roundsStarted: 0,
  createdAt: 1,
  updatedAt: 2,
  activation: phase === 'complete' ? 'disarmed' : 'armed',
})

const change = (operation, current) => ({
  operation,
  ref: { id: current?.id ?? 'g1', revision: current?.revision ?? 1 },
  ...(current === undefined ? {} : { goal: current }),
})

function setup(overrides = {}) {
  const agents = new Map()
  const goals = makeGoals()
  const registry = makeRegistry()
  const host = fakeHost({ goals, registry, agents, ...overrides })
  apply(host.ctx, {})
  return { ...host, goals, registry }
}

function addAgent(host, id, options) {
  const agent = makeAgent(id, options)
  host.agents.set(id, agent)
  return agent
}

function completeGoal(host, agent, current = goal()) {
  host.goals.set(agent, current)
  host.emit('goal/changed', { agent, change: change('complete', current) })
}

function idle(host, agent) {
  agent.status = 'idle'
  host.emit('agent/status', { agent, status: 'idle' })
}

function running(host, agent) {
  agent.status = 'running'
  host.emit('agent/status', { agent, status: 'running' })
}

function userMessage(host, agent, source, { inbox = false } = {}) {
  const message = { id: 'm1', role: 'user', content: [], source }
  if (inbox) {
    host.emit('agent/inbox/inserted', { agent, message })
    return
  }
  host.emit('session/event', agent.session, { type: 'user/message', data: message })
}

test('the plugin injects the agent registry it reads', () => {
  assert.ok(inject.includes('agents'))
})

test('a goal completed mid-turn is archived only after the agent goes idle', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  completeGoal(host, agent)
  assert.deepEqual(host.registry.calls, [], 'no archive call while the turn is still running')

  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, ['s1'])
  assert.deepEqual(host.registry.archived, ['s1'])
  assert.equal(host.logs.info.length, 1)
  assert.match(host.logs.info[0], /s1/)
  assert.equal(host.logs.warn.length, 0)
})

test('inbox work defers archival and a later idle archives once the inbox is empty', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  completeGoal(host, agent)
  // The goal-round wrap-up notice is non-human: it must neither cancel the
  // marker nor let the idle boundary with work queued archive early.
  agent.inbox.nextStep.push({ id: 'wrap-up', source: { kind: 'tool-goal' } })
  userMessage(host, agent, { kind: 'tool-goal' }, { inbox: true })
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, [])

  agent.inbox.nextStep.length = 0
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, ['s1'])
})

test('both inbox queues delay archival until empty', async () => {
  for (const queue of ['nextTurn', 'nextStep']) {
    const host = setup()
    const agent = addAgent(host, 's1', { status: 'running' })
    completeGoal(host, agent)
    agent.inbox[queue].push({ id: 'pending', source: { kind: 'schedule' } })
    idle(host, agent)
    await flush()
    assert.deepEqual(host.registry.calls, [], `${queue} must delay archive`)

    agent.inbox[queue].length = 0
    idle(host, agent)
    await flush()
    assert.deepEqual(host.registry.calls, ['s1'])
  }
})

test('repeated idle and duplicate completion events archive at most once', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  const completed = goal()
  completeGoal(host, agent, completed)
  completeGoal(host, agent, completed)
  idle(host, agent)
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, ['s1'])
})

test('running status never archives even with a pending marker', async () => {
  const host = setup()
  const agent = addAgent(host, 's1')
  completeGoal(host, agent)
  running(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, [])
})

test('a direct human message in the durable session log cancels a pending archive', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  completeGoal(host, agent)
  userMessage(host, agent, { kind: 'user' })
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, [])
})

test('a direct human message entering the inbox cancels a pending archive', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  completeGoal(host, agent)
  userMessage(host, agent, { kind: 'user' }, { inbox: true })
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, [])
})

test('non-human user/message sources do not cancel a pending archive', async () => {
  for (const source of [
    { kind: 'tool-goal', form: 'notice', summary: 'complete: ship it' },
    { kind: 'goal', goalId: 'g1', revision: 2, round: 1 },
    { kind: 'schedule' },
    { kind: 'runtime-context' },
    { kind: 'retry' },
  ]) {
    const host = setup()
    const agent = addAgent(host, 's1', { status: 'running' })
    completeGoal(host, agent)
    userMessage(host, agent, source)
    userMessage(host, agent, source, { inbox: true })
    idle(host, agent)
    await flush()
    assert.deepEqual(host.registry.calls, ['s1'], `${source.kind} must not cancel`)
  }
})

test('a direct human completion without a wrap-up notice still archives on idle', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  userMessage(host, agent, { kind: 'user' })
  completeGoal(host, agent)
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, ['s1'])
})

test('a newer human message after completion cancels even if the goal stays complete', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  completeGoal(host, agent)
  userMessage(host, agent, { kind: 'user' })
  running(host, agent)
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, [])
})

test('a goal that is replaced, cleared, paused or otherwise no longer complete does not archive', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  completeGoal(host, agent)
  const replacement = goal('g2', 'active', 1)
  host.goals.set(agent, replacement)
  host.emit('goal/changed', { agent, change: change('create', replacement) })
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, [])

  const host2 = setup()
  const agent2 = addAgent(host2, 's2', { status: 'running' })
  completeGoal(host2, agent2)
  host2.goals.set(agent2, undefined)
  host2.emit('goal/changed', { agent: agent2, change: change('clear') })
  idle(host2, agent2)
  await flush()
  assert.deepEqual(host2.registry.calls, [])
})

test('editing a completed goal keeps the pending archive; a mismatched live goal id does not archive', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  completeGoal(host, agent)
  const edited = goal('g1', 'complete', 3)
  host.goals.set(agent, edited)
  host.emit('goal/changed', { agent, change: change('edit', edited) })
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, ['s1'])

  const host2 = setup()
  const agent2 = addAgent(host2, 's2', { status: 'running' })
  completeGoal(host2, agent2)
  host2.goals.set(agent2, goal('other', 'complete', 1))
  idle(host2, agent2)
  await flush()
  assert.deepEqual(host2.registry.calls, [])
})

test('a completed goal that goes active again before idle does not archive', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  completeGoal(host, agent)
  host.goals.set(agent, goal('g1', 'active', 2))
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, [])
})

test('subagent sessions are never archived', async () => {
  const host = setup()
  const agent = addAgent(host, 'child', { origin: 'subagent', status: 'running' })
  completeGoal(host, agent)
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, [])
})

test('an already archived session is skipped and its marker is consumed', async () => {
  const host = setup()
  host.registry.archived.push('s1')
  const agent = addAgent(host, 's1', { status: 'running' })
  completeGoal(host, agent)
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, [])
})

test('manual unarchive does not cause rearchival without a new completion', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  completeGoal(host, agent)
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, ['s1'])
  host.registry.archived.length = 0 // simulate a manual unarchive
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, ['s1'])
})

test('archive refusal is caught and logged, leaving the session unarchived', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  host.registry.fail(new Error('session is active: job'))
  completeGoal(host, agent)
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, ['s1'])
  assert.equal(host.registry.archived.length, 0)
  assert.equal(host.logs.warn.length, 1)
  assert.match(host.logs.warn[0], /s1/)
  assert.match(host.logs.warn[0], /session is active/)
})

test('a synchronous archive failure is caught and logged too', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  host.registry.archiveSession = () => {
    throw new Error('registry not ready')
  }
  completeGoal(host, agent)
  idle(host, agent)
  await flush()
  assert.equal(host.logs.warn.length, 1)
  assert.match(host.logs.warn[0], /registry not ready/)
})

test('missing optional services are a harmless no-op', async () => {
  const host = setup({ goals: null })
  const agent = addAgent(host, 's1', { status: 'running' })
  host.emit('goal/changed', { agent, change: change('complete', goal()) })
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, [])
  assert.equal(host.logs.warn.length, 0)

  const host2 = setup({ registry: null })
  const agent2 = addAgent(host2, 's2', { status: 'running' })
  completeGoal(host2, agent2)
  idle(host2, agent2)
  await flush()
  assert.equal(host2.logs.warn.length, 0)
})

test('a goals service without a current goal is a no-op', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  host.goals.set(agent, goal())
  host.emit('goal/changed', { agent, change: change('complete', goal()) })
  host.goals.set(agent, undefined)
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, [])
})

test('a stale agent object with the same id is not archived', async () => {
  const host = setup()
  const stale = makeAgent('s1', { status: 'running' })
  const live = addAgent(host, 's1')
  completeGoal(host, stale)
  idle(host, stale)
  await flush()
  assert.deepEqual(host.registry.calls, [])
  assert.equal(host.agents.get('s1'), live)
})

test('agent disposal forgets the pending marker', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  completeGoal(host, agent)
  host.emit('agent/disposed', { agent })
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, [])
})

test('plugin disposal removes listeners and forgets pending markers', async () => {
  const host = setup()
  const agent = addAgent(host, 's1', { status: 'running' })
  completeGoal(host, agent)
  host.ctx.dispose()
  idle(host, agent)
  await flush()
  assert.deepEqual(host.registry.calls, [])

  // Even a fresh completion after disposal cannot arm the unloaded plugin.
  const other = addAgent(host, 's2', { status: 'running' })
  completeGoal(host, other)
  idle(host, other)
  await flush()
  assert.deepEqual(host.registry.calls, [])
})

test('repeating idle before the asynchronous archive settles archives once', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const host = setup()
  host.registry.archiveSession = (id) => {
    host.registry.calls.push(id)
    return gate
  }
  const agent = addAgent(host, 's1', { status: 'running' })
  completeGoal(host, agent)
  idle(host, agent)
  idle(host, agent)
  assert.deepEqual(host.registry.calls, ['s1'])
  release()
  await flush()
})
