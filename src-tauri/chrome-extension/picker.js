// Runs in Chrome's isolated world in the top frame, only after an action click.
// The preview stays in the extension until the user explicitly shares it.
export function pickElement(origin, instruction) {
  const sensitive = 'input[type="password"],[autocomplete~="username" i],[autocomplete~="webauthn" i],[autocomplete*="password" i],[autocomplete*="one-time-code" i],[autocomplete*="cc-" i]';
  const excluded = 'form,input,textarea,select,option,output,[contenteditable],[role="textbox"],[role="combobox"],[role="searchbox"],[hidden],[aria-hidden="true" i],iframe,video,canvas,object,embed';
  if (location.origin !== origin || document.querySelector(sensitive)) return { error: 'privatePage' };
  return new Promise(resolve => {
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    const outline = document.createElement('div');
    const banner = document.createElement('div');
    outline.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;outline:2px solid #6366f1;background:#6366f11c;display:none';
    banner.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;top:10px;left:50%;transform:translateX(-50%);background:#18181b;color:white;font:13px system-ui;padding:8px 12px;border-radius:8px';
    banner.textContent = instruction;
    document.documentElement.append(outline, banner);
    const cancel = message => {
      if (message.kind === 'cancel-picker') finish(null);
    };
    const timer = setTimeout(() => finish(null), 30000);
    function finish(value) {
      controller.abort();
      clearTimeout(timer);
      chrome.runtime.onMessage.removeListener(cancel);
      outline.remove();
      banner.remove();
      resolve(value);
    }
    function target(event) {
      const node = event.target;
      if (!(node instanceof HTMLElement) || node === document.body || node === document.documentElement ||
          node.isContentEditable || node.closest(excluded) || node.querySelector(excluded) ||
          node.shadowRoot || !node.getClientRects().length || getComputedStyle(node).visibility !== 'visible') return null;
      return node;
    }
    chrome.runtime.onMessage.addListener(cancel);
    window.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); finish(null); }
    }, options);
    window.addEventListener('pointermove', event => {
      const rect = target(event)?.getBoundingClientRect();
      outline.style.display = rect ? 'block' : 'none';
      if (rect) Object.assign(outline.style, {
        left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px',
      });
    }, options);
    window.addEventListener('click', event => {
      if (!event.isTrusted) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const node = target(event);
      if (!node || document.querySelector(sensitive) || location.origin !== origin) {
        finish({ error: 'privatePage' });
        return;
      }
      const text = node.innerText.replace(/[\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim();
      finish({ tag: node.localName.slice(0, 32), text: Array.from(text).slice(0, 300).join('') });
    }, options);
  });
}
