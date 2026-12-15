// Multi-agent templates for Codex and Claude. Plain .pipeline.yaml text: every
// property is one the scenario parser accepts. Acceptance commands are
// placeholders (npm test); replace them with the project's own checks.

export const MULTI_AGENT_TEMPLATE_LABELS: Record<string, string> = {
  'sequential-failover': 'Sequential failover (Codex → Claude)',
  'cross-review': 'Cross review (Codex builds, Claude reviews)',
  'reverse-review': 'Reverse review (Claude builds, Codex reviews)',
  'architect-builder': 'Architect → builder',
  'parallel-development': 'Parallel development (worktrees)',
  'bugfix-validation': 'Bug fix → independent validation',
  'consensus': 'Consensus (independent proposals)',
  'custom-workflow': 'Custom workflow (documented)'
}

export const MULTI_AGENT_TEMPLATES: Record<string, string> = {
  'sequential-failover': `name: sequential-failover
objective: Codex does the work; Claude continues it when Codex reaches a usage limit
# Codex first. On a confirmed usage limit the coordinator stops Codex, writes a
# continuation checkpoint and Claude continues in the same checkout. If both
# are limited, the step waits for confirmed availability instead of failing.
agentPriority: [codex, claude]
returnPolicy: next-step
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: implement
    title: Implement
    spec: Implement the requested change. Before starting, read the continuation checkpoint if it exists and continue from the current git diff instead of starting over.
    agent: codex
    fallback: [claude]
    acceptance: [npm test]
  - id: verify
    title: Verify the result
    needs: [implement]
    spec: Run the checks, inspect the final diff and report anything incomplete.
    agent: codex
    fallback: [claude]
    acceptance: [npm test]
`,

  'cross-review': `name: cross-review
objective: Codex implements, Claude reviews independently, Codex fixes the findings
agentPriority: [codex, claude]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: implement
    title: Implement
    spec: Implement the change and run the checks.
    agent: codex
    # reviewAgent adds an evidence gate. FIX-FIRST creates a repair round for
    # Codex (up to maxRepairs), then Claude reviews again. If a usage limit made
    # Claude finish the implementation, Claude is no longer an independent
    # reviewer: the review waits for one or asks you through a decision gate.
    reviewAgent: claude
    maxRepairs: 2
    acceptance: [npm test]
`,

  'reverse-review': `name: reverse-review
objective: Claude implements, Codex reviews independently, Claude fixes the findings
agentPriority: [claude, codex]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: implement
    title: Implement
    spec: Implement the change and run the checks.
    agent: claude
    reviewAgent: codex
    maxRepairs: 2
    acceptance: [npm test]
`,

  'architect-builder': `name: architect-builder
objective: Claude designs, Codex builds, Claude checks the build against the design
agentPriority: [codex, claude]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
roles:
  architect: { agent: claude }
  builder: { agent: codex, fallback: [claude] }
steps:
  - id: design
    title: Architecture, contracts and plan
    role: architect
    spec: Analyse the requirements and write docs/design.md with the architecture, public contracts (types, APIs, data formats), the implementation plan and the test plan. Do not change source code.
    acceptance: [test -f docs/design.md]
  - id: build
    title: Build to the design
    role: builder
    needs: [design]
    spec: Implement docs/design.md. Do not change the contracts; if one is wrong, stop and report why.
    # Independent code review by an agent that did not write the code.
    reviewAgent: claude
    acceptance: [npm test]
  - id: conformance
    title: Architecture conformance (not an independent review)
    role: architect
    needs: [build]
    # The architect checks its own design was followed. This is design
    # validation, not an independent code review: that is the build evidence gate.
    spec: Compare the implementation with docs/design.md. List every deviation from the contracts and the plan, with file and line. Do not change code.
    acceptance: [git status --short]
`,

  'parallel-development': `name: parallel-development
objective: Codex and Claude build independent parts in separate worktrees, then integrate
# Start this run with "separate Git workspace" on: integration happens in that
# workspace's branch, never in the main branch. There is no pullRequest.merge.
agentPriority: [codex, claude]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
maxConcurrent: 2
steps:
  - id: contract
    title: Shared contract
    spec: Write docs/contract.md with the interface both parts share (endpoints, payloads, types) and commit it.
    agent: claude
    fallback: [codex]
    acceptance: [test -f docs/contract.md]
  - id: backend
    title: Backend (rename freely)
    needs: [contract]
    spec: Implement the backend side of docs/contract.md. Commit on this worktree's branch and report the branch name.
    agent: codex
    fallback: [claude]
    placement: { host: local, worktree: new-child, name: backend }
    acceptance: [npm test]
  - id: frontend
    title: Frontend (rename freely)
    needs: [contract]
    spec: Implement the frontend side of docs/contract.md. Commit on this worktree's branch and report the branch name.
    agent: claude
    fallback: [codex]
    placement: { host: local, worktree: new-child, name: frontend }
    acceptance: [npm test]
  - id: integrate
    title: Integrate and test
    needs: [backend, frontend]
    spec: Merge the backend and frontend branches reported by the previous steps into the current pipeline branch. Resolve conflicts by keeping docs/contract.md as the source of truth and report each conflict you resolved. Run the full test suite. Never merge into or push the main branch.
    agent: codex
    fallback: [claude]
    reviewAgent: claude
    acceptance: [npm test]
`,

  'bugfix-validation': `name: bugfix-validation
objective: Codex reproduces and fixes the bug; Claude validates the fix independently
agentPriority: [codex, claude]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: reproduce
    title: Reproduce the bug
    spec: Add a minimal failing regression test and explain the root cause you suspect.
    agent: codex
    fallback: [claude]
    acceptance: [git status --short]
  - id: fix
    title: Fix
    needs: [reproduce]
    spec: Fix the root cause, keep the regression test. The reviewer must confirm the root cause (not only the symptom), that the regression test fails without the fix and passes with it, and must look for side effects in callers of the changed code.
    agent: codex
    fallback: [claude]
    reviewAgent: claude
    maxRepairs: 2
    acceptance: [npm test]
`,

  'consensus': `version: 2
name: consensus
objective: Codex and Claude analyse a technical problem independently, then the options are compared on objective criteria
# Version 2 runs every step in the current workspace.
agentPriority: [codex, claude]
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
steps:
  - id: proposal-codex
    title: Codex proposal
    spec: Write docs/decision/codex.md with your recommended option, alternatives, risks and the evidence for each claim. Do not read docs/decision/claude.md.
    agent: codex
    outputSchema:
      option: { type: string }
    acceptance: [test -f docs/decision/codex.md]
  - id: proposal-claude
    title: Claude proposal
    spec: Write docs/decision/claude.md with your recommended option, alternatives, risks and the evidence for each claim. Do not read docs/decision/codex.md.
    agent: claude
    outputSchema:
      option: { type: string }
    acceptance: [test -f docs/decision/claude.md]
  - id: compare
    title: Compare on objective criteria
    needs: [proposal-codex, proposal-claude]
    spec: Score both proposals on correctness evidence, risk, cost to implement, reversibility and test coverage. Agreement between the two agents is not evidence that an option is correct; name what would prove it. Write docs/decision/comparison.md.
    agent: codex
    fallback: [claude]
    outputSchema:
      decision: { type: string, enum: [adopt, investigate, reject] }
    acceptance: [test -f docs/decision/comparison.md]
  - id: confirm
    title: Your decision
    needs: [compare]
    when: { step: compare, field: decision, op: eq, value: adopt }
    # The proposers' votes are analyses, not reviews: a person confirms.
    approval: Adopt the option recommended in docs/decision/comparison.md?
    spec: Record the confirmed decision in docs/decision/README.md.
    agent: codex
    fallback: [claude]
    acceptance: [test -f docs/decision/README.md]
`,

  'custom-workflow': `# A documented starting point. Every property below is part of the
# .pipeline.yaml schema; delete what you do not need.
name: custom-workflow
objective: Describe the goal and how it is accepted
# Preferred order for each step's own agents, and when work returns to the
# first one after a usage limit: next-step | after-workflow | stay | manual.
agentPriority: [codex, claude]
returnPolicy: next-step
# Wait for quota instead of failing when every allowed agent is limited.
quotaWait: { maxWaitMinutes: 720, recheckMinutes: 5 }
# Parallelism caps for the whole run and per agent.
maxConcurrent: 3
providerLimits: { claude: 1 }
# Named roles a step can reference instead of agent/fallback.
roles:
  planner: { agent: claude, fallback: [codex] }
  builder: { agent: codex, fallback: [claude] }
steps:
  - id: plan
    title: Plan
    role: planner
    spec: Write the plan to docs/plan.md.
    acceptance: [test -f docs/plan.md]
  - id: part-a
    title: Part A
    role: builder
    needs: [plan]
    spec: Implement part A of docs/plan.md.
    # Its own worktree; retries and fallbacks continue in it.
    placement: { host: local, worktree: new-child, name: part-a }
    # Independent review; failover never lets an author review its own work.
    reviewAgent: claude
    maxAttempts: 3
    maxRepairs: 2
    acceptance: [npm test]
  - id: part-b
    title: Part B
    role: builder
    needs: [plan]
    spec: Implement part B of docs/plan.md.
    placement: { host: local, worktree: new-child, name: part-b }
    acceptance: [npm test]
  - id: validate
    title: Validate the whole change
    needs: [part-a, part-b]
    spec: Check both parts against docs/plan.md and run the full suite.
    agent: claude
    fallback: [codex]
    # An agent that built part A or B cannot validate it.
    independentOf: [part-a, part-b]
    # A person confirms before this step starts.
    approval: Start the final validation?
    acceptance: [npm test]
`
}
