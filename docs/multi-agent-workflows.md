# Multi-agent workflows: identity, quota, priority and independent review

This guide covers the Codex and Claude features added on top of Agent Pipeline 0.5.0. Everything runs inside Orca: the Agent Pipeline panel, its settings and Orca's native orchestration. No agent coordinates the run; the pipeline's own coordinator does.

## 1. Bind Claude workers to one account

Agent Pipeline starts Claude workers only for the Claude account you authorise. Set it in **Settings → Plugins → Agent Pipeline**:

| Setting | Value |
| --- | --- |
| Claude identity policy | `Enforce` (default) |
| Authorised Claude account id | The `id` from `orca account list --agent claude --json` |
| Authorised Claude account email | The `email` of that account |
| Authorised Claude organization UUID | The `organizationUuid` of that account |

With the policy enforced and any field empty, every Claude step is refused.

Before each Claude worker starts:

1. Orca's saved-account record must show the authorised id, email and organization, a subscription login of its own (not the System default login), on this machine.
2. The worker starts in its own terminal with `CLAUDE_CONFIG_DIR` set to that account's folder. Variables that outrank a stored login (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, cloud-provider and profile variables) are removed for that terminal only.
3. Claude Code itself must report, through `claude auth status`, a `claude.ai` login read from exactly that folder. This needs Claude Code 2.1.268 or later. Anything else prints a refusal in the terminal and no task is sent.
4. The account record is read again after the agent starts. While the worker runs, it is re-checked every 30 seconds. If the record changes, or the terminal is restarted (for example by an account switch with "restart running sessions"), the worker is stopped and its step fails. The step is never handed to another account or agent automatically.

The guard never touches Claude sessions you start yourself, and never redirects one to another account.

**Residual risk.** Claude Code checks the credential at startup. If the authorised login expires during a long session, Claude Code can fall back to another saved credential, such as an active `ant auth login` profile in `~/.config/anthropic`, billed to that profile's organization. The guard removes `ANTHROPIC_PROFILE` but not an active profile file. Keep no other organization's profile on the machine. If the organization must be enforced machine-wide, `forceLoginOrgUUID` in managed settings does that, but it also blocks every other account on the machine.

Claude steps on paired or remote hosts are refused, because the guard can only verify this machine. The console client (`bin/pipeline`) reads `AGENT_PIPELINE_CLAUDE_IDENTITY_POLICY`, `AGENT_PIPELINE_CLAUDE_ACCOUNT_ID`, `AGENT_PIPELINE_CLAUDE_ACCOUNT_EMAIL` and `AGENT_PIPELINE_CLAUDE_ORGANIZATION_UUID`; without them it refuses Claude.

## 2. Wait for quota instead of failing

Add `quotaWait` to a scenario:

```yaml
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
```

When a worker reaches a usage limit, the coordinator stops it, writes a continuation checkpoint and starts the next allowed agent in the same checkout. When every allowed agent is limited, the step waits. It keeps its worktree, its checkpoints and its attempt history.

A waiting step resumes when one of these is confirmed:

- a usage reading taken after the limit shows room;
- a reset time the provider published has passed;
- a temporary rate limit's backoff (1, 2, 4, 8, then 15 minutes) has elapsed;
- you press **Resume now** in the step card.

No prompt is ever sent to an agent to probe for quota. Usage limits do not consume `maxAttempts`. After `maxWaitMinutes` the step fails with the reason. Without `quotaWait`, scenarios keep their earlier behaviour.

Failures are classified before any decision:

| Kind | Example | Effect |
| --- | --- | --- |
| `quota` | "You've hit your usage limit" | Fall back or wait |
| `rate-limit` | a bare HTTP 429, "too many requests" | Back off; not treated as plan exhaustion |
| `context` | "prompt is too long" | Final: switching agents does not help |
| `auth` | 401, 403 | Final |
| `network` | 529 overloaded, connection reset | Final for the attempt |
| `unknown` | anything else | Final |

### When Orca is closed

The plugin runs only while Orca runs. Waits, attempts and receipts are saved in plugin storage. When Orca opens again, the plugin restores the run, checks it with its saved journal and continues the wait from where it stopped. Nothing runs outside Orca.

## 3. Proactive usage readings

Agent Pipeline reads the usage Orca already shows in its status bar, from `orca account list --json`. It uses the session, weekly and monthly windows and the reset times the provider published. A failed or missing reading is unknown; unknown never counts as available. One snapshot is cached for a minute, and failures back off up to 15 minutes.

Only the reading made with the authorised Claude account is used. That command asks Orca to refresh stale readings, which can include every Claude login Orca knows. So for Claude it is used only when the authorised account is the only Claude login Orca can see: it is the only saved Claude account, it is selected, and the System default login is the same account. Otherwise Claude's availability stays unknown and the reason is shown.

For Codex, `codex app-server` remains a fallback only when Orca uses the `~/.codex` login itself.

## 4. Priority and return to the primary agent

```yaml
agentPriority: [codex, claude]
returnPolicy: next-step   # next-step | after-workflow | stay | manual
```

`agentPriority` orders each step's own agents. It never adds an agent a step does not allow. After a usage limit moves work to a substitute, `returnPolicy` decides when work goes back to the primary agent:

| Policy | Behaviour |
| --- | --- |
| `next-step` | The next step or attempt uses the primary again once it is available (default). |
| `after-workflow` | The substitute keeps the rest of this run; the next run starts with the primary. |
| `stay` | The substitute is remembered across runs until you press **Return to primary**. |
| `manual` | The substitute keeps this run until you press **Return to primary**. |

A running attempt is never interrupted.

## 5. Independent review after failover

A reviewer must not have worked on what it reviews. Contributors come from what actually ran: every attempt of the reviewed step, its repair rounds and earlier revisions. If Codex started, hit a limit and Claude finished, Claude cannot be that step's reviewer even when `reviewAgent: claude`.

- If another allowed reviewer did not contribute, it reviews.
- If that reviewer is at a limit, the review waits.
- If no independent reviewer exists, an Orca decision gate asks you. Approving records the review as a person's, never as an agent's.

`independentOf: [step-id, …]` applies the same rule to validation and consensus steps.

## 6. Templates

The **Template** picker includes: Sequential failover, Cross review, Reverse review, Architect → builder, Parallel development (worktrees), Bug fix → independent validation, Consensus and a documented Custom workflow. Replace their `npm test` acceptance commands with your project's checks.

- **Parallel development**: start the run with a separate Git workspace. Integration merges into that workspace's branch; no template merges into the main branch.
- **Consensus**: the proposals are analyses, not reviews. A person confirms the outcome. Agreement between agents is not evidence of correctness.

## 7. What was verified and how

| Area | Verified by |
| --- | --- |
| Identity checks, refusals, guard shell text | Unit tests; the guard runs in real `bash` and `sh` against a fake `claude` |
| Launch sequence against Orca's CLI | Tests with a simulated Orca CLI |
| Quota wait, priority, review independence | Coordinator tests with fixtures |
| Templates | Real parser, editor roundtrip, `rehearsal` branches, panel picker |

**Not yet verified with real Orca, Codex or Claude:**

- Orca recognising the guarded terminal as a Claude agent.
- `orca terminal create --command` running in the login shell with Orca's `claude` function.
- `task-update --status completed` for a human review.
- Exact limit messages from current Codex and Claude versions.
