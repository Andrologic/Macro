import type { Project } from '../types';
import type { DbConversation, DbMessage, DbProviderConfig, DbAiModel } from '../services/tauriIpc';
export const DEMO_DATE = new Date(Date.now() - 3_600_000).toISOString();
export interface DemoProjectSeed { id: string; name: string; mount: string; description: string; tags?: string[] }
export const demoProject = (seed: DemoProjectSeed): Project => ({
  id: seed.id, name: seed.name, mountName: seed.mount, path: `/demo/${seed.mount}`,
  created_at: DEMO_DATE, status: 'active', gitSetupState: 'ready',
  metadata: { description: seed.description, tags: seed.tags ?? [], team_members: [], api_contracts: [], dependencies: [] },
});
export const demoProvider: DbProviderConfig = { id: 'demo-provider', name: 'Macro AI · Démo', provider_type: 'openai', base_url: 'https://demo.invalid', api_key: null, has_stored_api_key: true, is_enabled: true, is_local: true, auth_status: 'authenticated', auth_source: null, plan_type: null, account_label: null, token_expires_at: null, created_at: DEMO_DATE, updated_at: DEMO_DATE };
// Not connected at first, so the setup can be tried. Their address leads nowhere: a key typed here reaches no service.
export const demoUnconnectedProviders: DbProviderConfig[] = [
  ['chatgpt', 'ChatGPT', 'chatgpt'], ['copilot', 'GitHub Copilot', 'copilot'], ['openai', 'OpenAI', 'openai'],
  ['zai', 'z.ai', 'openai'], ['anthropic', 'Anthropic', 'anthropic'], ['openrouter', 'OpenRouter', 'openrouter'],
  ['minimax', 'MiniMax', 'openai'], ['opencode-go', 'OpenCode Go', 'openai'],
].map(([id, name, provider_type]) => ({ ...demoProvider, id, name, provider_type, has_stored_api_key: false, is_enabled: false, is_local: false, auth_status: 'unauthenticated' }));
export const demoModel: DbAiModel = { id: 'demo-model', provider_id: demoProvider.id, model_id: 'demo-model', name: 'Assistant simulé', description: 'Réponses locales de démonstration', owned_by: null, pricing_prompt: null, pricing_completion: null, pricing_request: null, reasoning_efforts: null, default_reasoning_effort: null, context_window_tokens: 128000, input_limit_tokens: 120000, output_limit_tokens: 8000, context_window_source: 'manual', context_limits_updated_at: DEMO_DATE, is_enabled: true, is_manual: true, first_seen_at: DEMO_DATE, last_seen_at: DEMO_DATE };
const conversationSeeds: Array<[string, string]> = [
  ['demo-chat', 'Reprise audio hors ligne'],
  ['demo-atlas-chat', 'Livraison du portail client'],
  ['demo-helio-chat', 'Qualité des données'],
  ['demo-meridian-chat', 'Retour d’une tasse cassée'],
];
// Chat stays spontaneous and generic: its conversations belong to no project.
export const demoConversations: DbConversation[] = conversationSeeds.map(([id, title]) => ({
  id, title, scope_mode: 'Chat', project_id: null, task_id: null, group_id: null, description: null, provider_id: 'demo-provider', model_id: 'demo-model', reasoning_effort: null,
  created_at: DEMO_DATE, updated_at: DEMO_DATE, last_message: null, message_count: 2, is_pinned: id === 'demo-helio-chat',
}));
export function demoMessage(conversationId: string, role: string, content: string): DbMessage {
  return { id: crypto.randomUUID(), conversation_id: conversationId, role, content, created_at: DEMO_DATE, turn_id: null, token_count: null, tool_traces_json: null, hidden_context: null, provider_input_items_json: null, provider_turn_state_json: null, context_refs_json: null, completion_reason: role === 'assistant' ? 'completed' : null, generation_attempts_json: null };
}
export const demoMessages = [
  demoMessage('demo-chat', 'user', 'Comment vérifier la reprise audio avant la bêta de Luma ?'),
  demoMessage('demo-chat', 'assistant', 'Lancez un épisode téléchargé, coupez le réseau puis fermez Luma. À la réouverture, la lecture doit reprendre au même endroit. Maël vérifiera ce parcours avant mercredi.'),
];
const projectChats: Array<[string, string, string]> = [
  ['demo-atlas-chat', 'Que reste-t-il à décider pour le portail 2.5 ?', 'Deux points restent ouverts. La connexion par code temporaire entre-t-elle dans les tests au clavier ? Le menu doit-il conserver « Mon espace » ? La synthèse attend ces deux réponses.'],
  ['demo-helio-chat', 'Peut-on importer le catalogue fournisseur ?', 'Il manque le prix du sac BAG-02 en ligne 3. La tasse MUG-01 apparaît aux lignes 2 et 4. Demandez le tarif du sac et comparez les deux lignes avant de relancer le contrôle.'],
  ['demo-meridian-chat', 'La tasse de la commande MC-1043 est arrivée cassée. Quelle réponse proposer ?', '« Nous sommes désolés que votre tasse soit arrivée cassée. Conservez l’emballage et joignez une photo de la casse à votre demande de remplacement depuis Mes commandes. »'],
];
for (const [id, question, answer] of projectChats) demoMessages.push(demoMessage(id, 'user', question), demoMessage(id, 'assistant', answer));
for (const conversation of demoConversations) {
  const messages = demoMessages.filter(message => message.conversation_id === conversation.id);
  conversation.message_count = messages.length;
  conversation.last_message = messages.at(-1)?.content ?? null;
}

export const demoSkill = {
  id: 'demo-review', name: 'release-review', description: 'Vérifier les prérequis avant une publication.', license: 'AGPL-3.0-or-later', compatibility: null, allowedTools: null, metadata: {},
  rootPath: '/demo/skills/release-review', skillFilePath: '/demo/skills/release-review/SKILL.md', location: { kind: 'local', uri: '/demo/skills/release-review' },
  source: { kind: 'user', namespace: 'demo', rootId: 'demo-skills', priority: 1, projectId: null, projectName: null, rootPath: '/demo/skills', skillRootPath: '/demo/skills/release-review' },
  resources: [], scripts: [], diagnostics: [], specCompliant: true, shadowedBySkillId: null, contentHash: 'demo-review-1', validationErrors: [], isValid: true,
};
