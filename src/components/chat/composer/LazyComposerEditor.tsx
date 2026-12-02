import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ForwardRefExoticComponent,
  type RefAttributes,
} from 'react';
import { cn } from '../../../utils/cn';
import { isPrimaryComposerSubmitKey } from './composerSubmitKey';
import type { ComposerEditorHandle } from './ComposerEditor';
import type { MentionSurface } from './MentionNode';
import type { ContextReference } from '../../../types';
import { useChatStore } from '../../../stores/useChatStore';
import { prepareContextualTextInsertion } from './composerTextInsertion';
import type { ComposerTextChangeOrigin } from './composerTextChange';

interface LazyComposerEditorProps {
  historyKey?: string;
  editable: boolean;
  readOnly?: boolean;
  placeholder: string;
  accessibleName?: string;
  onTextChange: (text: string, origin?: ComposerTextChangeOrigin) => void;
  onSend: () => void;
  onPromptHistory?: (direction: 'up' | 'down') => void;
  className?: string;
  initialText?: string;
  surface?: MentionSurface;
  syncContextRefs?: boolean;
}

type ComposerEditorComponent = ForwardRefExoticComponent<
  LazyComposerEditorProps & RefAttributes<ComposerEditorHandle>
>;

const syncComposerText = (
  editorRef: React.RefObject<ComposerEditorHandle | null>,
  text: string,
  contextRefs: readonly ContextReference[],
) => {
  if (!editorRef.current) {
    return false;
  }

  editorRef.current.setText(text, contextRefs);
  return true;
};

export const LazyComposerEditor = forwardRef<ComposerEditorHandle, LazyComposerEditorProps>(
  ({
    historyKey,
    editable,
    readOnly = false,
    placeholder,
    accessibleName,
    onTextChange,
    onSend,
    onPromptHistory,
    className,
    initialText = '',
    surface = 'composer',
    syncContextRefs = true,
  }, ref) => {
    const [LoadedEditor, setLoadedEditor] = useState<ComposerEditorComponent | null>(null);
    const [loadFailed, setLoadFailed] = useState(false);
    const [deferRichEditor, setDeferRichEditor] = useState(false);
    const editorReady = LoadedEditor !== null && !loadFailed && !deferRichEditor;
    const loadedEditorRef = useRef<ComposerEditorHandle>(null);
    const fallbackTextareaRef = useRef<HTMLTextAreaElement>(null);
    const fallbackTextRef = useRef(initialText);
    const fallbackContextRefsRef = useRef<readonly ContextReference[]>(useChatStore.getState().composerContextRefs);
    const shouldSyncOnLoadRef = useRef(initialText.length > 0);
    const lastInitialTextRef = useRef(initialText);
    const compositionActiveRef = useRef(false);
    const compositionFrameRef = useRef<number | null>(null);
    const restoreFocusOnLoadRef = useRef(false);
    const attachFallbackTextarea = useCallback((node: HTMLTextAreaElement | null) => {
      if (!node && document.activeElement === fallbackTextareaRef.current) {
        restoreFocusOnLoadRef.current = true;
      }
      fallbackTextareaRef.current = node;
    }, []);

    useEffect(() => {
      let isMounted = true;

      void import('./ComposerEditor').then((module) => {
        if (!isMounted) {
          return;
        }
        setLoadedEditor(() => module.ComposerEditor as ComposerEditorComponent);
      }).catch((error: unknown) => {
        if (!isMounted) {
          return;
        }
        setLoadFailed(true);
        console.error(
          '[LazyComposerEditor] Failed to load the rich composer; keeping the textarea fallback.',
          error,
        );
      });

      return () => {
        isMounted = false;
      };
    }, []);

    useEffect(() => {
      if (!editorReady) {
        return;
      }

      const syncOnNextFrame = () => {
        if (shouldSyncOnLoadRef.current) {
          shouldSyncOnLoadRef.current = false;
          syncComposerText(loadedEditorRef, fallbackTextRef.current, fallbackContextRefsRef.current);
        }
        if (restoreFocusOnLoadRef.current && document.activeElement === document.body) {
          loadedEditorRef.current?.focus();
        }
        restoreFocusOnLoadRef.current = false;
      };

      const frameId = window.requestAnimationFrame(syncOnNextFrame);
      return () => {
        window.cancelAnimationFrame(frameId);
      };
    }, [editorReady]);

    useEffect(() => () => {
      if (compositionFrameRef.current !== null) window.cancelAnimationFrame(compositionFrameRef.current);
    }, []);

    const finishFallbackComposition = () => {
      if (!compositionActiveRef.current) return;
      compositionActiveRef.current = false;
      // Some platforms deliver the committed text in an input event after compositionend.
      compositionFrameRef.current = window.requestAnimationFrame(() => {
        compositionFrameRef.current = null;
        if (!compositionActiveRef.current) setDeferRichEditor(false);
      });
    };

    useEffect(() => {
      if (initialText === lastInitialTextRef.current) {
        return;
      }

      lastInitialTextRef.current = initialText;
      fallbackTextRef.current = initialText;
      shouldSyncOnLoadRef.current = true;

      if (loadedEditorRef.current) {
        loadedEditorRef.current.setText(initialText, fallbackContextRefsRef.current);
        return;
      }

      if (fallbackTextareaRef.current) {
        fallbackTextareaRef.current.value = initialText;
      }

      onTextChange(initialText, 'programmatic');
    }, [initialText, onTextChange]);

    useImperativeHandle(ref, () => ({
      clear: () => {
        fallbackTextRef.current = '';
        fallbackContextRefsRef.current = [];
        shouldSyncOnLoadRef.current = false;

        if (loadedEditorRef.current) {
          loadedEditorRef.current.clear();
          return;
        }

        if (fallbackTextareaRef.current) {
          fallbackTextareaRef.current.value = '';
        }
        onTextChange('', 'programmatic');
      },
      setText: (text: string, contextRefs: readonly ContextReference[] = useChatStore.getState().composerContextRefs) => {
        fallbackTextRef.current = text;
        fallbackContextRefsRef.current = contextRefs;
        shouldSyncOnLoadRef.current = true;

        if (loadedEditorRef.current) {
          loadedEditorRef.current.setText(text, contextRefs);
          return;
        }

        if (fallbackTextareaRef.current) {
          fallbackTextareaRef.current.value = text;
        }
        onTextChange(text, 'programmatic');
      },
      insertTextAtSelection: (text: string, spacing = 'preserve') => {
        if (loadedEditorRef.current) {
          return loadedEditorRef.current.insertTextAtSelection(text, spacing);
        }
        const textarea = fallbackTextareaRef.current;
        if (!textarea) return fallbackTextRef.current;
        const start = textarea.selectionStart ?? textarea.value.length;
        const end = textarea.selectionEnd ?? start;
        const insertion = spacing === 'contextual'
          ? prepareContextualTextInsertion({
              text,
              before: textarea.value.slice(0, start),
              after: textarea.value.slice(end),
            })
          : text;
        textarea.setRangeText(insertion, start, end, 'end');
        shouldSyncOnLoadRef.current = true;
        fallbackTextRef.current = textarea.value;
        onTextChange(textarea.value);
        textarea.focus();
        return textarea.value;
      },
      getTextContent: () => {
        if (loadedEditorRef.current) {
          return loadedEditorRef.current.getTextContent();
        }

        return fallbackTextareaRef.current?.value ?? fallbackTextRef.current;
      },
      focus: () => {
        if (loadedEditorRef.current) {
          loadedEditorRef.current.focus();
          return;
        }

        fallbackTextareaRef.current?.focus();
      },
    }), [onTextChange]);

    if (editorReady && LoadedEditor) {
      return (
        <LoadedEditor
          ref={loadedEditorRef}
          historyKey={historyKey}
          editable={editable}
          readOnly={readOnly}
          placeholder={placeholder}
          accessibleName={accessibleName}
          onTextChange={onTextChange}
          onSend={onSend}
          onPromptHistory={onPromptHistory}
          className={className}
          surface={surface}
          syncContextRefs={syncContextRefs}
        />
      );
    }

    return (
      <div className="relative flex-1">
        <textarea
          ref={attachFallbackTextarea}
          data-shortcut-chat-input="true"
          defaultValue={fallbackTextRef.current}
          disabled={!editable}
          readOnly={readOnly}
          aria-readonly={readOnly || undefined}
          aria-label={accessibleName ?? placeholder}
          placeholder={placeholder}
          onChange={(event) => {
            fallbackTextRef.current = event.target.value;
            shouldSyncOnLoadRef.current = true;
            onTextChange(event.target.value);
          }}
          onCompositionStart={() => {
            if (compositionFrameRef.current !== null) {
              window.cancelAnimationFrame(compositionFrameRef.current);
              compositionFrameRef.current = null;
            }
            compositionActiveRef.current = true;
            setDeferRichEditor(true);
          }}
          onCompositionEnd={finishFallbackComposition}
          onBlur={finishFallbackComposition}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              isPrimaryComposerSubmitKey(event, compositionActiveRef.current)
            ) {
              event.preventDefault();
              onSend();
              return;
            }

            if (!onPromptHistory) {
              return;
            }

            const target = event.currentTarget;
            const selectionStart = target.selectionStart ?? 0;
            const selectionEnd = target.selectionEnd ?? 0;
            const textLength = target.value.length;

            if (event.key === 'ArrowUp' && selectionStart === 0 && selectionEnd === 0) {
              event.preventDefault();
              onPromptHistory('up');
            }

            if (event.key === 'ArrowDown' && selectionStart === textLength && selectionEnd === textLength) {
              event.preventDefault();
              onPromptHistory('down');
            }
          }}
          className={cn(
            'flex-1 min-w-[100px] w-full resize-none bg-transparent border-0 outline-none text-sm text-foreground',
            'min-h-[32px] max-h-[120px] overflow-y-auto px-1 py-[6.5px] leading-[1.35]',
            !editable && 'opacity-50 cursor-not-allowed',
            className
          )}
        />
      </div>
    );
  }
);

LazyComposerEditor.displayName = 'LazyComposerEditor';

export type { ComposerEditorHandle };
export default LazyComposerEditor;
