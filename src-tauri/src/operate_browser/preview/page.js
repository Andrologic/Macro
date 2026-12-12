// Called from Rust with structured parameters. Do not collect form values,
// attributes containing URLs, hidden text, HTML, page storage or subframes.
(request => {
  const privateContent = 'input[type="password"],[autocomplete~="username" i],[autocomplete~="webauthn" i],[autocomplete*="password" i],[autocomplete*="one-time-code" i],[autocomplete*="cc-" i],iframe,object,embed';
  if (location.href !== request.location || document.visibilityState === 'hidden' ||
      document.querySelector(privateContent) || document.querySelector(':focus')?.isContentEditable) return null;
  if (request.start) {
    // Nothing crosses the page boundary on input. A trusted gesture, a history
    // traversal, hiding the page or a timeout invalidates pending clicks here.
    const marker = request.start;
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'pagehide', 'popstate', 'hashchange', 'visibilitychange'];
    const stop = key => {
      if (key !== marker) return;
      clearTimeout(timer);
      events.forEach(name => window.removeEventListener(name, reclaim, true));
      if (window.__macroPreview === local) delete window.__macroPreview;
    };
    const reclaim = event => { if (event.isTrusted) stop(marker); };
    const timer = setTimeout(() => stop(marker), request.ttl);
    const local = { marker, stop, controls: new WeakMap() };
    window.__macroPreview?.stop?.(window.__macroPreview.marker);
    Object.defineProperty(window, '__macroPreview', { configurable: true, value: local });
    events.forEach(name => window.addEventListener(name, reclaim, { capture: true, passive: true }));
    return true;
  }
  const session = request.marker && window.__macroPreview;
  if (request.marker && session?.marker !== request.marker) return null;
  if (request.check) return true;
  const width = window.innerWidth;
  const height = window.innerHeight;
  if (session && request.scroll) {
    session.controls = new WeakMap();
    window.scrollBy(0, Math.round(height * 0.75) * request.scroll);
    return true;
  }
  const excluded = 'form,input,textarea,select,option,output,[contenteditable],[role="textbox"],[role="combobox"],[role="searchbox"],[hidden],[aria-hidden=true]';
  const selector = 'a,button,summary,h1,h2,h3,h4,h5,h6,li,td,th,p,pre,code,span,div,img,[role]';
  const elements = [];
  const clean = text => Array.from(text.replace(/[\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim()).slice(0, 180).join('');
  const candidates = document.querySelectorAll(selector);
  const controls = new WeakMap();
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
    const element = { tag, text, x, y, w, h };
    const localLink = tag === 'a' && node.hasAttribute('href') && node.origin === location.origin &&
      !node.username && !node.password && !node.search && !node.hash && !node.target &&
      !node.hasAttribute('download') && !node.hasAttribute('ping') && !document.querySelector('base[target]');
    const standalone = (tag === 'button' || tag === 'summary') && !node.form && !node.closest('a');
    if (session && text && (localLink || standalone) &&
        !node.closest('[inert],[aria-disabled="true"],:disabled') && !node.querySelector('a,button')) {
      // The exact destination remains inside the page. A changed link, new
      // node, changed text or moved control invalidates an earlier approval.
      const destination = localLink ? node.href : null;
      const previous = session.controls.get(node);
      if (request.click && request.click.index === i && previous?.index === i && previous.destination === destination &&
          Object.keys(element).every(key => element[key] === request.click.element[key])) {
        session.controls = new WeakMap();
        node.click();
        return true;
      }
      controls.set(node, { index: i, destination });
      element.control = i;
    }
    elements.push(element);
  }
  if (request.click) return false;
  if (session) session.controls = controls;
  return { width, height, elements };
})
