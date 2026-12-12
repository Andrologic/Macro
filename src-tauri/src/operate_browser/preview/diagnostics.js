// Installed only on explicit request. Do not copy console arguments, exception
// messages, stack traces, filenames, resource URLs or request data.
((id, start) => {
  const key = '__macroPreviewDiagnostics';
  if (!start) return window[key]?.read?.(id) ?? null;
  window[key]?.end?.();
  const began = performance.now();
  const counts = { warn: 0, error: 0, exception: 0, rejection: 0, resource: 0 };
  const events = [];
  const number = value => Math.min(2147483647, Math.max(0, Math.round(value || 0)));
  const push = (kind, line = 0, column = 0) => {
    counts[kind] = number(counts[kind] + 1);
    if (events.length === 16) events.shift();
    events.push({ kind, at: number(performance.now() - began), line: number(line), column: number(column) });
  };
  const originalWarn = console.warn;
  const originalError = console.error;
  const warn = function (...args) {
    push('warn');
    return Reflect.apply(originalWarn, this, args);
  };
  const error = function (...args) {
    push('error');
    return Reflect.apply(originalError, this, args);
  };
  const onError = event => {
    if (event instanceof ErrorEvent) push('exception', event.lineno, event.colno);
    else push('resource');
  };
  const onReject = () => push('rejection');
  let timer;
  const stop = () => {
    clearTimeout(timer);
    window.removeEventListener('error', onError, true);
    window.removeEventListener('unhandledrejection', onReject);
    window.removeEventListener('pagehide', stop);
    document.removeEventListener('visibilitychange', stop);
    if (console.warn === warn) console.warn = originalWarn;
    if (console.error === error) console.error = originalError;
    if (window[key] === monitor) delete window[key];
  };
  const monitor = {
    end: stop,
    stop: value => { if (value === id) stop(); },
    read: value => {
      if (value !== id) return null;
      clearTimeout(timer);
      // Restore automatically if the owner disappears or stops polling.
      timer = setTimeout(stop, 8000);
      const timing = performance.getEntriesByType('navigation')[0];
      return {
        responseMs: number(timing?.responseStart), readyMs: number(timing?.domContentLoadedEventEnd),
        counts, events,
      };
    },
  };
  try {
    Object.defineProperty(window, key, { configurable: true, value: monitor });
    window.addEventListener('error', onError, true);
    window.addEventListener('unhandledrejection', onReject);
    window.addEventListener('pagehide', stop);
    document.addEventListener('visibilitychange', stop);
    console.warn = warn;
    console.error = error;
    if (console.warn === warn && console.error === error) return monitor.read(id);
  } catch { /* A frozen console remains untouched. */ }
  stop();
  return null;
})
