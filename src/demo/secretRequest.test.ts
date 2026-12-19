import { expect, test } from 'bun:test';
import { isPrivateCallServer, readSecretRequest, storableSecretRefs } from '../services/chatPrivateCall';
import { demoConversations } from './fixtures';
import { createDemoRuntime } from './runtime';

test('the demo Chat asks for a key through a simulated private card and drops the value', async () => {
  const calls: { tool_name: string; tool_call_id: string; args: Record<string, unknown> }[] = [];
  const replies: string[] = [];
  const { invoke } = createDemoRuntime((event, payload) => {
    if (event === 'ai:tool-request') calls.push(payload as typeof calls[number]);
    if (event === 'ai:done') replies.push((payload as { visible_text: string }).visible_text);
  });
  const snapshot = await invoke('config_get_snapshot', { projectIds: [] }) as { effective: { tools: { mcpServers: Record<string, Record<string, unknown>> } } };
  expect(isPrivateCallServer(snapshot.effective.tools.mcpServers.facturation)).toBe(true);
  const chat = demoConversations.find(conversation => conversation.scope_mode === 'Chat')!;
  await invoke('ai_stream_chat', { request: { conversation_id: chat.id, request_id: 'secret',
    messages: [{ role: 'user', content: 'Où en est la facture F-2026-11 ?' }] } });
  await new Promise(resolve => setTimeout(resolve, 650));
  expect(calls[0].tool_name).toBe('request_secret');
  const request = readSecretRequest(calls[0].args);
  expect(request.destination).toMatchObject({ serverId: 'facturation', delivery: { kind: 'header', name: 'X-Api-Key' } });

  const prompts: Record<string, unknown>[] = [];
  const answer = (values: Record<string, string> | null) => {
    const outcome = invoke('mcp_private_call', {
      selector: { serverId: 'facturation', projectIds: [] }, toolName: 'invoice_status', arguments: {},
      resultSelection: { field: 'status', choices: ['payée', 'en attente'] }, fields: [{ name: 'API_KEY', secret: true }],
      delivery: { kind: 'header', name: 'X-Api-Key' },
      channel: { onmessage: (prompt: Record<string, unknown>) => prompts.push(prompt) },
    });
    return invoke('mcp_private_reply', { id: prompts.at(-1)!.id, values }).then(() => outcome);
  };
  expect(await answer({ API_KEY: 'synthetic-demo-key' })).toEqual({ kind: 'completed', choice: 1 });
  expect(prompts[0]).toMatchObject({ destination: 'https://facturation.example.com/mcp', headerName: 'x-api-key' });
  expect(await answer(null)).toEqual({ kind: 'declined' });

  const busyPrompts: Record<string, unknown>[] = [];
  const open = () => invoke('mcp_private_call', {
    selector: { serverId: 'facturation', projectIds: [] }, toolName: 'invoice_status', arguments: {},
    fields: [{ name: 'API_KEY', secret: true }], delivery: { kind: 'header', name: 'X-Api-Key' },
    channel: { onmessage: (prompt: Record<string, unknown>) => busyPrompts.push(prompt) },
  });
  const first = open();
  await expect(open()).rejects.toThrow('already active');
  expect(busyPrompts).toHaveLength(1);
  await invoke('mcp_private_reply', { id: busyPrompts[0].id, values: null });
  expect(await first).toEqual({ kind: 'declined' });
  await expect(invoke('mcp_private_reply', { id: prompts[0].id, values: { API_KEY: 'late' } })).rejects.toThrow();

  await invoke('ai_submit_tool_result', { request: { request_id: 'secret', tool_call_id: calls[0].tool_call_id,
    result: JSON.stringify({ field: 'status', value: 'en attente' }) } });
  expect(replies.at(-1)).toContain('F-2026-11 est en attente');
  expect(replies.join(' ')).not.toContain('synthetic-demo-key');
});

test('the demo Chat saves a login in the simulated vault without keeping it', async () => {
  const calls: { tool_name: string; tool_call_id: string; args: Record<string, unknown> }[] = [];
  const replies: string[] = [];
  const { invoke } = createDemoRuntime((event, payload) => {
    if (event === 'ai:tool-request') calls.push(payload as typeof calls[number]);
    if (event === 'ai:done') replies.push((payload as { visible_text: string }).visible_text);
  });
  const snapshot = await invoke('config_get_snapshot', { projectIds: [] }) as { effective: { tools: { mcpServers: Record<string, Record<string, unknown>> } } };
  const chat = demoConversations.find(conversation => conversation.scope_mode === 'Chat')!;
  await invoke('ai_stream_chat', { request: { conversation_id: chat.id, request_id: 'store',
    messages: [{ role: 'user', content: 'Connecte la base clients avec mon mot de passe' }] } });
  await new Promise(resolve => setTimeout(resolve, 650));
  const request = readSecretRequest(calls[0].args);
  expect(request.destination.kind).toBe('store');
  const refs = request.destination.kind === 'store' ? request.destination.secretRefs : {};
  expect(storableSecretRefs({ declaredMcpServers: snapshot.effective.tools.mcpServers })).toEqual(expect.arrayContaining(Object.values(refs)));

  const prompts: Record<string, unknown>[] = [];
  const outcome = invoke('secret_request_store', {
    fields: request.fields.map(({ name, secret }) => ({ name, secret })),
    secretRefs: request.fields.map(field => refs[field.name]),
    channel: { onmessage: (prompt: Record<string, unknown>) => prompts.push(prompt) },
  });
  expect(prompts[0]).toMatchObject({ targets: [
    { field: 'DB_USER', kind: 'mcpEnv', serverName: 'Base clients', key: 'DB_USER', replaces: false },
    { field: 'DB_PASSWORD', kind: 'mcpEnv', key: 'DB_PASSWORD' },
  ] });
  await invoke('mcp_private_reply', { id: prompts[0].id, values: { DB_USER: 'alice', DB_PASSWORD: 'phrase secrète été' } });
  expect(await outcome).toEqual({ kind: 'completed', choice: null });

  await invoke('ai_submit_tool_result', { request: { request_id: 'store', tool_call_id: calls[0].tool_call_id,
    result: 'saved' } });
  expect(replies.at(-1)).toContain('enregistré dans le coffre');
  expect(replies.join(' ')).not.toContain('phrase secrète été');
});
