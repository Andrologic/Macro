import { afterEach,expect,it } from 'bun:test';
import { act } from 'react';
import { createRoot,type Root } from 'react-dom/client';
import { projectSystemOverview } from '../../services/agsdl/systemOverview';
import { projectViewer } from '../../services/agsdl/viewer';
import { WorkflowGraph } from './WorkflowGraph';

import crisis from '../../demo/agsdl/demo-crisis.agsdl.json';
import crisisMeta from '../../demo/agsdl/demo-crisis.meta.json';
import incident from '../../demo/agsdl/demo-incident.agsdl.json';
import incidentMeta from '../../demo/agsdl/demo-incident.meta.json';
import release from '../../demo/agsdl/demo-release.agsdl.json';
import releaseMeta from '../../demo/agsdl/demo-release.meta.json';

const examples = {
  'demo-crisis': { document: crisis, ...crisisMeta },
  'demo-incident': { document: incident, ...incidentMeta },
  'demo-release': { document: release, ...releaseMeta },
};
let root: Root | undefined;
const render = async (id: keyof typeof examples, source?: string, selected = "", onSelect?: (path: string) => void) => {
  const { document: authored, display } = examples[id];
  const projected = projectViewer(source ?? JSON.stringify(authored), { display } as Parameters<typeof projectViewer>[1]);
  const graph = projectSystemOverview(projected.graphs[0], projected.declarations.filter(item => ['Agent', 'System'].includes(item.kind)));
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(<WorkflowGraph cards={graph.cards} edges={graph.edges} entry={graph.entry} compositions={projected.graphs} declarations={projected.declarations}
    selected={selected} highlightNextSteps openOnClick={!!onSelect} select={onSelect ?? (() => {})} title={card => card.title} />));
  return host;
};
let host: HTMLDivElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); });

it("opens the selected Architect block with one click when requested", async () => {
  const selections: string[] = [];
  const graph = await render('demo-release', undefined, '', path => selections.push(path));
  const entry = Array.from(graph.querySelectorAll<HTMLButtonElement>('.agsdl-graph-node'))
    .find(button => button.textContent?.includes('Vérifier les prérequis'));
  expect(entry?.textContent).toBe('Responsable de publicationVérifier les prérequis');
  expect(entry?.querySelector('.agsdl-node-chevron')).toBeTruthy();
  await act(async () => entry!.click());
  expect(selections).toEqual(['/flow/steps/checklist']);
});

it("marks the direct successor of the block open in Architect", async () => {
  const graph = await render('demo-release', undefined, '/flow/steps/checklist');
  const next = [...graph.querySelectorAll('.agsdl-graph-node.is-next')];
  expect(next).toHaveLength(1);
  expect(next[0].querySelector('.agsdl-node-title')?.textContent).toBe('Relais de relecture');
  expect(next[0].getAttribute('aria-pressed')).toBe('false');
});

it('leads with the agent and lights the blocks of a shared agent together on hover', async () => {
  const blocks = [...(await render('demo-incident')).querySelectorAll<HTMLButtonElement>('.agsdl-graph-node')];
  const text = (block: HTMLElement) => [block.querySelector('.agsdl-node-title')?.textContent, block.querySelector('.agsdl-node-subtitle')?.textContent];
  const analyst = blocks.filter(block => text(block)[0] === 'Analyste des traces');
  expect(analyst.map(block => text(block)[1]).sort()).toEqual(['Examiner les traces', 'Recentrer l’analyse']);

  await act(async () => analyst[1].dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
  expect(analyst.every(block => block.classList.contains('is-lit'))).toBe(true);
  expect(blocks.filter(block => !analyst.includes(block)).every(block => block.classList.contains('is-faded'))).toBe(true);
  await act(async () => analyst[1].dispatchEvent(new MouseEvent('mouseout', { bubbles: true })));
  expect(blocks.some(block => block.classList.contains('is-lit') || block.classList.contains('is-faded'))).toBe(false);
});

it('marks the entry step and how each join collects its members', async () => {
  const incident = await render('demo-incident');
  const entries = [...incident.querySelectorAll('.agsdl-node-entry')];
  expect(entries).toHaveLength(1);
  expect(entries[0].parentElement?.querySelector('.agsdl-node-title')?.textContent).toBe('Responsable d’astreinte');
  act(() => root?.unmount()); incident.remove();

  const crisis = await render('demo-crisis', JSON.stringify({ contract: 'agsdl-0.3.0', id: 'joins', agents: {a:{harness:'codex'}}, flow: {entry:'fork',steps:{ fork:{type:'agent',agent:'a',next:['a','b']}, a:{type:'agent',agent:'a',next:'join'}, b:{type:'agent',agent:'a',next:'join'}, join:{type:'join',quorum:{count:1},remaining:'stop',next:{reached:'fork2',missed:[]}}, fork2:{type:'agent',agent:'a',next:['c','d']}, c:{type:'agent',agent:'a',next:'all'}, d:{type:'agent',agent:'a',next:'all'}, all:{type:'join',next:[]} }}}));
  expect([...crisis.querySelectorAll('.agsdl-node-mode')].map(chip => chip.className)).toEqual(['agsdl-node-mode is-quorum', 'agsdl-node-mode is-all']);
});

it('unfolds a composition step in place and folds it back from the frame heading', async () => {
  const crisis = await render('demo-crisis');
  const titles = () => [...crisis.querySelectorAll('.agsdl-graph-node .agsdl-node-title')].map(node => node.textContent);
  const intervention = crisis.querySelector<HTMLButtonElement>('.is-subprocess')!;
  await act(async () => intervention.click());
  expect(titles()).toContain('Concepteur de l’intervention');
  expect(crisis.querySelectorAll('.agsdl-composition-frame')).toHaveLength(1);
  await act(async () => crisis.querySelector<HTMLButtonElement>('.agsdl-composition-heading')!.click());
  expect(titles()).not.toContain('Concepteur de l’intervention');
  expect(crisis.querySelector('.agsdl-composition-frame')).toBeNull();
});

it('keeps observed runtime status but removes technical hints from a 0.3 node', async () => {
  const source = '{"contract":"agsdl-0.3.0","id":"runtime","agents":{"a":{"harness":"codex"}},"flow":{"entry":"a","steps":{"a":{"type":"agent","agent":"a","title":"Review","maxVisits":9007199254740993}}}}';
  const projected = projectViewer(source);
  const graph = projected.graphs[0];
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(<WorkflowGraph cards={graph.cards} edges={[]} entry={graph.entry.target} selected="" select={() => {}} title={card => card.title}
    nativeActivations={{ '/flow/steps/a': { state: 'active', activations: [] } }} />));
  const node = host.querySelector<HTMLButtonElement>('.agsdl-graph-node')!;
  expect(node.querySelector('[role="img"]')?.getAttribute('aria-label')).toBeTruthy();
  expect(node.querySelector('.agsdl-node-capabilities')).toBeNull();
  expect(node.textContent).not.toContain('9007199254740993');
  expect(node.getAttribute('aria-label') ?? '').not.toContain('9007199254740993');
});

it('renders nested composition frames and edits the source of the focused occurrence', async () => {
  const projected = projectViewer(JSON.stringify({ contract:'agsdl-0.3.0', id:'nested', agents:{a:{harness:'example'}},
    flow:{entry:'first',steps:{first:{type:'compose',composition:'parent',next:{done:'second'}},second:{type:'compose',composition:'parent',next:{done:[]}}}},
    compositions:{parent:{entry:'child',outputs:['done'],steps:{child:{type:'compose',composition:'leaf',next:{done:{output:'done'}}}}},
      leaf:{entry:'work',outputs:['done'],steps:{work:{type:'agent',agent:'a',next:{output:'done'}}}}} }));
  const graph=projectSystemOverview(projected.graphs[0],[]);
  let edited='';
  host=document.createElement('div');document.body.append(host);root=createRoot(host);
  await act(async()=>root!.render(<WorkflowGraph cards={graph.cards} edges={graph.edges} entry={graph.entry} compositions={projected.graphs}
    declarations={projected.declarations} selected="" select={path=>{edited=path}} title={card=>card.title}/>));
  await act(async()=>host!.querySelector<HTMLButtonElement>('.is-subprocess')!.click());
  await act(async()=>host!.querySelector<HTMLButtonElement>('.is-subprocess')!.click());
  expect(host.querySelectorAll('.agsdl-composition-frame')).toHaveLength(2);
  const work=[...host.querySelectorAll<HTMLButtonElement>('.agsdl-graph-node')].find(button=>button.querySelector('.agsdl-node-subtitle')?.textContent==='work')!;
  await act(async()=>work.dispatchEvent(new MouseEvent('dblclick',{bubbles:true})));
  expect(edited).toBe('/compositions/leaf/steps/work');
  expect(host.querySelector('[role="img"]')).toBeNull();
});
