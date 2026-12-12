import { describe,expect,test } from 'bun:test';
import { validateDocument } from '../services/agsdl/document';
import { projectViewer } from '../services/agsdl/viewer';
import type { Task } from '../types';
import { blueprintWorkflowSteps,type DemoBlueprint,type DemoBlueprintUse } from './blueprintLaunch';
import { demoConversations,demoMessages,demoPlans,demoProjects,demoTasks } from './fixtures';
import { DEMO_MACRO_LIBRARY_ID } from './macroBlueprintLibrary';
import { createDemoRuntime,DemoUnsupportedCommand } from './runtime';

describe('isolated Macro demo runtime', () => {
  test('provides projects, real AgSDL source and task conversations', async () => {
    const demo = createDemoRuntime();
    const bootstrap = await demo.invoke('workspace_get_bootstrap') as { standaloneProjects: unknown[] };
    expect((bootstrap.standaloneProjects as { id: string }[]).filter(project => project.id !== DEMO_MACRO_LIBRARY_ID)).toHaveLength(5);
    expect((bootstrap.standaloneProjects as { id: string }[]).some(project => project.id === DEMO_MACRO_LIBRARY_ID)).toBe(true);
    const file = await demo.invoke('fs_read_file', {
      path: 'branches/main/plans/demo-release/plan.json',
      workspaceScope: 'metadata', workspacePath: '/demo/luma',
    }) as { content: string };
    const plan = JSON.parse(file.content);
    expect(JSON.parse(plan.agsdl.source).agents).toBeDefined();
    const catalog = await demo.invoke('workspace_list_tasks') as { tasks: Task[] };
    expect(catalog.tasks.map(task => task.id).sort()).toEqual(demo.tasks.map(task => task.id).sort());
    expect(await demo.invoke('db_list_messages', { conversationId: 'demo-task-chat' })).toHaveLength(2);
  });

  test('keeps metadata separated between synthetic projects', async () => {
    const demo = createDemoRuntime();
    const path = 'branches/main/plans/demo-release/plan.json';
    await demo.invoke('fs_read_file', { path, workspaceScope: 'metadata', workspacePath: '/demo/luma' });
    await expect(demo.invoke('fs_read_file', { path, workspaceScope: 'metadata', workspacePath: '/demo/atlas' })).rejects.toThrow('introuvable');
  });

  test('every fixture task opens its explicitly linked graph without activating another task', async () => {
    const demo = createDemoRuntime();
    for (const task of demo.tasks) {
      const graph = await demo.invoke('demo_task_execution_graph', { taskId: task.id }) as import('../services/taskExecutionGraph').TaskExecutionGraph;
      expect(graph.taskPaths[graph.selectedPath]).toBe(task.id);
      for (const report of await validateDocument(graph.source)) {
        if (typeof report.documentReportJson !== 'string') throw new Error('Missing AgSDL reader report');
        expect(JSON.parse(report.documentReportJson).valid).toBe(true);
      }
      const document = projectViewer(graph.source, { display: graph.display, migration: graph.migration });
      expect([...document.graphs.flatMap(graph => graph.cards), ...document.declarations].some(card => card.path === graph.selectedPath)).toBe(true);
    }
    expect(await demo.invoke('demo_task_execution_graph', { taskId: 'missing' })).toBeNull();
  });

  test('writes only to memory and a new runtime resets the scenario', async () => {
    const demo = createDemoRuntime();
    const path = '/demo/luma/README.md';
    await demo.invoke('fs_write_file', { path, content: 'Changed in the demo' });
    expect(await demo.invoke('fs_read_file', { path })).toMatchObject({ content: 'Changed in the demo' });
    expect(await createDemoRuntime().invoke('fs_read_file', { path })).not.toMatchObject({ content: 'Changed in the demo' });
    await demo.invoke('fs_write_file', { path: '/outside/demo/example.txt', content: 'still virtual' });
    expect(demo.files.get('/outside/demo/example.txt')).toBe('still virtual');
  });

  test('persists messages using the same params envelope as the real IPC wrapper', async () => {
    const demo = createDemoRuntime();
    await demo.invoke('db_create_message', { params: { id: 'demo-sent', conversationId: 'demo-chat', role: 'user', content: 'Hello' } });
    expect(await demo.invoke('db_list_messages', { conversationId: 'demo-chat' })).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'demo-sent', role: 'user', content: 'Hello', conversation_id: 'demo-chat' }),
    ]));
  });

  test('refreshes the demo plan catalog when a custom icon is removed from persisted metadata', async () => {
    const demo = createDemoRuntime();
    const args = { path: 'branches/main/plans/demo-release/plan.json', workspaceScope: 'metadata', workspacePath: '/demo/luma' };
    const file = await demo.invoke('fs_read_file', args) as { content: string };
    const plan = JSON.parse(file.content);
    await demo.invoke('fs_write_file', { ...args, content: JSON.stringify({ ...plan, icon: 'shield' }) });
    expect((demo.plans.find(item => item.id === plan.id) as { icon?: string })?.icon).toBe('shield');
    delete plan.icon;
    await demo.invoke('fs_write_file', { ...args, content: JSON.stringify(plan) });
    expect((demo.plans.find(item => item.id === plan.id) as { icon?: string })?.icon).toBeUndefined();
  });

  test('stores settings and supports conditional updates without a database', async () => {
    const demo = createDemoRuntime();
    expect(await demo.invoke('db_compare_and_swap_app_setting', { key: 'draft', expectedValueJson: null, valueJson: 'first' })).toEqual({ applied: true });
    expect(await demo.invoke('db_compare_and_swap_app_setting', { key: 'draft', expectedValueJson: null, valueJson: 'lost' })).toEqual({ applied: false });
    expect(await demo.invoke('db_get_app_setting', { key: 'draft' })).toMatchObject({ value_json: 'first' });
    expect(await createDemoRuntime().invoke('db_get_app_setting', { key: 'draft' })).toBeNull();
  });

  test('simulates a response and Stop cancels it', async () => {
    const events: string[] = [];
    const demo = createDemoRuntime(name => events.push(name));
    await demo.invoke('ai_stream_chat', { request: { request_id: 'cancelled' } });
    await demo.invoke('ai_cancel_stream', { requestId: 'cancelled' });
    await new Promise(resolve => setTimeout(resolve, 650));
    expect(events).toEqual([]);
    await demo.invoke('ai_stream_chat', { request: { request_id: 'complete' } });
    await new Promise(resolve => setTimeout(resolve, 650));
    expect(events).toEqual(['ai:stream', 'ai:done']);
  });

  test('routes an Architect download request to the simulated tool and waits for its reply', async () => {
    const events: { name: string; payload: unknown }[] = [];
    const demo = createDemoRuntime((name, payload) => events.push({ name, payload }));
    await demo.invoke('ai_stream_chat', { request: {
      request_id: 'download', conversation_id: 'demo-ingestion-chat',
      messages: [{ role: 'user', content: 'Télécharge la version 2.' }],
    } });
    await new Promise(resolve => setTimeout(resolve, 650));
    const event = events[0]!;
    expect(event).toMatchObject({ name: 'ai:tool-request', payload: { request_id: 'download', tool_name: 'agsdl_download', args: { version: 2 } } });
    expect(events).toHaveLength(1);
    await demo.invoke('ai_submit_tool_result', { request: {
      request_id: 'download', tool_call_id: (event.payload as { tool_call_id: string }).tool_call_id, result: 'ready', submission_id: 'download-receipt',
    } });
    expect(events.map(item => item.name)).toEqual(['ai:tool-request', 'ai:stream', 'ai:done']);
    expect(events[2]?.payload).toMatchObject({ accepted_submission_ids: ['download-receipt'] });
  });

  test('saves an adapted system from its own chat using the current library revision', async () => {
    const events: { name: string; payload: unknown }[] = [];
    const demo = createDemoRuntime((name, payload) => events.push({ name, payload }), { architect: true });
    const draft = await demo.invoke('architect_adapt_version', {
      key: { blueprintId: 'portal-review', number: 1 }, projectId: 'demo-studio', name: 'Revue avant publication',
    }) as { id: string };
    const chat = await demo.invoke('architect_ensure_conversation', { blueprintId: draft.id }) as { conversationId: string };
    await demo.invoke('ai_stream_chat', { request: {
      request_id: 'save', conversation_id: chat.conversationId,
      messages: [{ role: 'user', content: 'Enregistre une version « Vérification du portail ».' }],
    } });
    await new Promise(resolve => setTimeout(resolve, 650));
    const reply = (index: number, result: string) => demo.invoke('ai_submit_tool_result', { request: {
      request_id: 'save', tool_call_id: (events[index].payload as { tool_call_id: string }).tool_call_id,
      result, submission_id: 'receipt-' + index,
    } });
    expect(events[0]).toMatchObject({ name: 'ai:tool-request', payload: { tool_name: 'agsdl_get' } });
    await reply(0, JSON.stringify({ revision: 'current-draft' }));
    expect(events[1]).toMatchObject({ name: 'ai:tool-request', payload: {
      tool_name: 'agsdl_save_version', args: { expected_revision: 'current-draft', note: 'Vérification du portail' },
    } });
    await reply(1, 'Version 1 saved.');
    expect(events.at(-1)).toMatchObject({ name: 'ai:done', payload: { accepted_submission_ids: ['receipt-0', 'receipt-1'] } });
  });

  test('never forwards unknown commands or arbitrary native HTTP requests', async () => {
    const demo = createDemoRuntime();
    await expect(demo.invoke('shell_execute', { command: 'anything' })).rejects.toBeInstanceOf(DemoUnsupportedCommand);
    await expect(demo.invoke('plugin:http|fetch', { clientConfig: { url: 'https://example.invalid' } })).rejects.toBeInstanceOf(DemoUnsupportedCommand);
    expect(demo.unsupported.has('shell_execute')).toBe(true);
  });
});

describe('populated demo scenarios', () => {
  test('all reauthored demo systems use the 0.3 reader and retain their displayed component paths', async () => {
    for (const plan of demoPlans) {
      expect(JSON.parse(plan.agsdl.source).contract).toBe('agsdl-0.3.0');
      const reports = await validateDocument(plan.agsdl.source);
      expect(reports.every(report => report.results.every(result => result.verdict === 'pass'))).toBe(true);
      const viewer = projectViewer(plan.agsdl.source, plan.agsdl);
      expect(viewer.declarations.length).toBeGreaterThan(0);
    }
  });
  test('every project has its own plans, conversations and virtual files', async () => {
    const demo = createDemoRuntime();
    for (const project of demoProjects) {
      const context = await demo.invoke('db_get_project_context_state', { projectId: project.id }) as { last_plan_id: string; architect_conversation_id: string };
      if (project.id === 'demo-empty') {
        expect(context).toMatchObject({ last_plan_id: null, architect_conversation_id: null });
        expect(await demo.invoke('fs_read_file', { path: `${project.path}/README.md` })).toHaveProperty('content');
        continue;
      }
      expect(demoPlans.find(plan => plan.id === context.last_plan_id)?.projectId).toBe(project.id);
      expect(demoConversations.find(chat => chat.id === context.architect_conversation_id)?.project_id).toBe(project.id);
      expect(await demo.invoke('fs_read_file', { path: `${project.path}/README.md` })).toHaveProperty('content');
      const listing = await demo.invoke('workspace_architect_list_plans', { request: { branchName: 'main', scopedProjectIdsHint: [project.id] } }) as { plans: Array<{ projectId: string }> };
      expect(listing.plans.length).toBeGreaterThan(0);
      expect(listing.plans.every(plan => plan.projectId === project.id)).toBe(true);
      const activation = await demo.invoke('workspace_architect_activate_plan_head', { request: { planId: context.last_plan_id } });
      expect(activation).toMatchObject({ conversationId: context.architect_conversation_id, sharedConversation: false });
    }
  });
  test('remembers the selected plan independently for each project until reload', async () => {
    const demo = createDemoRuntime();
    await demo.invoke('db_upsert_project_context_state', { input: { project_id: 'demo-atlas', last_plan_id: 'demo-quality', architect_conversation_id: 'demo-quality-chat' } });
    expect(await demo.invoke('db_get_project_context_state', { projectId: 'demo-atlas' })).toMatchObject({ last_plan_id: 'demo-quality' });
    expect(await demo.invoke('db_get_project_context_state', { projectId: 'demo-luma' })).toMatchObject({ last_plan_id: 'demo-release' });
    expect(await createDemoRuntime().invoke('db_get_project_context_state', { projectId: 'demo-atlas' })).toMatchObject({ last_plan_id: 'demo-assistant' });
  });
  test('task and conversation references remain consistent across waiting, failed and completed examples', () => {
    expect(new Set(demoTasks.map(task => task.status)).size).toBe(7);
    expect(demoTasks.some(task => task.archived_at && task.status === 'Completed')).toBe(true);
    for (const task of demoTasks) {
      const plan = demoPlans.find(plan => plan.id === task.plan_id)!;
      expect(plan).toBeDefined();
      expect(plan.projectId === task.project_id || plan.projectId === DEMO_MACRO_LIBRARY_ID).toBe(true);
      expect(demoProjects.some(project => project.id === task.project_id && project.id !== DEMO_MACRO_LIBRARY_ID)).toBe(true);
      for (const dependency of task.dependencies) expect(demoTasks.some(other => other.id === dependency && other.project_id === task.project_id)).toBe(true);
      if (task.conversation_id) expect(demoConversations.find(chat => chat.id === task.conversation_id)?.task_id).toBe(task.id);
    }
    for (const chat of demoConversations) expect(chat.message_count).toBe(demoMessages.filter(message => message.conversation_id === chat.id).length);
  });
});


describe('demo blueprint preparation and launch', () => {
  test('shared blueprints launch individual task cards and accept input in the waiting task', async () => {
    const runtime = createDemoRuntime();
    const catalog = await runtime.invoke('demo_blueprint_catalog') as DemoBlueprint[];
    expect(catalog.filter(item => item.shared)).toHaveLength(2);
    const draft = await runtime.invoke('demo_blueprint_prepare', { projectId: 'demo-atlas', blueprintId: 'macro-assistant' }) as DemoBlueprintUse;
    const use = await runtime.invoke('demo_blueprint_start', { id: draft.id }) as DemoBlueprintUse;
    const task = runtime.tasks.find(task => task.id === use.taskIds[0])!;
    expect(task.status).toBe('AwaitingResponse');
    expect(runtime.tasks.some(task => task.id === use.id)).toBe(false);
    await runtime.invoke('demo_blueprint_advance', { id: use.id });
    expect(task.status).toBe('AwaitingResponse');
    await runtime.invoke('db_create_message', { params: { conversationId: task.conversation_id, role: 'user', content: 'Prepare a summary' } });
    expect(task.status).toBe('InProgress');
    const messages = await runtime.invoke('db_list_messages', { conversationId: task.conversation_id }) as { role: string }[];
    expect(messages.filter(message => message.role === 'user')).toHaveLength(1);
    await runtime.invoke('demo_blueprint_advance', { id: use.id });
    expect(task.status).toBe('Completed');
  });

  test('launched tasks retain the captured graph after the blueprint changes', async () => {
    const demo = createDemoRuntime();
    const catalog = await demo.invoke('demo_blueprint_catalog') as DemoBlueprint[];
    const blueprint = catalog.find(item => item.id === 'demo-quality')!;
    const use = await demo.invoke('demo_blueprint_prepare', { projectId: 'demo-atlas', blueprintId: blueprint.id, values: Object.fromEntries(blueprint.fields.map(field => [field.id, field.value || 'Example'])) }) as DemoBlueprintUse;
    const started = await demo.invoke('demo_blueprint_start', { id: use.id }) as DemoBlueprintUse;
    const graph = await demo.invoke('demo_task_execution_graph', { taskId: started.taskIds[0] }) as import('../services/taskExecutionGraph').TaskExecutionGraph;
    demo.plans.find(plan => plan.id === blueprint.id)!.agsdl.source = '{}';
    const reopened = await demo.invoke('demo_task_execution_graph', { taskId: started.taskIds[0] }) as import('../services/taskExecutionGraph').TaskExecutionGraph;
    expect(reopened.source).toBe(graph.source);
    expect(new Set(Object.values(reopened.taskPaths))).toEqual(new Set(started.taskIds));
    expect(reopened.taskPaths[reopened.selectedPath]).toBe(started.taskIds[0]);
  });

  test('a workflow creates one independent task per agent without a parent or duplicate launch', async () => {
    const runtime = createDemoRuntime();
    const initialCount = runtime.tasks.length;
    const draft = await runtime.invoke('demo_blueprint_prepare', { projectId: 'demo-luma', blueprintId: 'macro-chantier' }) as DemoBlueprintUse;
    const started = await runtime.invoke('demo_blueprint_start', { id: draft.id }) as DemoBlueprintUse;
    await runtime.invoke('demo_blueprint_start', { id: draft.id });
    expect(runtime.tasks).toHaveLength(initialCount + blueprintWorkflowSteps(started.blueprint).length);
    const created = runtime.tasks.filter(task => started.taskIds.includes(task.id));
    expect(created).toHaveLength(3);
    expect(created.every(task => !('parent_task_id' in task))).toBe(true);
    expect(new Set(created.map(task => task.conversation_id)).size).toBe(3);
  });

  test('common blueprints use the editable Architect documents and reject the library as a launch project', async () => {
    const runtime = createDemoRuntime();
    const args = { path: 'branches/main/plans/macro-assistant/plan.json', workspaceScope: 'metadata', workspacePath: '/demo/macro' };
    const file = await runtime.invoke('fs_read_file', args) as { content: string };
    const plan = JSON.parse(file.content);
    const source = JSON.parse(plan.agsdl.source);
    source.agents.agent1.instructions = [{ value: 'Updated shared instructions' }];
    plan.agsdl.source = JSON.stringify(source);
    await runtime.invoke('fs_write_file', { ...args, content: JSON.stringify(plan) });
    const catalog = await runtime.invoke('demo_blueprint_catalog') as DemoBlueprint[];
    const shared = catalog.find(item => item.id === 'macro-assistant')!;
    expect(shared).toMatchObject({ shared: true, projectIds: [] });
    expect(shared.agents[0].prompt).toBe('Updated shared instructions');
    for (const projectId of ['demo-luma', 'demo-atlas']) {
      const use = await runtime.invoke('demo_blueprint_prepare', { projectId, blueprintId: shared.id }) as DemoBlueprintUse;
      expect(use.blueprint.agents[0].prompt).toBe('Updated shared instructions');
    }
    await expect(runtime.invoke('demo_blueprint_prepare', { projectId: plan.projectId, blueprintId: shared.id })).rejects.toThrow('Choisissez un projet');
  });

  test('a complete blueprint launches without an extra objective or model selection', async () => {
    const runtime = createDemoRuntime();
    const draft = await runtime.invoke('demo_blueprint_prepare', { projectId: 'demo-luma', blueprintId: 'demo-voice' }) as DemoBlueprintUse;
    const started = await runtime.invoke('demo_blueprint_start', { id: draft.id }) as DemoBlueprintUse;
    expect(started.state).toBe('running');
    expect(started.taskIds.length).toBeGreaterThan(0);
    const catalog = await runtime.invoke('demo_blueprint_catalog') as DemoBlueprint[];
    expect(catalog.find(item => item.id === 'demo-voice')?.fields[0].value).toBe('Macro AI · Démo');
  });

  test('autosave updates one stable draft without launching tasks', async () => {
    const runtime = createDemoRuntime();
    const id = 'demo-autosaved-draft';
    const first = await runtime.invoke('demo_blueprint_prepare', { id, projectId: 'demo-luma', blueprintId: 'demo-release', objective: 'First input', values: { releaseVersion: '2' } }) as DemoBlueprintUse;
    const last = await runtime.invoke('demo_blueprint_prepare', { id, projectId: 'demo-luma', blueprintId: 'demo-release', objective: 'Latest input', values: { releaseVersion: '2.4.0' } }) as DemoBlueprintUse;
    expect(first.id).toBe(id);
    expect(last.id).toBe(id);
    expect((await runtime.invoke('demo_blueprint_uses') as DemoBlueprintUse[]).filter(use => use.id === id)).toEqual([expect.objectContaining({ id, objective: 'Latest input', values: { releaseVersion: '2.4.0' }, state: 'prepared', taskIds: [] })]);
  });

  test('only permits blueprints attached to the target project', async () => {
    const runtime = createDemoRuntime();
    const catalog = await runtime.invoke('demo_blueprint_catalog') as DemoBlueprint[];
    for (const project of demoProjects.filter(project => project.id !== DEMO_MACRO_LIBRARY_ID)) {
      expect(catalog.filter(item => item.projectIds.includes(project.id)).map(item => item.id)).toEqual(demoPlans.filter(plan => plan.projectId === project.id).map(plan => plan.id));
    }
    await expect(runtime.invoke('demo_blueprint_prepare', { projectId: 'demo-atlas', blueprintId: 'demo-release', objective: 'Cross-project test' })).rejects.toThrow('rattaché');
    expect(await runtime.invoke('demo_blueprint_uses')).toEqual([expect.objectContaining({ id: 'demo-prepared-release', state: 'prepared', taskIds: [] })]);
    const atlas = await runtime.invoke('demo_blueprint_prepare', { projectId: 'demo-atlas', blueprintId: 'demo-quality', objective: 'Review QA', values: { model: 'Macro AI · Démo' } }) as DemoBlueprintUse;
    const started = await runtime.invoke('demo_blueprint_start', { id: atlas.id }) as DemoBlueprintUse;
    const tasks = (await runtime.invoke('workspace_list_tasks') as { tasks: Task[] }).tasks.filter(task => started.taskIds.includes(task.id));
    expect(tasks.length).toBeGreaterThan(0);
    expect(tasks.every(task => task.project_id === 'demo-atlas' && task.plan_id === 'demo-quality')).toBe(true);
  });

  test('reads Architect defaults while keeping each prepared use independent', async () => {
    const runtime = createDemoRuntime();
    const path = 'branches/main/plans/demo-release/plan.json';
    const file = await runtime.invoke('fs_read_file', { path, workspaceScope: 'metadata', workspacePath: '/demo/luma' }) as { content: string };
    const plan = JSON.parse(file.content);
    plan.agsdl.design.requirements[0].value = '2.4.0';
    await runtime.invoke('fs_write_file', { path, workspaceScope: 'metadata', workspacePath: '/demo/luma', content: JSON.stringify(plan) });
    const prepared = await runtime.invoke('demo_blueprint_prepare', { projectId: 'demo-luma', blueprintId: plan.id, objective: 'Release QA' }) as DemoBlueprintUse;
    expect(prepared.blueprint.fields[0].value).toBe('2.4.0');
    plan.agsdl.design.requirements[0].value = '3.0.0';
    await runtime.invoke('fs_write_file', { path, workspaceScope: 'metadata', workspacePath: '/demo/luma', content: JSON.stringify(plan) });
    expect((await runtime.invoke('demo_blueprint_catalog') as DemoBlueprint[]).find(item => item.id === plan.id)?.fields[0].value).toBe('3.0.0');
    expect((await runtime.invoke('demo_blueprint_uses') as DemoBlueprintUse[]).find(use => use.id === prepared.id)!.blueprint.fields[0].value).toBe('2.4.0');
    await expect(runtime.invoke('demo_blueprint_prepare', { projectId: 'unknown', blueprintId: plan.id })).rejects.toThrow('projet');
  });

  test('saves incomplete inputs, resumes the same preparation and rejects an incomplete launch', async () => {
    const runtime = createDemoRuntime();
    const draft = await runtime.invoke('demo_blueprint_prepare', { blueprintId: 'demo-release', projectId: 'demo-luma', objective: 'Release QA', values: { releaseVersion: '2.4' } }) as DemoBlueprintUse;
    expect(draft.state).toBe('prepared');
    expect(draft.taskIds).toEqual([]);
    await expect(runtime.invoke('demo_blueprint_start', { id: draft.id })).rejects.toThrow('Complétez');
    const catalog = await runtime.invoke('demo_blueprint_catalog') as DemoBlueprint[];
    const release = catalog.find(item => item.id === 'demo-release')!;
    const values = Object.fromEntries(release.fields.map(field => [field.id, field.value || 'Exemple QA']));
    const resumed = await runtime.invoke('demo_blueprint_prepare', { id: draft.id, blueprintId: release.id, projectId: 'demo-luma', objective: 'Release QA', values }) as DemoBlueprintUse;
    expect(resumed.id).toBe(draft.id);
    expect(await runtime.invoke('demo_blueprint_uses')).toHaveLength(2);
    const started = await runtime.invoke('demo_blueprint_start', { id: draft.id }) as DemoBlueprintUse;
    const repeat = await runtime.invoke('demo_blueprint_start', { id: draft.id }) as DemoBlueprintUse;
    expect(repeat.taskIds).toEqual(started.taskIds);
    const tasks = (await runtime.invoke('workspace_list_tasks') as { tasks: Task[] }).tasks.filter(task => started.taskIds.includes(task.id));
    expect(tasks).toHaveLength(blueprintWorkflowSteps(release).length);
    expect(tasks.filter(task => task.status === 'InProgress')).toHaveLength(1);
    expect(tasks.filter(task => task.status === 'Blocked')).toHaveLength(blueprintWorkflowSteps(release).length - 1);
    expect(await runtime.invoke('db_list_messages', { conversationId: tasks[0].conversation_id })).toEqual(expect.arrayContaining([expect.objectContaining({ content: expect.stringContaining('Release QA') })]));
    for (let index = 0; index < blueprintWorkflowSteps(release).length; index++) await runtime.invoke('demo_blueprint_advance', { id: started.id });
    const updatedCatalog = await runtime.invoke('workspace_list_tasks') as { tasks: Task[] };
    expect(started.taskIds.map(id => updatedCatalog.tasks.find(task => task.id === id)?.status))
      .toEqual(['Completed', 'Completed', 'InReview']);
    const reviewMessages = await runtime.invoke('db_list_messages', { conversationId: tasks[2].conversation_id }) as { content: string }[];
    const report = reviewMessages.map(message => message.content).join(' ');
    expect(report).toContain('**iOS** — signature valide et démarrage réussi.');
    expect(report).toContain('**Android** — signature valide et démarrage réussi.');
    expect(report).not.toContain('1.7.2');
    expect(reviewMessages).toHaveLength(2);
    expect(reviewMessages.map(message => message.content).join(' ')).not.toContain('Cette tâche attend ses prérequis');
    const checklistMessages = await runtime.invoke('db_list_messages', { conversationId: tasks[0].conversation_id }) as { content: string }[];
    expect(checklistMessages.map(message => message.content).join(' ')).toContain('signatures présentes');
    expect((await runtime.invoke('demo_blueprint_uses') as DemoBlueprintUse[]).find(use => use.id === started.id)!.state).toBe('running');
    await expect(runtime.invoke('demo_blueprint_prepare', { id: draft.id, blueprintId: release.id, projectId: 'demo-luma' })).rejects.toThrow('déjà été lancée');
    expect(await createDemoRuntime().invoke('demo_blueprint_uses')).toEqual([expect.objectContaining({ id: 'demo-prepared-release', state: 'prepared', taskIds: [] })]);
  });
});
