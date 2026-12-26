// Called from Rust with structured parameters. Do not collect form values,
// attributes containing URLs, hidden text, HTML, page storage or subframes.
(request => {
  const privateContent = 'input[type="password"],[autocomplete~="username" i],[autocomplete~="webauthn" i],[autocomplete*="password" i],[autocomplete*="one-time-code" i],[autocomplete*="cc-" i],iframe,object,embed';
  if (location.href !== request.location || document.visibilityState === 'hidden' ||
      document.querySelector(privateContent) || document.querySelector(':focus')?.isContentEditable) return null;
  if (request.check) return true;
  const width = window.innerWidth;
  const height = window.innerHeight;
  const excluded = 'form,input,textarea,select,option,output,[contenteditable],[role="textbox"],[role="combobox"],[role="searchbox"],[hidden],[aria-hidden=true]';
  const selector = 'a,button,summary,h1,h2,h3,h4,h5,h6,li,td,th,p,pre,code,span,div,img,[role]';
  const elements = [];
  const clean = text => Array.from(text.replace(/[\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim()).slice(0, 180).join('');
  const candidates = document.querySelectorAll(selector);
  for (let i = 0; i < Math.min(candidates.length, 3000) && elements.length < 100; i++) {
    const node = candidates[i];
    if (!(node instanceof HTMLElement) || node.isContentEditable || node.closest(excluded) || node.shadowRoot) continue;
    const tag = node.localName;
    if ((tag === 'div' || tag === 'span') && node.childElementCount && !node.hasAttribute('role')) continue;
    const box = node.getBoundingClientRect();
    const x = Math.max(0, Math.round(box.left)), y = Math.max(0, Math.round(box.top));
    const w = Math.min(width, Math.round(box.right)) - x, h = Math.min(height, Math.round(box.bottom)) - y;
    if (w < 2 || h < 2 || node.querySelector(excluded)) continue;
    const style = getComputedStyle(node);
    if (style.visibility !== 'visible' || style.opacity === '0' || !node.contains(document.elementFromPoint(x + w/2, y + h/2))) continue;
    const text = clean(node.innerText || '');
    if (!text && tag !== 'img' && tag !== 'button') continue;
    elements.push({ tag, text, x, y, w, h });
  }
  return { width, height, elements };
})
