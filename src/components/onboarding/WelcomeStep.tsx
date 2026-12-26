import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { changeLanguage, resolveSupportedLanguage } from '../../i18n';
import { SUPPORTED_LANGUAGE_METADATA } from '../../i18n/languages';
import { useAppStore } from '../../stores/useAppStore';
import { cn } from '../../utils/cn';
import { ThemeCardGrid } from '../settings/views/ThemeCardGrid';
import { useThemeCatalog } from '../theme/useThemeCatalog';
import { ErrorText, errorMessage } from './ErrorText';

export const WelcomeStep: React.FC = () => {
  const { t, i18n } = useTranslation();
  const activeThemeId = useAppStore((state) => state.activeThemeId);
  const setTheme = useAppStore((state) => state.setTheme);
  const { themes, isLoading } = useThemeCatalog();
  const language = resolveSupportedLanguage(i18n.resolvedLanguage || i18n.language);
  const [error, setError] = useState('');
  const [atEnd, setAtEnd] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const revealed = useRef(false);

  // Bring the current theme into view once, when the catalog first appears.
  useEffect(() => {
    const box = scroller.current;
    const active = box?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!box || !active || revealed.current) return;
    revealed.current = true;
    box.scrollTop = Math.max(0, active.offsetTop - box.offsetTop - 8);
  }, [themes]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5">
      <div role="group" aria-label={t('onboarding.welcome.language')} className="flex shrink-0 flex-wrap gap-2">
        {SUPPORTED_LANGUAGE_METADATA.map((item) => (
          <button
            key={item.code}
            type="button"
            lang={item.code}
            aria-pressed={item.code === language}
            onClick={() => {
              setError('');
              void changeLanguage(item.code, { announce: false }).catch((failure) => setError(errorMessage(failure)));
            }}
            className={cn(
              'rounded-full border px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              item.code === language
                ? 'border-primary/40 bg-primary/15 text-primary'
                : 'border-border/60 bg-muted/40 text-muted-foreground hover:text-foreground',
            )}
          >
            {item.nativeName}
          </button>
        ))}
      </div>
      {error && <ErrorText>{error}</ErrorText>}
      <div role="group" aria-label={t('onboarding.welcome.theme')} className="relative min-h-0 flex-1">
        <div
          ref={scroller}
          onScroll={(event) => {
            const box = event.currentTarget;
            setAtEnd(box.scrollTop + box.clientHeight >= box.scrollHeight - 4);
          }}
          className="relative h-full overflow-y-auto overscroll-contain p-1 pb-10"
          style={atEnd ? undefined : { maskImage: 'linear-gradient(to bottom, black calc(100% - 3.5rem), transparent)' }}
        >
          <ThemeCardGrid
            themes={themes}
            isLoading={isLoading}
            activeThemeId={activeThemeId}
            onSelect={setTheme}
            className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-3"
          />
        </div>
      </div>
    </div>
  );
};
