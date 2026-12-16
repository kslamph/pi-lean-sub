# pi-lean-sub

Lean, zero-runtime-dependency subagent orchestration for [Pi](https://pi.dev). Drop-in replacement for `pi-subagents` keeping the features that actually get used while cutting parent prompt footprint by ~74–85%.

- **2 tools** (`subagent`, `subagent_manage`), **1,632 chars (~408 tokens)** total prompt footprint.
- **0 chars** injected in `before_agent_start`, **0 bundled skills/prompts**, **0 runtime dependencies**.
- **In-process child sessions** via Pi's `createAgentSession` — inherits parent registered providers (e.g. `cpa`), instant startup (`noExtensions: true` for builtin-only agents), native `steer`, and persisted JSONL sessions for `resume`.
- **Child-only `contact_supervisor`**: registered only inside child sessions (0 chars in parent); blocking `need_decision` wakes the parent and accepts answers via `subagent_manage({ action: "reply", id, message })`.
- **Parallel fan-out & git worktrees**: `tasks: [...]` with bounded concurrency (default 4), `groupId`-aware `wait`, and lean `worktree: true` isolation with `cleanup`.
- **Zero-token TUI**: live collapsible progress tree (`Alt+T`), interactive detail/log inspector (`Alt+S` / `/subagents` with tab autocomplete), and per-agent model configurator (`/subagents-models`) — all 0 prompt tokens.
- **Config compatible**: reads `~/.pi/agent/agents/*.md`, `<project>/.pi/agents/*.md`, and `subagents.agentOverrides` from `~/.pi/agent/settings.json`.

## Install

```bash
pi install npm:pi-lean-sub
```

Or add `"npm:pi-lean-sub"` to `packages` in `~/.pi/agent/settings.json` (remove `npm:pi-subagents` first, since both register `subagent`). Restart the Pi session after swapping: live children from the old package fail and the tool list can shrink mid-session.

## Tools

### `subagent`
`{ agent?, task?, tasks?, resume?, model?, cwd?, worktree?, async?, label? }`

- **Single**: `{ agent: "worker", task: "...", model?, cwd?, worktree?, async? }` (`async` defaults to `true`).
- **Parallel**: `{ tasks: [{ agent, task, model?, cwd?, worktree?, label? }, ...], async? }`.
- **Resume**: `{ resume: "<runId>", task: "follow-up instructions", async? }`.
- Async runs wake the parent automatically via follow-up message on completion or when a child calls `contact_supervisor`.

### `subagent_manage`
`{ action, id?, message?, timeoutMs?, maxBytes? }`

| Action | Behavior |
|---|---|
| `list` | Lists available agents (with resolved model/thinking) and active/recent runs. |
| `status` | Shows status, output, worktree summary, or pending question for one run (`id`) or all runs. |
| `steer` | Sends mid-run guidance to a running child (`id`, `message`). |
| `reply` | Answers a child's pending `contact_supervisor` question (`id`, `message`). |
| `wait` | Blocks until `id` (a run ID or parallel `groupId`, or all active runs if omitted) finishes or needs a reply (`timeoutMs`, default 300s). |
| `stop` | Aborts one run (`id`) or all active runs. |
| `logs` | Reads bounded tail of `.pi/subagents/<id>.log` (`maxBytes`, default 16 KiB, max 50 KiB). |
| `cleanup` | Removes a finished run's git worktree (`message: "delete-branch"` also deletes the branch). |

## Built-in Agents

`scout`, `worker`, `reviewer`, `oracle`, `researcher`, `delegate` — concise prompts (~400–650 chars each). Override via `~/.pi/agent/agents/<name>.md`, `<cwd>/.pi/agents/<name>.md`, or `subagents.agentOverrides` in `~/.pi/agent/settings.json`.

## Commands & Shortcuts (0 prompt tokens)

- **`Alt+S`** or **`/subagents`** — opens the interactive subagent progress tree & live-tailing execution detail overlay (`↑`/`↓` navigate, `Space` fold/expand parallel group, `Enter` inspect live tool/log stream, `x` stop, `m` model config, `Esc`/`q` close). Supports tab-autocompleted subcommands: `/subagents models`, `/subagents list`, `/subagents stop <id>` (autocompletes active run IDs), and `/subagents stop-all`.
- **`Alt+T`** — folds/expands the live progress tree widget below the editor (auto-hides when idle).
- **`/subagents-models`** — interactive TUI to set per-agent `model`, `thinking` (choices limited to the levels the selected model supports), or `enabled/disabled` and persist to `~/.pi/agent/settings.json` (`subagents.agentOverrides`).
- **Footer status** shows active running / needs-reply counts + `Alt+S` while active and clears when idle.

## Measured Prompt Footprint

Measured by `npm test` (description + JSON schema + `promptSnippet`):

| Component | `pi-subagents` 0.90.0 | `pi-lean-sub` |
|---|---:|---:|
| Active tool declarations | 4 tools, 5,775 chars (compact) / 10,429 chars (full) | **2 tools, 1,632 chars** (`subagent` 1,040, `subagent_manage` 592) |
| Bundled skills in `<skills>` | 2 skills, 448 chars (+9,181 if read) | **0** |
| `before_agent_start` injection | `advertised_subagents` + `active_subagents` | **0** |
| Runtime dependencies | 5 (`acorn`, `jiti`, `undici`, `yaml`, `@js-temporal/polyfill`) | **0** |
| Codebase size | 349 JS files / 4.1 MB bundle | **8 TS files** |

## Development

```bash
npm install
npm run typecheck
npm test
```

MIT © 2026 kslamph
