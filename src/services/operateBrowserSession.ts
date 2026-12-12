import { isTauri } from '@tauri-apps/api/core';
import { createStore } from 'zustand/vanilla';
import { parseBrowserAddress } from './operateBrowserAddress';
import { stopPreviewAccess } from './operatePreviewAccess';
import type { BrowserFormat } from './operateBrowserViewport';
import {
  closeOperateBrowser, findInOperateBrowser, focusOperateBrowser, listenToOperateBrowserPage, navigateOperateBrowser,
  syncOperateBrowser, type BrowserProfile, type OperateBrowserBounds, type OperateBrowserEvent, type OperateNavigation,
} from './tauriIpc';

type PageState = {
  profile: BrowserProfile | null;
  detached: string | null;
  location: string;
  target: string;
  title: string;
  phase: 'empty' | 'loading' | 'ready' | 'failed' | 'suspended';
  issue: 'blocked' | 'download' | 'failed' | 'timeout' | 'window' | null;
  popup: string | null;
  canGoBack: boolean;
  canGoForward: boolean;
  zoom: number;
  format: BrowserFormat;
  rotated: boolean;
  revision: number;
};
type Navigation = { url: string; reload: boolean };
type Layout = { bounds: OperateBrowserBounds; zoom: number };
const noHistory = { canGoBack: false, canGoForward: false };

/** Owned by a task tab. React mounts attach geometry, never ownership of the
 * page. Keep addresses, history and the page alive only for this app session. */
export class OperateBrowserSession {
  readonly label = 'operate-browser-' + crypto.randomUUID();
  readonly state = createStore<PageState>(() => ({
    ...noHistory, profile: null, detached: null, location: '', target: '', title: '', phase: 'empty',
    issue: null, popup: null, zoom: 1, format: 'fit', rotated: false, revision: 0,
  }));
  private entries: string[] = [];
  private index = -1;
  private desired: Layout | null = null;
  private applied: Layout | { bounds: null; zoom: number; detached: string } | null = null;
  private request?: Navigation;
  private running = false;
  private dirty = false;
  private closed = false;
  private created = false;
  private release = false;
  private unlisten?: () => void;
  private timeout?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private polling = false;
  private preview?: AbortController;

  // A new document (even at the same address) or a covered view ends all
  // ongoing inspection. Showing it again never resumes these operations.
  get previewSignal() {
    this.preview ??= new AbortController();
    return this.preview.signal;
  }

  private endPreview() {
    stopPreviewAccess(this.label);
    this.preview?.abort();
    this.preview = undefined;
  }

  constructor(initial?: string, readonly native = isTauri(), profile?: BrowserProfile) {
    if (profile) this.selectProfile(profile);
    if (initial) this.load(initial);
  }

  selectProfile(profile: BrowserProfile | null) {
    if (!this.native || this.closed || this.created || this.state.getState().phase !== 'empty') return false;
    this.state.setState({ profile });
    return true;
  }

  private loading() {
    clearTimeout(this.timeout);
    this.timeout = setTimeout(() => {
      if (this.state.getState().phase === 'loading') {
        this.state.setState({ phase: 'failed', issue: 'timeout' });
      }
    }, 30000);
  }

  load(address: string, reload = false) {
    const url = parseBrowserAddress(address);
    if (!url || this.closed) return;
    this.endPreview();
    this.generation++;
    const { revision } = this.state.getState();
    this.state.setState({ phase: 'loading', target: url, issue: null, popup: null, revision: revision + 1 });
    if (!this.native) {
      // A sandboxed frame cannot reveal cross-origin history to its parent.
      if (!reload) {
        this.entries.splice(++this.index, Infinity, url);
      }
      this.showEntry();
      return;
    }
    this.request = { url, reload: reload && this.created };
    this.schedule();
  }

  private showEntry() {
    this.state.setState({
      location: this.entries[this.index], target: '', phase: 'ready',
      canGoBack: this.index > 0, canGoForward: this.index < this.entries.length - 1,
    });
  }

  refresh() {
    const { location, target, phase } = this.state.getState();
    this.load(target || location, !target && phase !== 'suspended');
  }

  async navigate(action: OperateNavigation) {
    if (this.closed) return;
    if (action !== 'status') this.endPreview();
    if (!this.native) {
      const next = this.index + (action === 'back' ? -1 : action === 'forward' ? 1 : 0);
      if (this.entries[next]) {
        this.index = next;
        this.showEntry();
      }
      return;
    }
    if (action === 'stop') {
      this.request = undefined;
      clearTimeout(this.timeout);
      this.state.setState({ phase: this.state.getState().location ? 'ready' : 'empty', target: '' });
    }
    const visible = this.desired || this.state.getState().detached;
    if (!this.created || this.release || (action === 'status' && (!visible || this.polling || this.running))) return;
    if (action === 'status') this.polling = true;
    else this.generation++;
    const generation = this.generation;
    try {
      const { url, canGoBack, canGoForward } = await navigateOperateBrowser(this.label, action);
      if (generation !== this.generation || this.closed) return;
      const state = this.state.getState();
      const location = (!state.target && url && parseBrowserAddress(url)) || state.location;
      if (state.location !== location) this.endPreview();
      if (state.location !== location || state.canGoBack !== canGoBack || state.canGoForward !== canGoForward) {
        this.state.setState({ location, canGoBack, canGoForward });
      }
    } catch {
      if (action !== 'status' && generation === this.generation) this.state.setState({ issue: 'failed' });
    } finally {
      if (action === 'status') this.polling = false;
    }
  }

  find(query: string, backwards: boolean) {
    return findInOperateBrowser(this.label, query, backwards);
  }

  setDetached(enabled: boolean) {
    const { detached, phase } = this.state.getState();
    if (enabled === Boolean(detached) || !this.native || this.closed || this.release) return;
    if (enabled && (!this.created || phase !== 'ready')) return;
    this.endPreview();
    this.desired = null;
    this.state.setState({ detached: enabled ? crypto.randomUUID() : null, issue: null });
    this.schedule();
  }

  async focusWindow() {
    const { detached } = this.state.getState();
    if (!detached) return;
    try { await focusOperateBrowser(this.label); }
    catch {
      if (this.state.getState().detached === detached) this.state.setState({ issue: 'window' });
    }
  }

  private receive = (event: OperateBrowserEvent) => {
    if (this.closed || this.release) return;
    if (event.kind === 'attach') {
      if (event.id === this.state.getState().detached) this.setDetached(false);
      return;
    }
    if (this.request) return;
    if (event.kind === 'title') {
      this.state.setState({ title: event.title });
    } else if (event.kind === 'popup') {
      this.state.setState({ popup: parseBrowserAddress(event.url) });
    } else if (event.kind === 'download' || event.kind === 'blocked') {
      clearTimeout(this.timeout);
      this.state.setState(state => state.location
        ? { issue: event.kind, phase: 'ready', target: '' }
        : { issue: event.kind, phase: 'failed' });
    } else if ('url' in event) {
      const url = parseBrowserAddress(event.url);
      if (!url) return;
      if (event.kind === 'started' || this.state.getState().location !== url) this.endPreview();
      this.generation++;
      if (event.kind === 'started') {
        this.loading();
        this.state.setState({ target: url, title: '', phase: 'loading', issue: null, popup: null });
      } else {
        clearTimeout(this.timeout);
        this.state.setState(state => ({ location: url, target: '', phase: 'ready',
          issue: state.issue === 'timeout' ? null : state.issue }));
        void this.navigate('status');
      }
    }
  };

  present(layout: Layout | null) {
    if (this.closed) return;
    if (!layout) this.endPreview();
    this.desired = layout;
    this.schedule();
  }

  suspend() {
    this.endPreview();
    this.generation++;
    clearTimeout(this.timeout);
    this.release = true;
    this.request = undefined;
    this.desired = null;
    this.state.setState({ ...noHistory, detached: null, title: '', phase: 'suspended', popup: null, issue: null });
    this.schedule();
  }

  close() {
    this.closed = true;
    this.suspend();
  }

  // Coalesce resizes while a native operation is pending. A newer intent
  // always gets its turn, including after a failed or superseded navigation.
  private schedule() {
    if (!this.native) return;
    this.dirty = true;
    if (!this.running) void this.flush();
  }

  private async flush() {
    this.running = true;
    try {
      while (this.dirty) {
        this.dirty = false;
        if (this.release) {
          void Promise.resolve(this.unlisten?.()).catch(() => undefined);
          this.unlisten = undefined;
          if (this.created) await closeOperateBrowser(this.label);
          this.created = false;
          this.applied = null;
          this.release = false;
        }
        if (this.closed) break;
        const { detached } = this.state.getState();
        const layout = detached ? { bounds: null, zoom: 1, detached } : this.desired;
        const request = layout ? this.request : undefined;
        if (!request && (!this.created || JSON.stringify(layout) === JSON.stringify(this.applied))) continue;
        if (!this.unlisten) {
          this.unlisten = await listenToOperateBrowserPage(this.label, this.receive);
          if (this.dirty) continue;
        }
        if (request) {
          this.request = undefined;
          this.loading();
        }
        try {
          await syncOperateBrowser({
            label: this.label, detached, bounds: layout?.bounds ?? null,
            profile: this.state.getState().profile?.id ?? null,
            zoom: layout && layout.zoom !== this.applied?.zoom ? layout.zoom : null,
            url: request?.url ?? null, reload: request?.reload ?? false,
          });
          const shown = !this.applied && layout;
          this.created = true;
          this.applied = layout;
          if ((shown || request) && !this.dirty && this.state.getState().phase === 'ready') {
            queueMicrotask(() => { void this.navigate('status'); });
          }
        } catch {
          if (detached && !request && this.state.getState().detached === detached) {
            this.setDetached(false);
            this.state.setState({ issue: 'window' });
            continue;
          }
          if (!this.request && !this.release) {
            clearTimeout(this.timeout);
            this.state.setState({ phase: 'failed', issue: 'failed' });
          }
        }
      }
    } catch {
      if (!this.closed) this.state.setState({ phase: 'failed', issue: 'failed' });
    } finally {
      this.running = false;
      if (this.dirty) this.schedule();
    }
  }
}
