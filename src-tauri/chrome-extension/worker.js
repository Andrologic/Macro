import { pickElement } from './picker.js';

let link;
let lastError = '';

function clear(nextError = '') {
  const old = link;
  link = undefined;
  lastError = nextError;
  if (old?.picking) void chrome.tabs.sendMessage(old.tab, { kind: 'cancel-picker' }).catch(() => {});
  old?.port.disconnect();
  void chrome.action.setBadgeText({ text: '' });
}

function site(tab) {
  try {
    const url = new URL(tab.url);
    const local = url.hostname === 'localhost' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname) || url.hostname === '[::1]';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return '';
    if (url.username || url.password || tab.incognito || url.hostname.replace(/\.+$/, '').endsWith('.localhost')) return '';
    return url.origin;
  } catch { return ''; }
}

function update() {
  void chrome.action.setBadgeText({ text: link?.selection || link?.error ? '1' : link?.connected ? 'ON' : '…' });
}

function connect(tab, origin, code) {
  const port = chrome.runtime.connectNative('com.macro.operate');
  const current = { tab: tab.id, origin, port, connected: false, picking: false };
  link = current;
  lastError = '';
  port.onDisconnect.addListener(() => {
    // Chrome sets lastError even when Macro intentionally closes a working
    // native port. A previously confirmed tab only needs a new pairing.
    void chrome.runtime.lastError;
    if (link === current) clear(current.connected ? 'ended' : 'failed');
  });
  port.onMessage.addListener(async message => {
    if (link !== current) return;
    if (message.kind === 'connected' && message.version === 1) {
      current.connected = true;
      update();
    } else if (message.kind === 'focus' && current.connected) {
      const target = await chrome.tabs.get(current.tab).catch(() => null);
      if (link !== current) return;
      if (!target || site(target) !== current.origin) { clear('ended'); return; }
      await chrome.tabs.update(current.tab, { active: true });
      await chrome.windows.update(target.windowId, { focused: true });
    } else clear('failed');
  });
  port.postMessage({ kind: 'connect', version: 1, code, origin });
  update();
}

async function pick(current) {
  current.picking = true;
  current.selection = undefined;
  current.error = '';
  try {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: current.tab }, func: pickElement,
      args: [current.origin, chrome.i18n.getMessage('instruction')],
    });
    if (link !== current) return;
    if (frame?.result?.error) current.error = 'privatePage';
    else current.selection = frame?.result;
  } catch { current.error = 'privatePage'; }
  finally {
    current.picking = false;
    if (link === current) update();
  }
}

async function handle(message) {
  if (message.kind === 'disconnect') clear();
  const [tab] = await chrome.tabs.query({ currentWindow: true, active: true });
  const origin = site(tab);
  if (link && tab?.id === link.tab && link.origin !== origin) clear('ended');
  if (message.kind === 'connect' && !link && origin && /^[0-9a-f]{12}$/.test(message.code)) {
    connect(tab, origin, message.code);
  }
  if (!link) return { origin, error: lastError };
  if (tab?.id !== link.tab) return { origin: link.origin, other: true };
  if (link.connected && !link.picking) {
    if (message.kind === 'pick') void pick(link);
    if (message.kind === 'share' && link.selection) {
      const { tag, text } = link.selection;
      link.port.postMessage({ kind: 'selection', tag, text });
      link.selection = undefined;
      update();
    }
    if (message.kind === 'discard') {
      link.selection = undefined;
      link.error = '';
      update();
    }
  }
  return { origin, connected: link.connected, pending: !link.connected, selection: link.selection, picking: link.picking, error: link.error };
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.url !== chrome.runtime.getURL('popup.html')) return false;
  void handle(message).then(reply, () => { clear('failed'); reply({ error: 'failed' }); });
  return true;
});
chrome.tabs.onUpdated.addListener((id, change) => {
  if (id === link?.tab && (change.status === 'loading' || change.url)) clear('ended');
});
chrome.tabs.onRemoved.addListener(id => { if (id === link?.tab) clear('ended'); });
chrome.tabs.onReplaced.addListener((_, id) => { if (id === link?.tab) clear('ended'); });
