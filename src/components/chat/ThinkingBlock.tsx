import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../ui/Icon';

export function ThinkingBlock({ content, children }: { content: string; children?: ReactNode }) {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);

  return (
    <div className="my-3 rounded-lg border border-primary/20 bg-primary/5 overflow-hidden">
      <button
        type="button" aria-expanded={isOpen}
        onClick={() => setIsOpen(!isOpen)}
        className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-primary/10 transition-colors"
      >
        <Icon
          name={isOpen ? 'chevron-down' : 'chevron-right'}
          size={14}
          className="text-primary/80 shrink-0"
        />
        <span className="text-xs font-medium text-primary/80">
          {t('chat.thinking', 'Thinking...')}
        </span>
        {!isOpen && (
          <span className="text-xs text-muted-foreground truncate flex-1">
            {content.slice(0, 80)}{content.length > 80 ? '...' : ''}
          </span>
        )}
      </button>

      {isOpen && (
        <div className="px-3 pb-3 pt-1 border-t border-primary/10">
          <div className="text-sm text-muted-foreground leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
            {children ?? content}
          </div>
        </div>
      )}
    </div>
  );
}
