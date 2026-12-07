import i18n from '../../i18n';
import { afterEach, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { WorkflowEdgePreview } from './WorkflowPreviews';

let root: Root | undefined;
let host: HTMLDivElement;
afterEach(async () => { await act(async () => { await i18n.changeLanguage('en'); root?.unmount(); }); host?.remove(); });
async function render(node: React.ReactNode) {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(node));
  return host;
}

it('describes a connection by the choice that takes it, without naming its target', async () => {
  const view = await render(<WorkflowEdgePreview sourceTitle="Review" sourcePerformer="Reviewer"
    connection={{ id: 'e', source: 'review', target: 'publish', label: 'accept', dependency: false, transfers: ['completion'] }} />);
  expect(view.textContent).toContain('Reviewer');
  expect(view.textContent).toContain('accept');
  expect(view.textContent).not.toContain('publish');
});

it('explains fan-out and inherited recovery without exposing source syntax in the preview', async () => {
  const view = await render(<WorkflowEdgePreview sourceTitle="Review" connection={{ id:'fanout',source:'a',target:'b',label:'onError',dependency:false,
    route030:{path:'/flow/onError',sourcePath:'/flow/steps/a',targetKind:'step',role:'error',inherited:true,eachJson:'["error","details"]',via:['/flow/onError']}, transfers:['resources.error'] }} />);
  expect(view.textContent).toContain('For each item');
  expect(view.textContent).toContain('inherited');
  expect(view.textContent).not.toContain('resources.error');
  expect(view.textContent).not.toContain('/flow/onError');
});

it('distinguishes an enclosing recovery from a declared composition output in English and French', async () => {
  await render(null);
  for (const language of ['en', 'fr']) {
    await act(async () => { await i18n.changeLanguage(language); });
    for (const inheritedError of [true, false]) {
      await act(async () => root!.render(<WorkflowEdgePreview sourceTitle="Review" connection={{
        id: 'via', source: 'inside', target: 'outside', label: inheritedError ? 'onError' : 'done', dependency: false,
        route030: { path: inheritedError ? '/flow/onError' : '/flow/steps/review/next/done', sourcePath: '/compositions/review/steps/check',
          targetKind: 'step', role: inheritedError ? 'error' : 'normal', inherited: inheritedError,
          via: inheritedError ? ['/flow/onError'] : ['/compositions/review/steps/check/next', '/flow/steps/review/next/done'] },
      }} />));
      const explanation = [...host.querySelectorAll('dd')][1].textContent;
      expect(explanation).toContain(inheritedError
        ? language === 'fr' ? 'remonte vers un recours' : 'propagates to a recovery route'
        : language === 'fr' ? 'sortie déclarée' : 'declared subprocess output');
      if (inheritedError) expect(explanation).not.toContain(language === 'fr' ? 'sortie' : 'output');
      expect(explanation).not.toContain('/flow/');
    }
  }
});
