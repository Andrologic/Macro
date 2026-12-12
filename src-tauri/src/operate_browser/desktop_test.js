// Runs in the synthetic main view. Only the test target includes this script.
(async () => {
  const invoke = (name, args) => window.__TAURI_INTERNALS__.invoke(name, args);
  const label = 'operate-browser-' + crypto.randomUUID();
  const url = 'http://127.0.0.1:' + location.port + '/preview';
  const bounds = { x: 350, y: 120, width: 400, height: 300 };
  const call = (name, args) => invoke('operate_browser_' + name, { label, ...args });
  const sync = (args = {}) => call('sync', { bounds, url: null, profile: null, detached: null, reload: false, zoom: 1, ...args });
  const capture = () => call('capture', { url });
  const assert = (ok, message) => { if (!ok) throw new Error(message); };
  const refused = async (action, message) => {
    try { await action(); } catch { return; }
    throw new Error(message);
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function checkPage(text) {
    for (let i = 0; i < 50; i++) {
      const current = await capture().catch(() => null);
      const page = current?.snapshot;
      if (page?.width === bounds.width && page.height === bounds.height &&
          page.elements.some(node => node.text === text) && current.png.startsWith('iVBOR')) return;
      await wait(100);
    }
    throw new Error('Expected the embedded preview with text ' + text);
  }

  try {
    await sync({ url });
    await checkPage('Change');
    const scale = await invoke('window_scale_factor');
    assert(scale > 0, 'Main command failed with a child present');

    const task = 'synthetic-task';
    const grant = await call('grant', { url, task, mode: 'interact' });
    const scope = { label, task, id: grant };
    const { elements } = await call('observe', { scope });
    const reference = elements.find(node => node.tag === 'button')?.reference;
    assert(reference, 'Missing button reference');
    await call('act', { scope, action: { kind: 'click', reference } });
    await call('revoke', { scope });
    await refused(() => call('observe', { scope }), 'Expired observation accepted');
    await checkPage('Updated');

    const id = crypto.randomUUID();
    await call('record', { url, id, action: 'start' });
    await call('record', { url, id, action: 'sample' });
    const bytes = await call('finish_recording', { url, id });
    assert(bytes instanceof ArrayBuffer, 'Expected binary IPC');
    const image = new Image();
    image.src = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
    try {
      await image.decode();
      // The DOM snapshot uses CSS pixels. WebKit captures native pixels.
      assert(image.naturalWidth === bounds.width * scale && image.naturalHeight === bounds.height * scale,
        `Expected a ${bounds.width} × ${bounds.height} page at ${scale}×, got ${image.naturalWidth} × ${image.naturalHeight}`);
    } finally { URL.revokeObjectURL(image.src); }
    await call('record', { url, id, action: 'discard' });

    await sync({ bounds: null, detached: crypto.randomUUID() });
    await call('focus');
    await refused(capture, 'Detached page could be captured');
    await sync();
    await checkPage('Updated');
    await sync({ bounds: null });
    await refused(capture, 'Hidden page could be captured');
    await call('close');
    await invoke('finish_browser_test', { failure: '' });
  } catch (error) {
    await invoke('finish_browser_test', { failure: String(error) });
  }
})();
