# pi-lean-sub

Lean, zero-runtime-dependency subagent orchestration for [Pi](https://pi.dev). Drop-in replacement for `pi-subagents` keeping the features that actually get used while cutting parent prompt footprint by ~59–77%.

- **2 tools** (`subagent`, `subagent_manage`), **2,366 chars (~592 tokens)** total prompt footprint.
- **0 chars** injected in `before_agent_start`, **0 bundled skills/prompts**, **0 runtime dependencies**.
- **In-process child sessions** via Pi's `createAgentSession` — inherits parent registered providers (e.g. `cpa`), instant startup (`noExtensions: true` for builtin-only agents), native `steer`, and persisted JSONL sessions for `resume`.
- **Child-only `contact_supervisor`**: registered only inside child sessions (0 chars in parent); blocking `need_decision` wakes the parent and accepts answers via `subagent_manage({ action: "reply", id, message })`.
- **Child-only `consult`** (opt-in): lets a child ask one configured second model a technical question, at most twice per run (0 chars in parent). See [Consult](#consult-optional).
- **Automatic review** (opt-in): `review: true` has `reviewer` check a child's change, with at most one repair round, before you get the result. See [Automatic review](#automatic-review-optional).
- **Parallel fan-out & git worktrees**: `tasks: [...]` with bounded concurrency (default 4), `groupId`-aware `status`/`stop`, and lean `worktree: true` isolation with `cleanup`.
- **Zero-token TUI**: live collapsible progress tree (`Alt+T`), interactive detail/log inspector (`Alt+S` / `/subagents` with tab autocomplete), and per-agent model configurator (`/subagents-models`) — all 0 prompt tokens.
- **Config compatible**: reads `~/.pi/agent/agents/*.md`, `<project>/.pi/agents/*.md`, and `subagents.agentOverrides` from `~/.pi/agent/settings.json`.

## Install

```bash
pi install npm:pi-lean-sub
```

Or add `"npm:pi-lean-sub"` to `packages` in `~/.pi/agent/settings.json` (remove `npm:pi-subagents` first, since both register `subagent`). Restart the Pi session after swapping: live children from the old package fail and the tool list can shrink mid-session.

## Tools

### `subagent`
`{ agent?, task?, tasks?, resume?, model?, cwd?, worktree?, review?, async?, label? }`

- **Single**: `{ agent: "worker", task: "...", model?, cwd?, worktree?, review?, async? }` (`async` defaults to `true`).
- **Parallel**: `{ tasks: [{ agent, task, model?, cwd?, worktree?, review?, label? }, ...], async? }`.
- **Resume**: `{ resume: "<runId>", task: "follow-up instructions", async? }`.
- Async runs wake the parent automatically via follow-up message on completion or when a child calls `contact_supervisor`.

### `subagent_manage`
`{ action, id?, message?, maxBytes? }`

| Action | Behavior |
|---|---|
| `list` | Lists available agents (with resolved model/thinking) and active/recent runs. |
| `status` | Shows status, output, worktree summary, or pending question for one run (`id`) or all runs. |
| `steer` | Sends mid-run guidance to a running child (`id`, `message`). |
| `reply` | Answers a child's pending `contact_supervisor` question (`id`, `message`). |
| `stop` | Aborts one run (`id`) or all active runs. |
| `logs` | Reads bounded tail of `.pi/subagents/<id>.log` (`maxBytes`, default 16 KiB, max 50 KiB). |
| `cleanup` | Removes a finished run's git worktree (`message: "delete-branch"` also deletes the branch). |

## Built-in orchestration rules

No configuration needed; each rule appears where it applies.

- **Tool declarations:** what a task must contain, worktrees for parallel writers, and that commits stay with the parent (`src/schemas.ts`).
- **Tool results:** after an async launch, do not poll; a shared-directory warning; how to clean up a worktree without losing work.
- **Every child:** stay in scope, and no git history changes, releases or deletions unless the task orders them (`src/child-session.ts`). The built-in `worker` also asks before exceeding a limit that its required checks cannot fit.

## Consult (optional)

Subagents cannot start subagents. `consult({ question })` gives them one bounded exception: a single question to the `consultant` agent and a single answer. It is off until `consultant` has a model of its own, so a child never falls back to the parent's (possibly expensive) model:

```jsonc
// ~/.pi/agent/settings.json, or pick it in /subagents-models
"subagents": { "agentOverrides": { "consultant": { "model": "provider/other-model" } } }
```

- **Who gets it:** agents that list `consult` in `tools`. The built-in `worker` does, and its prompt encourages it for uncertain technical choices. The child cannot choose the model; one from another family than the worker's is most useful.
- **Limits:** 2 calls per run, resumes included, 5 minutes each. The built-in consultant is read-only (`read`, `grep`, `find`, `ls`) and cannot call `consult` or `contact_supervisor`.
- **Result:** advice marked as unverified; the child tests it and decides. A failure, timeout, or empty answer returns "No advice" and the child continues.
- **Tracking:** a consultation is listed as its own run, with a log, and never wakes the parent. Stopping the child stops it. The watchdog skips both while the child waits.

Scope, requirement, and authorization questions still belong in `contact_supervisor`.

## Automatic review (optional)

With `review: true`, a run counts as finished only after this fixed sequence, which runs in code and never loops:

1. The child finishes. If it changed no files, the review is skipped.
2. `reviewer` gets the task, the child's report, and a diff of what changed during the run.
3. On a P0/P1 finding, the child gets one repair round in its own session, and `reviewer` rechecks those findings.

You are woken once, with a `Review:` line in the result:

| Result | Meaning |
|---|---|
| `PASSED` | No P0/P1 finding |
| `PASSED after one repair round` | Findings were repaired, or withdrawn on recheck |
| `UNRESOLVED ...` | Findings remain; they are included |
| `REPAIRED, NOT RECHECKED (...)` | The second review failed; the first findings are included |
| `NOT REVIEWED (...)` | No file changes, or the reviewer failed, timed out, or gave no verdict |

`PASSED` is one model's opinion, not proof: the final check is still yours.

- **Default per agent:** turn it on in `/subagents-models`, or set `subagents.agentOverrides.<agent>.review` (or `review: true` in the agent's frontmatter). The call's `review` parameter overrides it, including `review: false`.
- **Models:** give `reviewer` a model from another family than the child's. Without a model of its own it uses the parent's.
- **Limits:** 15 minutes per review. The reviewer cannot ask questions, never wakes the parent, and stops with the child.
- **Diff:** includes committed and untracked files, not what was already dirty. If several writers share one checkout, it also contains the others' changes; use `worktree: true`. Outside git the reviewer works from the report alone.

## Hang Watchdog (optional)

A watchdog model checks subagents that go quiet inside a tool call (or during LLM streaming, compaction, or retry backoff) and reports suspected hangs to the main session. It runs only when `subagents.watchdog.model` is set.

```jsonc
// ~/.pi/agent/settings.json
"subagents": { "watchdog": {
  "model": "cpa/<model>[:thinking]",  // any pi-configured model (resolved via the session's ModelRegistry)
  "thinking": "low",                    // optional; :thinking in the model spec also works
  "enabled": true,                     // optional; false disables even with a model set
  "toolIdleMs": 300000,                 // tool-phase idle before a check (default 5m)
  "llmIdleMs": 600000,                  // llm/compaction-phase idle (default 10m)
  "checkTimeoutMs": 60000,              // watchdog call deadline (hard-raced; one retry per check)
  "sweepIntervalMs": 20000,             // candidate scan interval, 5000–120000 ms
  "maxReportsPerEpisode": 3,            // reports per stall episode (snooze 15m → 30m → 60m)
  "syncStallAction": "return",          // "return" | "notify"
  "stopTimeoutMs": 10000                // bounded stop wait, 1000–60000 ms (applies with or without a model)
} }
```

Detection and reports:

- Configure via the `/subagents-watchdog` TUI (model + idle times in seconds; same model list as `/subagents-models`). Picking a model also clears `enabled: false`.
- Every child progress event (tool start/update/end including cumulative bash output tails, any message delta, retry backoff, compaction) updates per-run phase, idle time and in-flight tools. Runs in `waiting_reply` are skipped. Retry backoff gets `llmIdleMs` of grace after the backoff delay ends.
- After the phase idle threshold, a bounded evidence packet (task excerpt, all in-flight tools with args/elapsed/output tails, last 8 tools, last assistant/retry excerpts, whether the parent is blocked, whether stop is expected to work) goes to the watchdog model, which returns `{verdict: hang|likely|legit|unknown, evidence, expectedRemainingSec?, suggestedNext}`. The call uses the configured thinking level, the model's default output limit, no provider retries, and no prompt caching.
- Verdicts are revalidated after the call: any progress in the meantime discards them. `hang`/`likely` produce a report; `legit` snoozes 5–60 min; an `unknown` verdict (including an unparseable reply) rechecks after `toolIdleMs / 2` and is reported as likely after 2. Reports finished within 15 s of each other in one sweep are combined into a single `<subagent-stalled>` wake; a report whose run has progressed or ended by then is dropped.
- If the model can't be resolved (unknown id, no configured auth), the watchdog shows one notification and turns off until the `model`/`thinking` setting changes or pi reloads.
- If two consecutive checks fail (error, abort, timeout, or a truncated empty reply), the watchdog shows one notification and pauses, retrying after 5 min and then with doubling delays up to 60 min. The first successful call resumes normal checks.
- `subagent_manage status` and `list` show, for each running run, phase, idle time, in-flight tools with elapsed and a short output tail — except while its change is being reviewed or rechecked, where they name that review stage (with the reviewer run id) instead of the waiting child's idle time; a still-running run never shows a review verdict — plus one line with the watchdog state: `watchdog: active (<model>)`, `watchdog: paused (<model>: retry in <time>; <reason>)` or `watchdog: disabled (<reason>)`.

Sync calls (`async: false`):

- **Stall:** with `syncStallAction: "return"` (default), a stalled sync single/resume call returns the stall report and the child keeps running in the background, waking the parent on completion. A stalled sync parallel call returns finished results, stall reports, and the number of tasks still queued; a batch wake follows when the group finishes. Both modes show a UI notification; `"notify"` keeps the sync call waiting, while `"return"` also returns the stall report.
- **Question (always on):** when a sync child asks `contact_supervisor` for a decision, the sync call returns right away with the question and a `subagent_manage reply` hint, whatever the watchdog settings (a blocked parent can't receive the question otherwise). Replying resumes the child.
- **Abort (Esc):** aborting a blocked sync call stops the run or group it waits for, cancels queued tasks, and returns within `stopTimeoutMs`. Runs already detached to the background keep going.

A run whose last model call failed (after pi's own retries) is reported as `failed` with the model error and any partial text. Durations of a resumed run count from the resume.

Bounded stop:

- `subagent_manage stop` (and `stopAll`, including session shutdown) waits up to `stopTimeoutMs` for `session.abort()`. If the tool doesn't acknowledge, it returns `abort requested; tool did not acknowledge after <N>s; run marked stopped (zombie)`, and a sync call waiting on that run returns. Zombie runs stay `stopped` when their tool eventually returns and send no completion wake.
- In a parallel group, a zombie frees its concurrency slot: queued tasks still run and the batch wake lists it as stopped. Stopping a whole group (or everything) also cancels its queued tasks.
- Stopping a run whose session is still being created waits for creation within the same bound; its prompt never starts.
- In a parallel call, an unknown agent rejects the whole call before anything launches; any other launch error (such as a failed worktree) is reported as that task's `failed` result while the rest continue.
- `cleanup` of a stopped run's worktree is refused until its tool has exited.
- `resume` of a zombie still unwinding its hung tool is refused with `Run <id> is still unwinding a hung tool; launch a fresh run instead`. Once the tool returns, resume works again.

The watchdog reports; the main session verifies (`status`/`logs`) and decides whether to wait, stop, resume, or relaunch. Watchdog call errors are caught and timed out inside the watchdog.

## Reload

Subagents keep running across `/reload`. Running tasks, queued parallel tasks, pending questions, and finished runs (for `status` and `resume`) carry over; wakes that arrive during the reload are delivered afterwards.

- If the reload also updated pi-lean-sub, unfinished runs are stopped and the main session is told which ones.
- If the extension fails to load, its runs are stopped after 60 s.
- `/new`, `/resume`, `/fork`, and quitting stop all runs.

## Built-in Agents

`worker`, `reviewer`, `oracle`, `consultant`, `researcher` — concise prompts. `reviewer` backs each P0/P1 with a reproduction it ran, or marks it `UNREPRODUCED`. Override via `~/.pi/agent/agents/<name>.md`, `<cwd>/.pi/agents/<name>.md`, or `subagents.agentOverrides` in `~/.pi/agent/settings.json`.

## Commands & Shortcuts (0 prompt tokens)

- **`Alt+S`** or **`/subagents`** — opens the interactive subagent progress tree & live-tailing execution detail overlay (`↑`/`↓` navigate, `Space` fold/expand parallel group, `Enter` inspect live tool/log stream, `x` stop, `m` model config, `Esc`/`q` close). Supports tab-autocompleted subcommands: `/subagents models`, `/subagents list`, `/subagents stop <id>` (autocompletes active run IDs), and `/subagents stop-all`.
- **`Alt+T`** — folds/expands the live progress tree widget below the editor (auto-hides when idle).
- **`/subagents-models`** — interactive TUI to set per-agent `model`, `thinking` (choices limited to the levels the selected model supports), automatic `review` (agents that can edit), or `enabled/disabled` and persist to `~/.pi/agent/settings.json` (`subagents.agentOverrides`).
- **Footer status** shows active running / needs-reply counts + `Alt+S` while active and clears when idle.

## Measured Prompt Footprint

Measured by `npm test` (description + JSON schema + `promptSnippet`):

| Component | `pi-subagents` 0.90.0 | `pi-lean-sub` |
|---|---:|---:|
| Active tool declarations | 4 tools, 5,775 chars (compact) / 10,429 chars (full) | **2 tools, 2,366 chars** (`subagent` 1,804, `subagent_manage` 562) |
| Bundled skills in `<skills>` | 2 skills, 448 chars (+9,181 if read) | **0** |
| `before_agent_start` injection | `advertised_subagents` + `active_subagents` | **0** |
| Runtime dependencies | 5 (`acorn`, `jiti`, `undici`, `yaml`, `@js-temporal/polyfill`) | **0** |
| Codebase size | 349 JS files / 4.1 MB bundle | **17 TS files** |

## Development

```bash
npm install
npm run typecheck
npm test
```

MIT © 2026 kslamph
