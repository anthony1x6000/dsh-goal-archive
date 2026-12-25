/**
 * Archive a top-level DeepSeek Harness session automatically when its goal
 * completes and its agent goes idle with no further work pending.
 *
 * A completed goal is only the signal: the archive waits for the closing
 * turn, an empty inbox, and no intervening direct human input. Work owned by
 * jobs, subagents, or schedules is left to the workspace registry, which
 * refuses and logs archival until that work ends. Archived sessions are
 * already skipped by idle compaction, so finishing a goal saves tokens.
 *
 * @module dsh-goal-archive
 */

export const name = 'goal-archive'
export const inject = ['agents']

export function apply(ctx) {
  // Exact live agent -> the completed goal id that armed its archive.
  const pending = new Map()

  const forget = (agent) => {
    pending.delete(agent)
  }

  const warn = (agent, error) => {
    const sessionId = agent?.session?.header?.id ?? agent?.id ?? 'unknown'
    const detail = error instanceof Error ? error.message : String(error)
    ctx.logger.warn(`goal archive: could not archive session "${sessionId}": ${detail}`)
  }

  const archiveOnIdle = (agent) => {
    const armed = pending.get(agent)
    if (armed === undefined) return

    if (ctx.agents.get(agent.id) !== agent) {
      forget(agent)
      return
    }
    if (agent.session?.header?.origin === 'subagent') {
      forget(agent)
      return
    }

    // A queued human message cancels even if its insert event was missed.
    // Any other queued work means the turn is not settled yet: hold the
    // marker for the next idle instead of archiving early.
    const queued = [...(agent.inbox?.nextTurn ?? []), ...(agent.inbox?.nextStep ?? [])]
    if (queued.length > 0) {
      if (queued.some(message => message?.source?.kind === 'user')) forget(agent)
      return
    }

    let goals
    let registry
    try {
      goals = ctx.get('goals')
      registry = ctx.get('workspaceRegistry')
    } catch (error) {
      warn(agent, error)
      forget(agent)
      return
    }
    if (goals === undefined || registry === undefined) {
      forget(agent)
      return
    }

    let current
    try {
      current = goals.get(agent)
    } catch (error) {
      warn(agent, error)
      forget(agent)
      return
    }
    if (current === undefined || current.phase !== 'complete' || current.id !== armed.goalId) {
      forget(agent)
      return
    }

    const sessionId = agent.session?.header?.id ?? agent.id
    let archived = []
    try {
      archived = registry.archivedSessionIds ?? []
    } catch (error) {
      warn(agent, error)
      forget(agent)
      return
    }
    if (archived.includes(sessionId)) {
      forget(agent)
      return
    }

    // Consume the marker before the asynchronous write so a repeated idle
    // cannot start a second archive; a refusal is reported and not retried.
    forget(agent)
    let task
    try {
      task = registry.archiveSession(sessionId)
    } catch (error) {
      warn(agent, error)
      return
    }
    Promise.resolve(task).then(
      () => ctx.logger.info(`goal archive: archived session "${sessionId}"`),
      (error) => warn(agent, error),
    )
  }

  ctx.on('goal/changed', ({ agent, change }) => {
    const current = change?.goal
    if (current === undefined || current.phase !== 'complete') {
      forget(agent)
      return
    }
    if (change.operation === 'complete') {
      pending.set(agent, { goalId: current.id })
      return
    }
    // Editing a completed goal keeps it complete. Any other operation that
    // reports a complete goal is not a completion (for example a guest edit)
    // and only keeps an existing marker for the same goal alive.
    if (pending.get(agent)?.goalId !== current.id) forget(agent)
  })

  const cancelOnHumanMessage = (agent, message) => {
    if (message?.source?.kind === 'user') forget(agent)
  }

  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') archiveOnIdle(agent)
  })

  ctx.on('agent/inbox/inserted', ({ agent, message }) => cancelOnHumanMessage(agent, message))

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'user/message') return
    if (event.data?.source?.kind !== 'user') return
    const agent = ctx.agents.get(session?.header?.id ?? session?.id)
    if (agent !== undefined) forget(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => forget(agent))

  ctx.effect(() => () => pending.clear(), 'goal-archive lifecycle')
}
