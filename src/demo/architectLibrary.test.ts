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
  expect(projectViewer(draft.document.source).graphs[0].cards.map(card => card.title))
    .toContain('Valider le rapport');
  expect(history.every(item => !projectViewer(item.document.source).graphs[0].cards.some(card => card.title === 'Valider le rapport'))).toBe(true);
  expect(projectInventory(draft.document.source)?.counts).toEqual({ agents: 3, skills: 1, tools: 1 });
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
