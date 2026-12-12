import { AGSDL_CONTRACT } from '../services/agsdl/contract';

// One local authoring exercise. Only the demo provider uses this interpretation.
export function planFromChat(prompt: string, source: string) {
  const draft = JSON.parse(source);
  if (draft.contract !== AGSDL_CONTRACT || draft.flow || Object.keys(draft.agents).length ||
      !/tâches?|taches?/i.test(prompt) || !/urgent|urgence|priorit/i.test(prompt) || !prompt.includes('!')) return;
  const approval = /valid|approuv/i.test(prompt) && !/sans (validation|approbation)/i.test(prompt);
  const agent = (instructions: string) => ({ harness: 'codex', permissions: 'read-only', instructions });
  const manifest = {
    projectFormat: 'agsdl-project-2', ...draft,
    agents: {
      tri: agent('Lis la liste fournie au lancement. Repère les tâches qui commencent par ! et conserve les autres.'),
      planning: agent('Prépare le plan du jour en plaçant les urgences en tête. Conserve les intitulés et l’ordre dans chaque groupe.'),
    },
    flow: { entry: 'prioritize', steps: {
      prioritize: { type: 'agent', agent: 'tri', title: 'Repérer les urgences', next: 'organize' },
      organize: { type: 'agent', agent: 'planning', title: 'Préparer le plan du jour', ...(approval && { next: 'review' }) },
      ...(approval && { review: { type: 'approval', title: 'Valider le plan', next: { approuver: [], refuser: [] } } }),
    } },
  };
  return {
    file_operations: [{ op: 'write', file: 'agsdl.json', text: JSON.stringify(manifest, null, 2) }],
    macro_settings: { start_message_required: true, entry_message_hint: 'Une tâche par ligne. Ajoutez ! au début des urgences.' },
    reply: 'Au lancement, collez vos tâches, une par ligne. Le premier agent repère les urgences marquées « ! ». Le second prépare le plan du jour.' +
      (approval ? ' Vous pourrez ensuite le valider ou le refuser dans Operate.' : ''),
  };
}

export function dailyPlan(input: string) {
  const tasks = input.split('\n').map(line => line.trim()).filter(Boolean);
  const urgent = tasks.filter(task => task.startsWith('!')).map(task => task.replace(/^!+\s*/, '')).filter(Boolean);
  const rest = tasks.filter(task => !task.startsWith('!'));
  const list = (items: string[]) => items.map(item => '• ' + item).join('\n');
  const prioritize = urgent.length ? 'À traiter en priorité\n' + list(urgent) : 'Aucune urgence signalée.';
  const plan = [prioritize, rest.length && 'Ensuite\n' + list(rest)].filter(Boolean).join('\n\n');
  return { prioritize: prioritize.replace(/^• /gm, '- '), organize: plan.replace(/^• /gm, '- '), plan };
}
