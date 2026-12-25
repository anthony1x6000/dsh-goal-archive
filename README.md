# dsh-goal-archive

Archive a DeepSeek Harness session automatically when its goal finishes.

When an agent marks its goal complete, the session is done but usually still
stays in the sidebar. This plugin watches goal completion and, once the closing
turn has ended and the agent is idle, adds that session to the host archive set.
Archived sessions are already skipped by idle compaction, so finished goals
also cost fewer tokens.

## Install

```sh
dsh plugin --profile web add "github:anthony1x6000/dsh-goal-archive#main"
```

or install it from **Plugins** > **Add plugin** with the package directory or
repository.

## When a session is archived

All of these must hold at the moment the agent reports `idle`:

- the most recent goal event marked the current goal `complete`;
- the agent is the exact live agent for its session and is still idle;
- the session is not a subagent (`origin !== 'subagent'`);
- neither inbox queue has pending work;
- the session is not already archived;
- no direct human message arrived after the completion, either in the durable
  session log or in the inbox.

Non-human messages do not cancel archival: the model's wrap-up notice, goal
continuation rounds, scheduled deliveries, runtime context, and retries all
leave the pending archive armed. A direct human message (source kind `user`)
cancels it, and running the goal again, pausing it, blocking it, clearing it,
or replacing it with a new goal also cancels it.

If queued non-human work is waiting when the agent first goes idle, the archive
waits for the next idle with an empty inbox.

## Limits

- Top-level sessions only. Subagent sessions are never archived.
- Already archived sessions are left alone.
- The plugin does not stop work. If a job, subagent, or scheduled task owned by
  the session is still active, the workspace registry refuses the archive; the
  refusal is logged and the session stays where it is.
- Manually unarchiving a session sticks: the plugin has no hidden state and
  will not archive it again until another goal completes there.
- No configuration options, no tools, no model-visible prompts, and no extra
  model requests.
- It relies on the `goals` and `workspaceRegistry` host services. Where either
  is absent it does nothing.
- When the plugin is disabled, nothing is archived.

## Develop

`npm test` uses `node:test` with a fake host context; CI runs it on Node 24.
