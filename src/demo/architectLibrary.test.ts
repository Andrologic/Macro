import { expect, test } from 'bun:test';
import { validateDocument } from '../services/agsdl/document';
import { readLaunchFields } from '../services/agsdl/launchFields';
import { projectInventory } from '../services/agsdl/projectInventory';
import { projectViewer } from '../services/agsdl/viewer';
import type { ArchitectProject, BlueprintDraft, BlueprintVersion, BlueprintVersionSummary, ProjectView } from '../services/ipc/architectLibrary';
import { demoArchitectSelection } from './architectLibrary';
import { createDemoRuntime } from './runtime';

test('Architect demo validates every draft and saved version and opens the catalogue inspectors', async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const { projectId, blueprintId } = demoArchitectSelection;
  expect(await invoke('architect_list_blueprints', { projectId })).toMatchObject([{ id: blueprintId }]);
  const draft = await invoke('architect_get_draft', { blueprintId }) as BlueprintDraft;
  const brief = await invoke('architect_get_draft', { blueprintId: 'brief' }) as BlueprintDraft;
  const summaries = await invoke('architect_list_versions', { blueprintId }) as BlueprintVersionSummary[];
  expect(summaries.map(item => item.number)).toEqual([2, 1]);
  const history = await Promise.all(summaries.map(async ({ blueprintId, number }) =>
    await invoke('architect_get_version', { key: { blueprintId, number } }) as BlueprintVersion));
  const projects = await invoke('architect_list_projects') as ArchitectProject[];
  const systems = (await Promise.all(projects.map(project => invoke('architect_list_blueprints', { projectId: project.id }) as Promise<BlueprintDraft[]>))).flat();
  expect(systems.map(system => system.id)).toEqual(['catalogue', 'brief', 'portal-review', 'voice-notes', 'support-desk']);
  const versions = (await Promise.all(systems.map(system => invoke('architect_list_versions', { blueprintId: system.id }) as Promise<BlueprintVersion[]>))).flat();
  for (const { document } of [...systems, ...versions]) {
    const reports = await validateDocument(document.source, document.annexes);
    expect(reports).toHaveLength(1);
    const report = reports[0].documentReportJson;
    if (typeof report !== 'string') throw new Error('Missing AgSDL reader report');
    expect(JSON.parse(report)).toMatchObject({ valid: true });
  }
  const catalogueSteps = projectViewer(draft.document.source).graphs[0].cards;
  expect(catalogueSteps.map(card => card.title)).toContain('Valider le rapport');
  expect(catalogueSteps.filter(card => typeof card.details.description === 'string').map(card => card.id))
    .toEqual(['scan', 'summarize', 'verify', 'archive']);
  expect(history.every(item => !projectViewer(item.document.source).graphs[0].cards.some(card => card.title === 'Valider le rapport'))).toBe(true);
  expect(projectInventory(draft.document.source)?.counts).toEqual({ agents: 3, skills: 1, tools: 0 });
  expect(readLaunchFields(draft.project?.settings.launchFields)?.fields.map(field => field.type)).toEqual(['text', 'number', 'boolean']);
  expect(brief.project?.settings).toMatchObject({ workingFolderMode: 'perExecution', startMessageRequired: true });
  expect(await invoke('architect_ensure_conversation', { blueprintId })).toMatchObject({ conversationId: draft.conversationId });
  expect(await invoke('db_list_messages', { conversationId: draft.conversationId })).toHaveLength(2);
});

test('adding a demo resource changes only the draft snapshot', async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const { blueprintId } = demoArchitectSelection;
  const draft = await invoke('architect_get_draft', { blueprintId }) as BlueprintDraft;
  const path = 'resources/exemple.txt';
  const batch = { files: [{ kind: 'write', path, text: 'Ajout de test' }] };
  const write = () => invoke('architect_save_draft', { blueprintId, expectedRevision: draft.revision, batch });
  const saved = await write() as ProjectView;
  expect(saved.revision).toBe(draft.revision + 1);
  expect(await invoke('architect_read_project_file', { target: { kind: 'draft', blueprintId, revision: saved.revision }, path }))
    .toMatchObject({ content: { kind: 'text', text: 'Ajout de test' } });
  await expect(write()).rejects.toThrow('Le brouillon a changé');
  await expect(invoke('architect_read_project_file', { target: { kind: 'version', key: { blueprintId, number: 2 } }, path }))
    .rejects.toThrow('Ressource de démo introuvable');
});

test('creates a project and opens an adapted system with a new conversation', async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const project = await invoke('architect_create_project', { name: 'Atelier' }) as ArchitectProject;
  const key = { blueprintId: 'catalogue', number: 2 };
  const draft = await invoke('architect_adapt_version', { key, projectId: project.id, name: 'Catalogue du studio' }) as BlueprintDraft;
  expect(draft).toMatchObject({ projectId: project.id, origin: key, conversationId: null });
  const linked = await invoke('architect_ensure_conversation', { blueprintId: draft.id }) as BlueprintDraft;
  expect(linked.conversationId).toBeTruthy();
  expect(await invoke('db_get_conversation', { id: linked.conversationId })).toMatchObject({ title: draft.name, message_count: 0 });
  expect(await invoke('architect_ensure_conversation', { blueprintId: draft.id })).toMatchObject({ conversationId: linked.conversationId });
});

test('validates changes without saving, then freezes settings and resources in a new version', async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const blueprintId = 'catalogue';
  const draft = await invoke('architect_get_draft', { blueprintId }) as BlueprintDraft;
  const path = 'resources/criteres.md';
  const input = {
    blueprintId, expectedRevision: draft.revision,
    batch: { files: [{ kind: 'write', path, text: 'Nouveaux critères.' }], settings: { workingFolderMode: 'perExecution' } },
  };
  expect(await invoke('architect_validate_draft', input)).toMatchObject({ settings: input.batch.settings });
  expect(await invoke('architect_get_draft', { blueprintId })).toMatchObject({ revision: draft.revision });
  await expect(invoke('architect_save_draft', { ...input, batch: { files: [{ kind: 'write', path: 'resources/../agsdl.json', text: '' }] } })).rejects.toThrow();
  const saved = await invoke('architect_save_draft', input) as ProjectView;
  const version = await invoke('architect_save_version', { blueprintId, expectedRevision: saved.revision }) as BlueprintVersion;
  expect(version).toMatchObject({ number: 3, document: { annexes: { [path]: 'Nouveaux critères.' } }, project: { settings: input.batch.settings } });
  expect(await invoke('architect_schedule_list')).toMatchObject([{ latestNumber: 3 }]);
  await invoke('architect_save_draft', { ...input, expectedRevision: saved.revision, batch: { files: [{ kind: 'remove', path }] } });
  expect(await invoke('architect_get_version', { key: { blueprintId, number: 3 } })).toMatchObject({ document: version.document });
});

test('the demo chat builds a first daily plan from an empty draft through the versioned project tools', async () => {
  const { createEmptyBlueprintDocument } = await import('../services/agsdl/design');
  const { dailyPlan, planFromChat } = await import('./chatPlan');
  const calls: { tool_name: string; tool_call_id: string; args: Record<string, unknown> }[] = [];
  const { invoke } = createDemoRuntime((event, payload) => {
    if (event === 'ai:tool-request') calls.push(payload as typeof calls[number]);
  }, { architect: true });
  const name = 'Plan du jour';
  const empty = await invoke('architect_create_blueprint', {
    name, projectId: 'demo-empty-library', document: createEmptyBlueprintDocument(name),
  }) as BlueprintDraft;
  const blueprintId = empty.id;
  const { conversationId } = await invoke('architect_ensure_conversation', { blueprintId }) as BlueprintDraft;
  const content = 'Trie les tâches urgentes marquées ! et fais valider le plan.';
  await invoke('ai_stream_chat', { request: { conversation_id: conversationId, request_id: 'plan',
    messages: [{ role: 'user', content }] } });
  await new Promise(resolve => setTimeout(resolve, 650));
  expect(calls[0].tool_name).toBe('agsdl_get');
  await invoke('ai_submit_tool_result', { request: { request_id: 'plan', tool_call_id: calls[0].tool_call_id,
    result: JSON.stringify({ blueprint_id: blueprintId, revision: 'session' }) } });
  expect(calls[1]).toMatchObject({ tool_name: 'agsdl_update', args: { blueprint_id: blueprintId, expected_revision: 'session' } });
  const [write] = calls[1].args.file_operations as { file: string; text: string }[];
  const input = { blueprintId, expectedRevision: empty.revision, batch: { files: [{ kind: 'write', path: write.file, text: write.text }] } };
  const draft = await invoke('architect_save_draft', input) as ProjectView;
  const saved = await invoke('architect_save_version', { blueprintId, expectedRevision: draft.revision }) as BlueprintVersion;
  expect(saved.number).toBe(1);
  const source = saved.document.source;
  expect(JSON.parse(source)).toMatchObject({ id: JSON.parse(empty.document.source).id, flow: { entry: 'prioritize',
    steps: { organize: { next: 'review' }, review: { type: 'approval' } } } });
  expect(planFromChat(content, source)).toBeUndefined();
  await expect(invoke('architect_save_draft', { ...input, expectedRevision: draft.revision })).rejects.toThrow('système vide');
  const noApproval = planFromChat('Trie les tâches urgentes marquées ! sans validation.', empty.document.source)!;
  expect(JSON.parse(noApproval.file_operations[0].text).flow.steps.review).toBeUndefined();
  expect(dailyPlan('Préparer\n! Répondre').plan).toBe('À traiter en priorité\n• Répondre\n\nEnsuite\n• Préparer');
});
