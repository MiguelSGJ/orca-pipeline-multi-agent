# Agent Pipeline: failover, identity and review independence — implementation log

Working log for the local contribution branches on top of Agent Pipeline 0.5.0.
Another agent can continue from the "Handoff" section without reading the chat.

## Baseline (validated 2026-12-15)

- Orca installed: 1.4.310 (macOS arm64, read from `/Applications/Orca.app/Contents/Info.plist`).
- Agent Pipeline source: `main` = `2ec0111` (tag `v0.5.0` = `147e0a6` is the packaged release:
  it only deletes dev files from `384c203`; runtime sources are identical).
- Orca source used for SDK files: `stablyai/orca` tag `v1.4.310` (`7c936cc`).

## How the tests are run here

| Suite | Command | Notes |
| --- | --- | --- |
| Plugin tests (official runner) | `harness/orca-plugin-test.sh <dir>` | Same invocation as `orca plugin test` (Node runner): `node --enable-source-maps --import <Orca resources/plugins/declarative/orca-test-register.mjs> --test <*.test.*>`, `ORCA_PLUGIN_TEST_ROOT=<dir>`. Files from Orca v1.4.310 source. |
| Plugin typecheck | `node harness/orca-plugin-types.mjs <dir> && npx tsc -p <dir>` | Writes `.orca/types` exactly as `orca plugin types` does (static files from Orca resources). |
| Core/terminal specs | `npm run test:terminal` | Original project script. |
| Console typecheck | `npm run typecheck:terminal` | Original project script. |

`orca plugin validate/check` could not run here: the Orca CLI needs Node 24 to build and the
download was blocked. Run them on the Mac before installing.

Baseline results on unmodified `main`: plugin tests 275/275, `test:terminal` 120/120, both typechecks clean.
Known pre-existing flake: `packages/runtime/supervisor.spec.ts` "killed supervisor recovers an orphan
worker receipt…" fails intermittently on `main` too (timing, 2-CPU container).
Observed during `npm ci`/tests: the `@beads/bd` dev dependency tries to reach `gastownhall-eventsapi.com`
(blocked by the sandbox proxy).

## Branches (stacked, merge in order)

| Branch | Scope | State |
| --- | --- | --- |
| `local/pr0-claude-identity-guard` | Claude identity binding, guarded launcher, step worktree | done (`2b7e759`) |
| `local/pr1-quota-wait` | quota wait, limit classification, worktree reuse for all agents, step-card UI | done (`7d72791`, `187a413`) |
| `local/pr2-orca-usage-reader` | Claude/Codex availability from `orca account list --json` | done (`ba6bad8`) |
| `local/pr3-agent-priority` | agentPriority + returnPolicy, Return to primary | done (`e35412e`) |
| `local/pr4-review-independence` | contributor tracking, eligible reviewer, human review gate, independentOf | done (`4196b96`) |
| `local/pr5-workflow-templates` | 8 templates, docs/multi-agent-workflows.md, README link | done |

Each branch builds on the previous one (stacked). They touch shared files (coordinator, scenario,
types), so they can be submitted as separate PRs only in this order.

## Results (simulated; no real agent was started)

| Branch | Plugin tests (official runner) | test:terminal | tsc (plugin + console) |
| --- | --- | --- | --- |
| main (baseline) | 275/275 | 120/120 | clean |
| pr0 | 285/285 | 126/127 (known flake) | clean |
| pr1 | 295/295 | 136/136 | clean |
| pr2 | 300/300 | — | clean |
| pr3 | 305/305 | — | clean |
| pr4 | 311/311 | — | clean |
| pr5 | 315/315 | 144/145 (known flake) | clean |

## Schema additions (all parsed and validated by `packages/core/scenario.ts`)

- Scenario: `quotaWait: { maxWaitMinutes 1–10080 (720), recheckMinutes 1–120 (5) }`,
  `agentPriority: [agent…]`, `returnPolicy: next-step | after-workflow | stay | manual`.
- Step: `independentOf: [stepId…]`.
- Failure kinds: `quota`, `rate-limit`, `context`, `auth`, `network`, `unknown`.
- Plugin settings: `claudeIdentityPolicy`, `claudeAccountId`, `claudeAccountEmail`, `claudeOrganizationUuid`.
- Storage key: `pipeline.agentOverride.v1` (returnPolicy `stay`).

## Pending (needs the user's authorisation: real Orca, real agents)

1. Run `orca plugin validate . --json`, `orca plugin test . --json`, `orca plugin check . --json` on the Mac.
2. Real identity test with the personal account configured; then with the corporate account selected in
   Orca, confirm the guarded launch refuses and that no task reaches it.
3. Confirm Orca reports `agentIdentity: claude` for the guarded terminal, and that its status hooks attach.
4. Confirm `orchestration task-update --status completed` is accepted for a human review.
5. Record real limit messages from current Codex and Claude to refine `classifyFailure`.
6. Russian translations for the new templates and docs (project convention: README.ru.md).

## Decisions

1. No separate "Claude Personal Guard" plugin. Evidence: the `agent.launch.before` hook receives an empty
   `env` (Orca never shows the agent environment), cannot tell which launcher asked, and is not run for
   structured chats or session restores (hook only in `src/main/ipc/pty/spawn/*`). A global hook would have
   to redirect or block the user's own corporate sessions. Enforcement lives in the Pipeline launcher instead,
   which is the only automated path the user runs.
2. Pipeline path B (`orchestration worker-start --agent`) can start a structured chat (`structworker_` handles),
   which no hook covers. Guarded Claude never uses it: it uses `orca terminal create --command <guard>`
   followed by `worker-start --terminal`.
3. Identity proof chain: Orca account record (id, email, organizationUuid, own login, subscription,
   host runtime, folder ≠ System default) → pinned `CLAUDE_CONFIG_DIR` → `claude auth status`
   (`authMethod == claude.ai`, `configDirectory == folder`; Claude Code ≥ 2.1.268) → agent starts.
   Re-checked after start and every 30 s while running; a restarted terminal (new PTY incarnation) is untrusted.
4. Default `claudeIdentityPolicy = enforce`. Until settings are read, the policy is incomplete and Claude is refused.
   Console runtime (`bin/pipeline`) reads `AGENT_PIPELINE_CLAUDE_*` env vars; without them Claude is refused.

## Limitations (not proven, must be tested on the Mac with authorisation)

- That Orca detects the guarded terminal as `agentIdentity: claude` (Pipeline already requires it; if not, the
  launch fails closed).
- That Orca's status hooks still attach when Claude starts from the guard (expected: the guard calls the `claude`
  shell function with Orca's pointer unset, which takes the function's own-folder branch).
- Guarded Claude starts with Claude Code's default permission mode, not Orca's configured one.
- Shells other than POSIX sh/bash/zsh refuse to parse the guard: the launch fails closed.
- Residual: if the personal login expires mid-session, Claude Code may fall back to another saved
  credential (an active `ant auth login` profile). The guard checks at start and every 30 s through Orca's
  record, not Claude's in-session credential. Documented in docs/multi-agent-workflows.md.

## Handoff

All five improvement branches and the identity guard are implemented. Next steps are the pending
items above, then deciding with the user whether to open PRs (nothing was pushed). Work dir layout:
`orca-pipeline/` (branches), `baseline/` (main worktree), `harness/` (runner scripts, not in the repo).
