import type { ComponentProps } from 'react';
import { cn } from '../../../utils/cn';

export function ComposerTextarea({ className, ...props }: ComponentProps<'textarea'>) {
  return <textarea {...props} data-shortcut-chat-input="true" className={cn(
    'composer-input-text block min-h-8 w-full max-h-[120px] resize-none overflow-y-auto',
    'bg-transparent border-0 outline-none text-foreground',
    className,
  )} />;
}
