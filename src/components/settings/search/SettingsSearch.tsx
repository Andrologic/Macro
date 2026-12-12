import React, {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
} from 'react';
import { SearchBar } from '../../ui/SearchBar';
import { SettingsEmptyState } from '../../shared/SettingsEmptyState';

type SettingsSearchContextValue = {
  query: string;
  setQuery: (query: string) => void;
  matches: (...values: Array<string | false | null | undefined>) => boolean;
};

const SettingsSearchContext = createContext<SettingsSearchContextValue | null>(null);

const normalizeSearchText = (value: string): string =>
  value
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase()
    .trim();

export const matchesSettingsSearch = (
  query: string,
  ...values: Array<string | false | null | undefined>
): boolean => {
  const tokens = normalizeSearchText(query).split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = normalizeSearchText(values.filter(Boolean).join(' '));
  return tokens.every((token) => haystack.includes(token));
};

export const SettingsSearchProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [query, setQuery] = useState('');

  const matches = useCallback(
    (...values: Array<string | false | null | undefined>): boolean =>
      matchesSettingsSearch(query, ...values),
    [query]
  );

  const value = useMemo(
    () => ({ query, setQuery, matches }),
    [matches, query]
  );

  return <SettingsSearchContext.Provider value={value}>{children}</SettingsSearchContext.Provider>;
};

export const useSettingsSearch = (): SettingsSearchContextValue => {
  const context = useContext(SettingsSearchContext);
  if (!context) {
    throw new Error('useSettingsSearch must be used inside SettingsSearchProvider');
  }
  return context;
};

type SettingsSearchBarProps = {
  placeholder: string;
  className?: string;
};

export const SettingsSearchBar: React.FC<SettingsSearchBarProps> = ({
  placeholder,
  className,
}) => {
  const { query, setQuery } = useSettingsSearch();

  return (
    <SearchBar
      value={query}
      onChange={setQuery}
      placeholder={placeholder}
      inputAriaLabel={placeholder}
      className={className}
    />
  );
};

type SettingsCollectionHeaderProps = {
  title?: string;
  description?: string;
  searchPlaceholder?: string;
  action?: React.ReactNode;
  wrapActions?: boolean;
  className?: string;
};

export const SettingsCollectionHeader: React.FC<SettingsCollectionHeaderProps> = ({
  title,
  description,
  searchPlaceholder,
  action,
  wrapActions = false,
  className,
}) => (
  <div
    className={[
      wrapActions
        ? 'flex min-w-0 flex-wrap items-center justify-between gap-3'
        : 'flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between',
      className,
    ].filter(Boolean).join(' ')}
  >
    {title && <div className="min-w-0">
      <h4 className="text-sm font-semibold text-foreground">{title}</h4>
      {description && (
        <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      )}
    </div>}
    {(searchPlaceholder || action) && (
      <div className={wrapActions || !title
        ? 'flex min-w-0 flex-1 basis-80 flex-wrap items-center gap-2'
        : 'flex w-full shrink-0 items-center gap-2 sm:w-auto'}>
        {searchPlaceholder && (
          <SettingsSearchBar
            placeholder={searchPlaceholder}
            className={wrapActions || !title
              ? 'h-9 min-w-0 flex-1 basis-40 bg-background'
              : 'h-9 min-w-0 flex-1 bg-background sm:w-72 sm:flex-none'}
          />
        )}
        {action}
      </div>
    )}
  </div>
);

export interface SettingsSearchEmptyProps {
  message: React.ReactNode;
}

export const SettingsSearchEmpty: React.FC<SettingsSearchEmptyProps> = ({ message }) => (
  <SettingsEmptyState
    description={message}
    className="py-10"
  />
);
