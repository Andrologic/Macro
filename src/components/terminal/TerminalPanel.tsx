import 'xterm/css/xterm.css';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { notify } from '../ui/toastService';
import { Icon } from '../ui/Icon';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';
import { useTerminalStore } from '../../stores/useTerminalStore';
import { TerminalViewport } from './TerminalViewport';
import terminalRuntime from '../../services/terminalRuntime';

interface TerminalPanelProps {
  tabId: string;
  /** Panel header slot that receives the terminal's own actions. */
  toolbar: HTMLElement | null;
  onPreview?: (url: string) => void;
}

const toolbarButtonClass = 'border-transparent bg-transparent hover:bg-accent disabled:border-transparent disabled:bg-transparent focus-visible:ring-1 focus-visible:ring-primary';

/** One terminal session. The surrounding panel owns the tabs. */
export const TerminalPanel: React.FC<TerminalPanelProps> = ({ tabId, toolbar, onPreview }) => {
  const { t } = useTranslation();
  const activeTab = useTerminalStore((state) => state.tabs[tabId]);
  const reconnectTab = useTerminalStore((state) => state.reconnectTab);
  const writeInput = useTerminalStore((state) => state.writeInput);
  const resizeTab = useTerminalStore((state) => state.resizeTab);
  const clearTab = useTerminalStore((state) => state.clearTab);
  const panelRef = useRef<HTMLElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResult, setSearchResult] = useState({ matchIndex: -1, matchCount: 0 });

  const runTerminalSearch = (
    query: string,
    direction: 'next' | 'previous',
    currentIndex: number | null = searchResult.matchIndex
  ) => {
    if (!activeTab) {
      setSearchResult({ matchIndex: -1, matchCount: 0 });
      return;
    }

    const result = terminalRuntime.searchTab(activeTab.id, query, direction, currentIndex, {
      focusTerminal: false,
    });
    setSearchResult(result);
    window.setTimeout(() => searchInputRef.current?.focus(), 0);
  };

  const updateSearchQuery = (value: string) => {
    setSearchQuery(value);
    runTerminalSearch(value, 'next', null);
  };

  const focusSearch = () => {
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  };

  const openSearch = () => {
    if (searchOpen) {
      focusSearch();
    } else {
      setSearchOpen(true);
    }
  };

  const closeSearch = () => {
    if (activeTab) {
      terminalRuntime.clearSearch(activeTab.id);
    }
    setSearchOpen(false);
    setSearchQuery('');
    setSearchResult({ matchIndex: -1, matchCount: 0 });
  };

  useEffect(() => {
    if (!searchOpen) {
      return;
    }

    const timeoutId = window.setTimeout(focusSearch, 0);

    return () => window.clearTimeout(timeoutId);
  }, [activeTab?.id, searchOpen]);

  useEffect(() => {
    if (!searchOpen || !activeTab) {
      return;
    }

    runTerminalSearch(searchQuery, 'next', null);
    // Search should refresh when the active terminal changes without re-running on every result update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab?.id]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      const isFindShortcut = (event.metaKey || event.ctrlKey) && !event.altKey && key === 'f';
      const activeElement = document.activeElement;
      const panelHasFocus =
        activeElement instanceof Node &&
        Boolean(panelRef.current?.contains(activeElement));

      if (isFindShortcut && panelHasFocus) {
        event.preventDefault();
        event.stopPropagation();
        openSearch();
        return;
      }

      if (searchOpen && event.key === 'Escape' && panelHasFocus) {
        event.preventDefault();
        event.stopPropagation();
        closeSearch();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
    // The handler needs the current active tab/search state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab?.id, searchOpen]);

  const runAction = (action: () => Promise<unknown>) => {
    void action().catch((error) => {
      notify.error(error instanceof Error ? error.message : t('common.error', 'An error occurred'));
    });
  };

  if (!activeTab) return null;

  return (
    <section ref={panelRef} className="flex h-full min-h-0 flex-col bg-background" data-tour-id="terminal-panel">
      {toolbar && createPortal(<>
        <PanelHeaderIconButton icon="search" label={t('terminal.search', 'Search terminal')}
          className={toolbarButtonClass} onClick={openSearch} />
        <PanelHeaderIconButton icon="trash" label={t('terminal.clear', 'Clear terminal')}
          className={toolbarButtonClass} disabled={!activeTab.hasLiveSession}
          onClick={() => runAction(() => clearTab(activeTab.id))} />
      </>, toolbar)}

      {!activeTab.hasLiveSession && (
        <div className="flex items-center justify-between gap-3 border-b border-border/60 bg-background/95 px-3 py-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs font-medium text-foreground">
              <Icon name="alert-circle" size={12} />
              {t('terminal.disconnected', 'Disconnected session')}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {t(
                'terminal.disconnectedDescription',
                'This tab was restored from history. Start a new live shell to continue interacting.'
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={() => runAction(() => reconnectTab(activeTab.id))}
            className="inline-flex shrink-0 items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Icon name="refresh-cw" size={12} />
            {t('terminal.reconnect', 'Reconnect')}
          </button>
        </div>
      )}

      <div className="relative min-h-0 flex-1 overflow-hidden bg-background">
        {searchOpen && (
          <div className="absolute right-3 top-3 z-10 flex h-9 max-w-[min(520px,calc(100%-1.5rem))] items-center gap-1 rounded-md border border-border/80 bg-background/95 px-2 shadow-lg">
            <Icon name="search" size={13} className="shrink-0 text-muted-foreground" />
            <input
              ref={searchInputRef}
              value={searchQuery}
              onChange={(event) => updateSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  runTerminalSearch(searchQuery, event.shiftKey ? 'previous' : 'next');
                }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  closeSearch();
                }
              }}
              placeholder={t('terminal.searchPlaceholder', 'Search terminal')}
              className="h-7 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
            />
            <span className="min-w-[3.5rem] text-right text-[11px] tabular-nums text-muted-foreground">
              {searchQuery.trim()
                ? searchResult.matchCount > 0
                  ? `${searchResult.matchIndex + 1}/${searchResult.matchCount}`
                  : '0/0'
                : ''}
            </span>
            <button
              type="button"
              onClick={() => runTerminalSearch(searchQuery, 'previous')}
              disabled={!searchQuery.trim() || searchResult.matchCount === 0}
              className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
              title={t('terminal.searchPrevious', 'Previous match')}
              aria-label={t('terminal.searchPrevious', 'Previous match')}
            >
              <Icon name="arrow-up" size={13} />
            </button>
            <button
              type="button"
              onClick={() => runTerminalSearch(searchQuery, 'next')}
              disabled={!searchQuery.trim() || searchResult.matchCount === 0}
              className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
              title={t('terminal.searchNext', 'Next match')}
              aria-label={t('terminal.searchNext', 'Next match')}
            >
              <Icon name="arrow-down" size={13} />
            </button>
            <button
              type="button"
              onClick={closeSearch}
              className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              title={t('common.close', 'Close')}
              aria-label={t('common.close', 'Close')}
            >
              <Icon name="x" size={13} />
            </button>
          </div>
        )}
        <TerminalViewport
          tab={activeTab}
          onPreview={onPreview}
          onInput={(input) => runAction(() => writeInput(activeTab.id, input))}
          onResize={(cols, rows) => {
            if (activeTab.hasLiveSession) void resizeTab(activeTab.id, cols, rows).catch(() => undefined);
          }}
          onClear={() => {
            if (activeTab.hasLiveSession) runAction(() => clearTab(activeTab.id));
          }}
        />
      </div>
    </section>
  );
};

export default TerminalPanel;
