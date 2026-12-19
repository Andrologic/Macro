import { readResourceTable } from '../components/architect/resourceTable';
import type { LaunchValues } from '../services/agsdl/launchFields';

export function inspectCatalogue(csv: string, values: LaunchValues = {}): { error: string } | { scan: string; report: string } {
  const table = readResourceTable(csv, ',') ?? readResourceTable(csv, ';');
  const reference = table?.header.indexOf('sku') ?? -1;
  const price = table?.header.indexOf('prix') ?? -1;
  if (!table || !table.rows.length || reference < 0 || price < 0) {
    return { error: 'Le fichier catalogue.csv doit contenir au moins un produit et les colonnes sku et prix.' };
  }
  const limit = Number(values.limit ?? table.rows.length);
  if (!Number.isSafeInteger(limit) || limit < 1) return { error: 'Le nombre de lignes doit être un entier positif.' };
  const rows = table.rows.slice(0, limit);
  const seen = new Map<string, number>();
  const issues: string[] = [];
  rows.forEach((row, i) => {
    const line = i + 2;
    const sku = row[reference].trim();
    const previous = seen.get(sku);
    if (!sku) issues.push(`Ligne ${line} · Renseigner la référence manquante.`);
    else if (previous) issues.push(`Ligne ${line} · ${sku} figure déjà ligne ${previous}. Vérifier le doublon avant import.`);
    else seen.set(sku, line);
    if (!row[price].trim()) issues.push(`Ligne ${line} · ${sku || 'Produit sans référence'} a un prix manquant. Demander le tarif au fournisseur.`);
  });
  const partial = rows.length < table.rows.length || table.truncated;
  const scope = `${values.catalogue || 'Catalogue'} · ${rows.length} produit${rows.length === 1 ? '' : 's'}${partial ? ' (contrôle partiel)' : ''}`;
  const scan = [scope, ...issues.map(issue => '- ' + issue)].join('\n');
  const sample = values.includeSamples === true ? '\n\nExtrait du fichier\n\n' + rows.slice(0, 3).map(row => '    ' + row.join(' · ')).join('\n') : '';
  const conclusion = issues.length ? 'Suspendre l’import en attendant les corrections.'
    : partial ? 'Aucune anomalie sur cet extrait. Vérifier le reste du catalogue.' : 'Aucune anomalie détectée sur les références ou les prix.';
  return { scan: issues.length ? scan : scope + '\n\n' + conclusion, report: scan + '\n\n' + conclusion + sample };
}

export const transcriptSample = [
  '04:12 — [Ana ?] présentera le prototype audio jeudi.',
  '08:30 — Décision : conserver la reprise de lecture hors ligne.',
  '11:38 — [Maël ?] vérifiera la reprise après une coupure réseau avant mercredi.',
].join('\n');

export function unclearNames(transcript: string) {
  return [...transcript.matchAll(/\[([^\]\n]+?)\s*\?\]/g)].map(match => match[1].trim());
}

export function meetingReport(transcript: string, names?: string) {
  const confirmed = names?.trim().replace(/[.!]$/, '').split(/\s*(?:,|;|\bet\b)\s*/i);
  const uncertain = unclearNames(transcript);
  const replace = confirmed?.length === uncertain.length && confirmed.every(name => /^[\p{L}'’ -]+$/u.test(name));
  let index = 0;
  const lines = transcript.replace(/\[([^\]\n]+?)\s*\?\]/g, raw => replace ? confirmed![index++] : raw)
    .split('\n').map(line => line.trim().replace(/^\d{2}:\d{2}\s*—\s*/, '')).filter(Boolean);
  return ['**Compte rendu**', !replace && names && `Précision de l’équipe — ${names}`,
    lines.filter(line => /^décision/i.test(line)).join('\n'),
    lines.filter(line => !/^décision/i.test(line)).map(line => '- ' + line).join('\n')].filter(Boolean).join('\n\n');
}

export function deliveryBrief(notes: string, clarification?: string) {
  const [delivery, audience, ...changes] = notes.split('\n').map(line => line.trim()).filter(Boolean);
  const [title, ...details] = delivery.split(' — ');
  if (details.length) changes.unshift(details.join(' — '));
  return [`**${title}**`, `Public — ${audience || clarification || 'À préciser avant diffusion'}`,
    changes.map(change => '- ' + change).join('\n'),
    audience && clarification && 'Disponibilité — ' + clarification, '**Avant diffusion**',
    audience && clarification ? 'Ajouter le lien vers la note de version.' : 'Confirmer la date de disponibilité et ajouter le lien vers la note de version.'].filter(Boolean).join('\n\n');
}

export const orders = [
  { id: 'MC-1042', article: 'Sac en toile', status: 'En préparation. Une modification de l’adresse reste possible avant expédition.', received: false },
  { id: 'MC-1043', article: 'Tasse en grès', status: 'Livrée lundi au point relais choisi.', received: true },
];

function readOrders(source: string) {
  try {
    const data: unknown = JSON.parse(source);
    if (Array.isArray(data) && data.every(item => item && typeof item.id === 'string' &&
      typeof item.article === 'string' && typeof item.status === 'string' && typeof item.received === 'boolean')) {
      return data as typeof orders;
    }
  } catch {
    // An edited resource can contain invalid JSON.
  }
  return [];
}

export function serviceReply(agent: string, prompt: string, previous: string[], source?: string) {
  if (!source || !['orders', 'returns'].includes(agent)) return 'La démo ne prévoit pas de réponse libre pour cet agent.';
  const records = readOrders(source);
  if (!records.length) return 'Aucune commande lisible. Vérifiez le fichier commandes.json dans Architect.';
  const examples = records.slice(0, 2).map(item => item.id).join(' ou ');
  const reference = (text: string) => text.match(/\bMC-\d+\b/i)?.[0].toUpperCase();
  const id = reference(prompt) ?? previous.map(reference).find(Boolean);
  // Preserve the reason even when the customer gives the order number later.
  // Stop at the first other order in the newest-first conversation.
  const context = [prompt];
  for (const text of previous) {
    const other = reference(text);
    if (other && other !== id) break;
    context.push(text);
  }
  const damage = context.some(text => /cass|bris|abîm|endommag/i.test(text));
  if (!id) {
    if (agent === 'orders') return 'Quelle est la référence de votre commande ? Vous pouvez essayer ' + examples + '.';
    if (damage) return 'Conservez l’emballage de l’article endommagé. Quel est le numéro de la commande ?';
    const example = records.find(item => item.received)?.id ?? records[0].id;
    return 'Pour préparer le retour, indiquez le numéro de la commande, par exemple ' + example + '.';
  }
  const order = records.find(item => item.id === id);
  if (!order) return `Je ne trouve pas ${id} dans le registre. Essayez ${examples}.`;
  const heading = `**${order.id} · ${order.article}**`;
  if (agent === 'orders') return `${heading}\n\n${order.status}`;
  if (!order.received) return `${heading}\n\nLe colis est encore en préparation. Demandez une annulation avant expédition plutôt qu’un retour.`;
  return `${heading}\n\n${damage ? 'Conservez l’emballage et joignez une photo de la casse à la demande de remplacement.' : 'Dans Mes commandes, choisissez « Retourner cet article », puis indiquez le motif du retour.'} Aucun envoi n’a été effectué.`;
}

export type SupportRoute = 'commande' | 'retour';

/** Customer service circuit: route the customer message, then draft the reply the operator validates. */
export function supportCase(message: string, source?: string) {
  const damage = /cass|bris|abîm|endommag/i.test(message);
  const route: SupportRoute = damage || /retour|rembours|échang|annul/i.test(message) ? 'retour' : 'commande';
  const id = message.match(/\bMC-\d+\b/i)?.[0].toUpperCase();
  const triage = `${route === 'retour' ? 'Retour ou casse' : 'Suivi de commande'} — ${id ? 'commande ' + id : 'référence non indiquée'}. `
    + `Demande transmise au référent ${route === 'retour' ? 'Retours' : 'Commandes'}.`;
  const order = id ? readOrders(source ?? '').find(item => item.id === id) : undefined;
  const body = !id
    ? (damage ? 'Nous sommes désolés que votre article soit arrivé endommagé. Conservez l’emballage et indiquez-nous le numéro de votre commande.'
      : 'Pouvez-vous nous indiquer le numéro de votre commande ? Nous reviendrons vers vous dès réception.')
    : !order ? `Nous ne retrouvons pas la commande ${id}. Pouvez-vous vérifier le numéro indiqué sur votre confirmation ?`
    : route === 'commande' ? `Votre commande ${order.id} (${order.article.toLocaleLowerCase('fr')}) : ${order.status.charAt(0).toLocaleLowerCase('fr')}${order.status.slice(1)}`
    : !order.received ? `Votre commande ${order.id} est encore en préparation. Nous pouvons l’annuler avant son expédition : aucun retour ne sera nécessaire.`
    : damage ? `Nous sommes désolés que l’article de votre commande ${order.id} (${order.article.toLocaleLowerCase('fr')}) soit arrivé endommagé. Conservez l’emballage et joignez une photo de la casse à votre demande de remplacement dans Mes commandes.`
    : `Pour retourner votre ${order.article.toLocaleLowerCase('fr')}, choisissez « Retourner cet article » dans Mes commandes, puis indiquez le motif du retour.`;
  return { route, triage, reply: `Bonjour,\n\n${body}\n\nBien cordialement,\nLe service client` };
}
