const get = selector => document.querySelector(selector);
const t = key => chrome.i18n.getMessage(key);
document.documentElement.lang = chrome.i18n.getUILanguage();
document.querySelectorAll('[data-text]').forEach(node => { node.textContent = t(node.dataset.text); });
let timer;
async function request(kind, code) {
  clearTimeout(timer);
  const state = await chrome.runtime.sendMessage({ kind, code });
  if (kind === 'pick' && state.picking) { window.close(); return; }
  get('#site').textContent = state.origin || '';
  const status = state.error || (state.other ? 'other' : state.pending ? 'pending' :
    state.picking ? 'instruction' : state.connected ? (kind === 'share' ? 'shared' : 'connected') :
    state.origin ? 'intro' : 'unavailable');
  get('#status').textContent = t(status);
  get('form').hidden = !state.origin || state.connected || state.pending || state.other;
  get('#pick').hidden = !state.connected || state.picking || Boolean(state.selection);
  get('#disconnect').hidden = !state.connected && !state.pending && !state.other;
  get('section').hidden = !state.selection;
  get('blockquote').textContent = state.selection ? '<' + state.selection.tag + '> ' + state.selection.text : '';
  if (state.pending || state.picking || state.connected) timer = setTimeout(() => request('status'), 1000);
}
get('form').onsubmit = event => {
  event.preventDefault();
  const code = get('#code').value.toLowerCase().replace(/[\s-]/g, '');
  if (!/^[0-9a-f]{12}$/.test(code)) { get('#status').textContent = t('invalid'); return; }
  get('#code').value = '';
  void request('connect', code);
};
for (const kind of ['pick', 'share', 'discard', 'disconnect']) get('#' + kind).onclick = () => request(kind);
void request('status');
