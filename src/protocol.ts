import type { Dashboard, PipelineRun, PlannerRun, Scenario } from './types'

export {}

declare module 'orca' {
  interface PluginRequests {
    'projects.preview': { input: {host: string; template: string; choice: string; sdd?: import('../packages/core/project-creation').SddInput}; output: import('../packages/core/project-creation').ProjectPreview }
    'sdd.issue': { input: {query: string}; output: {task: import('../packages/core/project-creation').SddTask} }
    'projects.catalog': { input: {host: string}; output: import('../packages/core/project-creation').ProjectCatalog }
    'projects.create': { input: {host: string; project: import('../packages/core/project-creation').NewProject}; output: {workspace: import('./types').Workspace} }
    'projects.register': { input: {host: string; path: string; kind: 'folder' | 'git'}; output: {workspace: import('./types').Workspace} }
    'hosts.projects': { input: {id: string}; output: {workspaces: import('./types').Workspace[]} }
    'dashboard.get': { input: { host?: string; workspaceId?: string; selectedRunId?: string }; output: Dashboard }
    'history.list': { input: import('./types').HistoryQuery; output: { rows: import('./types').RunSummary[]; more: boolean } }
    'history.summary': { input: { workspaceId: string; id: string }; output: import('./types').RunSummary }
    'history.open': { input: { workspaceId: string; id: string }; output: { run: PipelineRun } }
    'editor.open': { input: { workspaceId: string; source: string }; output: { path: string } }
    'editor.publish': { input: { source: string; workspaceId?: string }; output: { ok: true } }
    'scenario.files': { input: { workspaceId: string }; output: { names: string[] } }
    'scenario.open': { input: { workspaceId: string; name: string }; output: { source: string } }
    'scenario.save': { input: { workspaceId: string; name: string; source: string; previous: string | null }; output: { saved: boolean } }
    'scenario.validate': { input: { source: string }; output: { scenario: Scenario } }
    'beads.action': { input: { workspaceId: string; id: string; action: 'claim' | 'close' | 'reopen' }; output: Dashboard }
    'plan.start': { input: { workspaceId: string; objective: string; agent: string; model?: string; effort?: string }; output: { plan: PlannerRun } }
    'plan.list': { input: { workspaceId?: string }; output: { plans: PlannerRun[] } }
    'plan.open': { input: { id: string }; output: { opened: true } }
    'plan.get': { input: { id: string }; output: { plan: PlannerRun } }
    'run.repair': { input: { id: string }; output: { dashboard: Dashboard; report: import('./types').RecoveryReport } }
    'run.diff': { input: { id: string }; output: { patch: string; digest: string; source: string; files: string[] } }
    'run.accept': { input: { id: string; digest: string }; output: { accepted: true } }
    'run.start-local': { input: { workspaceId: string; source: string; requestId: string }; output: { run: PipelineRun } }
    'run.start': { input: { workspaceId: string; source: string; separateWorkspace?: boolean }; output: { run: PipelineRun } }
    'run.integration-preview': { input: { id: string }; output: import('./integration').IntegrationPreview }
    'run.integrate': { input: { id: string; commitMessage?: string }; output: import('./integration').IntegrationResult }
    'run.adjust': { input: { id: string } & import('./adjustments').AdjustmentRequest; output: { run: PipelineRun } }
    'run.console': { input: { workspaceId: string; id: string; dispatchId?: string }; output: { opened: true } }
    'run.open': { input: { id: string; dispatchId?: string }; output: { opened: true } }
    'run.assign-agent': { input: { id: string; stepId: string; agent: string }; output: { run: PipelineRun } }
    'run.apply-agents': { input: { id: string; source: string }; output: { run: PipelineRun } }
    'run.refresh-pending-context': { input: { id: string; stepId: string }; output: { run: PipelineRun } }
    'run.exclude-invalid-steps': { input: { id: string; stepIds: string[]; reason: string }; output: { run: PipelineRun } }
    'run.pause': { input: { id: string }; output: { run: PipelineRun } }
    'run.message': { input: { id: string; stepId: string; messageId: string; text: string; questionId?: string }; output: { run: PipelineRun; receipt: import('./types').MessageReceipt } }
    'run.resume': { input: { id: string }; output: { run: PipelineRun } }
    'run.retry': { input: { id: string }; output: { run: PipelineRun } }
    'run.recover': { input: { id: string; stepId: string }; output: { run: PipelineRun } }
    'run.cancel': { input: { id: string }; output: { run: PipelineRun } }
    'run.tick': { input: { id: string }; output: { run: PipelineRun } }
    'run.resolve-gate': { input: { id: string; stepId: string; resolution: 'approve' | 'reject' }; output: { run: PipelineRun } }
    'run.switch-agent': { input: { id: string; stepId: string }; output: { run: PipelineRun } }
    'run.quota-resume': { input: { id: string; stepId: string }; output: { run: PipelineRun } }
    'run.return-to-primary': { input: { id: string }; output: { run: PipelineRun } }
  }
  interface PluginPanelEvents {
    'recovery.changed': { report: import('./types').RecoveryReport }
    'run.changed': { run: PipelineRun }
    'plan.changed': { plan: PlannerRun }
    'scenario.changed': { source: string; workspaceId?: string }
  }
}
