import { describe,expect,test } from 'bun:test';
import { demoMessages } from './fixtures';
import { createDemoRuntime,DemoUnsupportedCommand } from './runtime';

describe('isolated Macro demo runtime', () => {
  test('starts with projects, blueprints and Chat conversations, and no code task', async () => {
    const demo = createDemoRuntime();
    const { standaloneProjects } = await demo.invoke('workspace_get_bootstrap') as { standaloneProjects: Array<{ id: string }> };
    expect(standaloneProjects.length).toBeGreaterThan(1);
    const context = await demo.invoke('db_get_project_context_state', { projectId: standaloneProjects[0].id });
    expect(context).toMatchObject({ last_plan_id: null, implement_conversation_id: null });
    const conversations = await demo.invoke('db_list_conversations') as Array<{ scope_mode: string; task_id: string | null; project_id: string | null }>;
    expect(new Set(conversations.map(item => item.scope_mode))).toEqual(new Set(['Chat', 'Architect']));
    expect(conversations.every(item => item.task_id === null)).toBe(true);
    expect(await demo.invoke('db_list_messages', { conversationId: 'demo-chat' })).toHaveLength(2);
    await expect(demo.invoke('workspace_list_tasks')).rejects.toBeInstanceOf(DemoUnsupportedCommand);
  });

  test('writes only to memory and a new runtime resets the scenario', async () => {
    const demo = createDemoRuntime();
    const path = '/demo/studio/README.md';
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
      request_id: 'download', conversation_id: (await demo.invoke('db_list_conversations') as Array<{ id: string; scope_mode: string }>).find(item => item.scope_mode === 'Architect')!.id,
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
    const demo = createDemoRuntime((name, payload) => events.push({ name, payload }));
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

  test('accepts an answer or a kept draft only in a known conversation', async () => {
    const demo = createDemoRuntime();
    const reply = demoMessages.find(message => message.conversation_id === 'demo-chat' && message.role === 'assistant')!;
    const intent = (identity: object, mutation?: string) => demo.invoke('chat_admission_begin_intent', { identity: { conversationId: 'demo-chat', ...identity }, mutation });
    await expect(intent({ kind: 'question', id: reply.id })).resolves.toEqual({ kind: 'conversation' });
    await expect(intent({ kind: 'question', id: 'unknown' })).rejects.toThrow();
    const draft = { kind: 'recovery', id: 'questionnaire-draft' };
    await expect(intent(draft, 'retain')).resolves.toEqual({ kind: 'conversation' });
    await expect(intent(draft, 'remove')).resolves.toEqual({ kind: 'conversation' });
    await expect(intent({ ...draft, conversationId: 'missing' }, 'retain')).rejects.toThrow();
    await expect(demo.invoke('chat_admission_begin', { conversationId: 'demo-chat' })).resolves.toEqual({ kind: 'conversation' });
  });

  test('never forwards unknown commands or arbitrary native HTTP requests', async () => {
    const demo = createDemoRuntime();
    await expect(demo.invoke('shell_execute', { command: 'anything' })).rejects.toBeInstanceOf(DemoUnsupportedCommand);
    await expect(demo.invoke('plugin:http|fetch', { clientConfig: { url: 'https://example.invalid' } })).rejects.toBeInstanceOf(DemoUnsupportedCommand);
    expect(demo.unsupported.has('shell_execute')).toBe(true);
  });
});
