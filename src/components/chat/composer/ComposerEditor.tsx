import { useComposerClipboard } from './useComposerClipboard';
import { COMPOSER_REFERENCE_PATTERN, resolveReference } from "../../../services/chat/composerReferenceText";
import { CLEAR_HISTORY_COMMAND, HISTORIC_TAG, PASTE_TAG } from 'lexical';
import React, { useEffect, useImperativeHandle, forwardRef, useRef, useCallback, useMemo } from 'react';
import { PlainTextPlugin } from '@lexical/react/LexicalPlainTextPlugin';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { OnChangePlugin } from '@lexical/react/LexicalOnChangePlugin';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import {
  $getRoot,
  $getNodeByKey,
  $createParagraphNode,
  $createTextNode,
  $createLineBreakNode,
  $getSelection,
  $setSelection,
  $isElementNode,
  $isRangeSelection,
  type ElementNode,
  type LexicalNode,
  type PointType,
  COMMAND_PRIORITY_HIGH,
  KEY_ENTER_COMMAND,
  KEY_TAB_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_ARROW_DOWN_COMMAND,
  FORMAT_TEXT_COMMAND,
  type EditorState,
  type LexicalEditor,
  type NodeMutation,
} from 'lexical';
import { useChatStore } from '../../../stores/useChatStore';
import type { ContextRefKind, ContextReference } from '../../../types';
import { cn } from '../../../utils/cn';
import { isPrimaryComposerSubmitKey } from './composerSubmitKey';
import { MentionNode, $createMentionNode, type MentionSurface } from './MentionNode';
import { MentionPlugin } from './MentionPlugin';
import { GoalCommandNode } from './GoalCommandNode';
import { GoalCommandPlugin } from './GoalCommandPlugin';
import { LexicalComposer } from './SafeLexicalComposer';
import { SlashContextMenuPlugin } from './SlashContextMenuPlugin';
import {
  clearWindowSelection,
  domSelectionBelongsToElement,
} from './composerDomSelection';
import { ComposerHistoryPlugin } from './ComposerHistoryPlugin';
import { COMPOSER_PROGRAMMATIC_TEXT_TAG, type ComposerTextChangeOrigin } from './composerTextChange';
import {
  prepareContextualTextInsertion,
  type TextInsertionSpacing,
} from './composerTextInsertion';

// ------ Types ------

export interface ComposerEditorHandle {
  clear: () => void;
  setText: (text: string, contextRefs?: readonly ContextReference[]) => void;
  insertTextAtSelection: (text: string, spacing?: TextInsertionSpacing) => string;
  getTextContent: () => string;
  focus: () => void;
}

interface ComposerEditorProps {
  historyKey?: string;
  editable: boolean;
  readOnly?: boolean;
  placeholder: string;
  accessibleName?: string;
  onTextChange: (text: string, origin?: ComposerTextChangeOrigin) => void;
  onSend: () => void;
  onPromptHistory?: (direction: 'up' | 'down') => void;
  className?: string;
  surface?: MentionSurface;
  syncContextRefs?: boolean;
}

// ------ Theme ------

const composerTheme = {
  root: 'composer-editor-root',
  paragraph: 'composer-editor-paragraph',
};

// Keep these Lexical tag values local: importing update tag constants from
// `lexical` creates a Bun test initialization cycle with @lexical/react.
const LEXICAL_UPDATE_TAGS = {
  historyMerge: 'history-merge',
  skipDomSelection: 'skip-dom-selection',
  skipSelectionFocus: 'skip-selection-focus',
} as const;

const initializeComposerState = () => {
  const root = $getRoot();
  if (root.getFirstChild() !== null) {
    return;
  }

  root.append($createParagraphNode());
};

export const registerComposerSubmitCommand = (
  editor: LexicalEditor,
  onSend: () => void,
  compositionActiveRef: React.RefObject<boolean>,
) => editor.registerCommand(
  KEY_ENTER_COMMAND,
  (event: KeyboardEvent | null) => {
    if (!event || !isPrimaryComposerSubmitKey(event, compositionActiveRef.current)) return false;
    event.preventDefault();
    onSend();
    return true;
  },
  COMMAND_PRIORITY_HIGH,
);

const EDITOR_CONTEXT_MENTION_PATTERN = COMPOSER_REFERENCE_PATTERN;

const appendTextWithContextReferences = (
  parent: ElementNode,
  text: string,
  surface: MentionSurface,
  syncContextRefs: boolean,
  contextRefs: readonly ContextReference[] = [],
) => {
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const pattern = new RegExp(EDITOR_CONTEXT_MENTION_PATTERN);

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.append($createTextNode(text.slice(lastIndex, match.index)));
    }

    const kind = match[1]?.toLowerCase() as ContextRefKind | undefined;
    const title = match[2]?.trim() ?? '';
    if (kind && title) {
      const matchingRef = resolveReference(match, contextRefs);
      parent.append(matchingRef
        ? $createMentionNode(kind, matchingRef.id, matchingRef.title, {
          surface, syncContextRefs, reference: matchingRef,
        })
        : match[3] !== undefined
          ? $createTextNode(title)
          : $createMentionNode(kind, title, title, { surface, syncContextRefs }));
    } else {
      parent.append($createTextNode(match[0]));
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    parent.append($createTextNode(text.slice(lastIndex)));
  }
};

const setEditorPlainText = (
  text: string,
  surface: MentionSurface,
  syncContextRefs: boolean,
  options: {
    selectEnd?: boolean;
    contextRefs?: readonly ContextReference[];
  } = {},
) => {
  const root = $getRoot();
  root.clear();
  const paragraph = $createParagraphNode();
  const lines = text.split('\n');

  lines.forEach((line, index) => {
    if (index > 0) {
      paragraph.append($createLineBreakNode());
    }
    appendTextWithContextReferences(
      paragraph,
      line,
      surface,
      syncContextRefs,
      options.contextRefs,
    );
  });

  root.append(paragraph);
  if (options.selectEnd ?? true) {
    paragraph.selectEnd();
  }
};

const getAbsoluteTextOffsetForPoint = (point: PointType): number | null => {
  const root = $getRoot();
  let offset = 0;

  const visit = (node: LexicalNode): boolean => {
    if (node.getKey() === point.key) {
      if (point.type === 'text') {
        offset += Math.min(point.offset, node.getTextContentSize());
        return true;
      }

      if ($isElementNode(node)) {
        const children = node.getChildren();
        const childLimit = Math.max(0, Math.min(point.offset, children.length));
        for (let index = 0; index < childLimit; index += 1) {
          offset += children[index]?.getTextContentSize() ?? 0;
        }
        return true;
      }

      return false;
    }

    if ($isElementNode(node)) {
      for (const child of node.getChildren()) {
        const offsetBeforeChild = offset;
        if (visit(child)) {
          return true;
        }
        offset = offsetBeforeChild + child.getTextContentSize();
      }
      return false;
    }

    return false;
  };

  return visit(root) ? offset : null;
};

export const getCollapsedComposerSelectionTextPosition = (): {
  offset: number;
  total: number;
} | null => {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return null;
  }

  const offset = getAbsoluteTextOffsetForPoint(selection.anchor);
  if (offset === null) {
    return null;
  }

  return {
    offset,
    total: $getRoot().getTextContentSize(),
  };
};

export const shouldUsePromptHistoryForPosition = (
  position: { offset: number; total: number } | null,
  direction: 'up' | 'down'
): boolean => {
  if (!position) return false;
  return direction === 'up' ? position.offset === 0 : position.offset === position.total;
};

// ------ Inner component that accesses the editor ------

const InnerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(
  ({
    editable,
    historyKey,
    readOnly = false,
    placeholder,
    accessibleName,
    onTextChange,
    onSend,
    onPromptHistory,
    className,
    surface = 'composer',
    syncContextRefs = true,
  }, ref) => {
    const [editor] = useLexicalComposerContext();
    const textRef = useRef('');
    useEffect(() => { editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined); }, [editor, historyKey]);
    const suppressMentionRefRemovalRef = useRef(false);
    const compositionActiveRef = useRef(false);

    const deferMentionRefRemovalResume = () => {
      void Promise.resolve().then(() => {
        suppressMentionRefRemovalRef.current = false;
      });
    };
    const onPromptHistoryRef = useRef(onPromptHistory);
    const hasPromptHistory = Boolean(onPromptHistory);

    useEffect(() => {
      onPromptHistoryRef.current = onPromptHistory;
    }, [onPromptHistory]);

    // Keep cleanup text immutable without treating the scroll surface as disabled.
    useEffect(() => {
      editor.setEditable(editable && !readOnly);
    }, [editor, editable, readOnly]);

    // Imperative handle for ChatZone
    useImperativeHandle(ref, () => ({
      clear: () => {
        const shouldClearDomSelection = domSelectionBelongsToElement(editor.getRootElement());
        editor.update(
          () => {
            setEditorPlainText('', surface, syncContextRefs, { selectEnd: false });
            $setSelection(null);
          },
          {
            tag: [LEXICAL_UPDATE_TAGS.skipDomSelection, LEXICAL_UPDATE_TAGS.historyMerge, COMPOSER_PROGRAMMATIC_TEXT_TAG],
            onUpdate: () => editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined),
          }
        );
        if (shouldClearDomSelection) {
          clearWindowSelection();
        }
        textRef.current = '';
      },
      setText: (text: string, contextRefs?: readonly ContextReference[]) => {
        suppressMentionRefRemovalRef.current = true;
        try {
          // Loading a draft must not move keyboard focus away from the archive controls.
          const selectionTag = editor.getRootElement() === document.activeElement
            ? LEXICAL_UPDATE_TAGS.skipSelectionFocus
            : LEXICAL_UPDATE_TAGS.skipDomSelection;
          editor.update(
            () => {
              setEditorPlainText(text, surface, syncContextRefs, {
                contextRefs:
                  contextRefs ?? useChatStore.getState().composerContextRefs,
              });
            },
            { tag: [selectionTag, LEXICAL_UPDATE_TAGS.historyMerge, COMPOSER_PROGRAMMATIC_TEXT_TAG] }
          );
        } finally {
          deferMentionRefRemovalResume();
        }
        textRef.current = text;
      },
      insertTextAtSelection: (text: string, spacing = 'preserve') => {
        if (!text) return textRef.current;
        let nextText = textRef.current;
        editor.update(() => {
          let selection = $getSelection();
          if (!$isRangeSelection(selection)) {
            $getRoot().selectEnd();
            selection = $getSelection();
          }
          if ($isRangeSelection(selection)) {
            const rootText = $getRoot().getTextContent();
            const anchorOffset = getAbsoluteTextOffsetForPoint(selection.anchor);
            const focusOffset = getAbsoluteTextOffsetForPoint(selection.focus);
            const start = Math.min(anchorOffset ?? rootText.length, focusOffset ?? rootText.length);
            const end = Math.max(anchorOffset ?? rootText.length, focusOffset ?? rootText.length);
            const insertion = spacing === 'contextual'
              ? prepareContextualTextInsertion({
                  text,
                  before: rootText.slice(0, start),
                  after: rootText.slice(end),
                })
              : text;
            nextText = `${rootText.slice(0, start)}${insertion}${rootText.slice(end)}`;
            selection.insertText(insertion);
          }
        });
        textRef.current = nextText;
        editor.focus();
        return nextText;
      },
      getTextContent: () => textRef.current,
      focus: () => editor.focus(),
    }), [editor, surface, syncContextRefs]);

    // On-change: extract plain text (MentionNodes serialize to [kind: title])
    const handleChange = useCallback(
      (editorState: EditorState, _editor: LexicalEditor, tags: Set<string>) => {
        editorState.read(() => {
          const root = $getRoot();
          const text = root.getTextContent();
          textRef.current = text;
          onTextChange(text, tags.has(COMPOSER_PROGRAMMATIC_TEXT_TAG) ? 'programmatic' : 'user');
        });
      },
      [onTextChange]
    );

    // Enter key → send
    useEffect(() => {
      return registerComposerSubmitCommand(editor, onSend, compositionActiveRef);
    }, [editor, onSend]);

    // Tab inserts an actual tab in the prompt. Slash menu completion overrides this.
    useEffect(() => {
      return editor.registerCommand(
        KEY_TAB_COMMAND,
        (event: KeyboardEvent) => {
          event.preventDefault();
          const selection = $getSelection();
          if (!$isRangeSelection(selection)) return false;
          selection.insertText('\t');
          return true;
        },
        COMMAND_PRIORITY_HIGH
      );
    }, [editor]);

    // Block formatting shortcuts (Ctrl+B/I/U)
    useEffect(() => {
      return editor.registerCommand(
        FORMAT_TEXT_COMMAND,
        () => true, // swallow it
        COMMAND_PRIORITY_HIGH
      );
    }, [editor]);

    useComposerClipboard(editor);

    // Mutation listener: sync store when MentionNodes are destroyed
    // We keep a map of nodeKey → {refId, kind} so we can look up data after destruction
    const mentionMapRef = useRef<Map<string, { refId: string; kind: string }>>(new Map());
    useEffect(() => {
      if (!syncContextRefs) {
        return undefined;
      }
      return editor.registerMutationListener(
        MentionNode,
        (mutations: Map<string, NodeMutation>, { updateTags }) => {
          for (const [nodeKey, mutation] of mutations) {
            if (mutation === 'created') {
              // Read the node data and cache it
              editor.getEditorState().read(() => {
                const node = $getNodeByKey(nodeKey);
                if (node && node instanceof MentionNode) {
                  const reference = node.getReference();
                  if ((updateTags.has(HISTORIC_TAG) || updateTags.has(PASTE_TAG)) && reference) {
                    useChatStore.getState().addComposerContextRef(reference);
                  }
                  mentionMapRef.current.set(nodeKey, {
                    refId: node.getRefId(),
                    kind: node.getKind(),
                  });
                }
              });
            } else if (mutation === 'destroyed') {
              const data = mentionMapRef.current.get(nodeKey);
              mentionMapRef.current.delete(nodeKey);
              if (data) {
                const stillPresent = editor.getEditorState().read(() => {
                  const visit = (node: LexicalNode): boolean =>
                    node instanceof MentionNode
                      ? node.getRefId() === data.refId && node.getKind() === data.kind
                      : $isElementNode(node) && node.getChildren().some(visit);
                  return visit($getRoot());
                });
                if (!stillPresent && !suppressMentionRefRemovalRef.current) {
                  useChatStore.getState().removeComposerContextRef(
                    data.refId,
                    data.kind as ContextRefKind
                  );
                }
              }
            }
          }
        }
      );
    }, [editor, syncContextRefs]);

    // Prompt history via ArrowUp (when cursor at start)
    useEffect(() => {
      if (!hasPromptHistory) return;
      return editor.registerCommand(
        KEY_ARROW_UP_COMMAND,
        (event: KeyboardEvent) => {
          const position = getCollapsedComposerSelectionTextPosition();
          if (shouldUsePromptHistoryForPosition(position, 'up')) {
            event.preventDefault();
            onPromptHistoryRef.current?.('up');
            return true;
          }
          return false;
        },
        COMMAND_PRIORITY_HIGH
      );
    }, [editor, hasPromptHistory]);

    // Prompt history via ArrowDown (when cursor at end)
    useEffect(() => {
      if (!hasPromptHistory) return;
      return editor.registerCommand(
        KEY_ARROW_DOWN_COMMAND,
        (event: KeyboardEvent) => {
          const position = getCollapsedComposerSelectionTextPosition();
          if (shouldUsePromptHistoryForPosition(position, 'down')) {
            event.preventDefault();
            onPromptHistoryRef.current?.('down');
            return true;
          }
          return false;
        },
        COMMAND_PRIORITY_HIGH
      );
    }, [editor, hasPromptHistory]);

    return (
      <>
        <PlainTextPlugin
          contentEditable={
            <ContentEditable
              data-shortcut-chat-input="true"
              aria-label={accessibleName ?? placeholder}
              onCompositionStart={() => {
                compositionActiveRef.current = true;
              }}
              onCompositionEnd={() => {
                compositionActiveRef.current = false;
              }}
              className={cn(
                'composer-input-text col-start-1 row-start-1 min-h-8 min-w-0 max-h-[120px] overflow-y-auto',
                'bg-transparent border-0 outline-none text-foreground [&_.composer-editor-paragraph]:m-0',
                !editable && 'opacity-50 cursor-not-allowed',
                readOnly && '!max-h-none !overflow-visible',
                className
              )}
            />
          }
          placeholder={
            <div className="composer-input-text pointer-events-none col-start-1 row-start-1 min-w-0 self-start break-words text-muted-foreground select-none">
              {placeholder}
            </div>
          }
          ErrorBoundary={ComposerLexicalErrorBoundary}
        />
        <OnChangePlugin
          onChange={handleChange}
          ignoreSelectionChange
          ignoreHistoryMergeTagChange={false}
        />
        <ComposerHistoryPlugin />
        {surface === 'composer' && <GoalCommandPlugin />}
        {syncContextRefs && <MentionPlugin />}
        {syncContextRefs && surface === 'composer' && (
          <SlashContextMenuPlugin compositionActiveRef={compositionActiveRef} />
        )}
      </>
    );
  }
);
InnerEditor.displayName = 'InnerEditor';

// ------ Main exported component ------

class ComposerLexicalErrorBoundary extends React.Component<
  { children: React.ReactElement; onError: (error: Error) => void },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error: Error) {
    this.props.onError(error);
  }

  render() {
    if (this.state.hasError) {
      return null;
    }

    return this.props.children;
  }
}

export const ComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(
  (props, ref) => {
    const initialConfig = useMemo(() => ({
      namespace: 'MacroComposer',
      theme: composerTheme,
      nodes: [MentionNode, GoalCommandNode],
      editorState: initializeComposerState,
      onError: (error: Error) => {
        console.error('[ComposerEditor]', error);
      },
    }), []);

    return (
      <LexicalComposer initialConfig={initialConfig}>
        <div
          className={cn(
            'relative grid min-w-0 flex-1',
            props.readOnly && 'max-h-[120px] overflow-y-auto',
          )}
        >
          <InnerEditor ref={ref} {...props} />
        </div>
      </LexicalComposer>
    );
  }
);
ComposerEditor.displayName = 'ComposerEditor';
