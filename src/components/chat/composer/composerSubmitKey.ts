import { isCompositionKeyEvent } from '../../../utils/isCompositionKeyEvent';

export interface ComposerSubmitKeyModifiers {
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
  which?: number;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
    which?: number;
  };
}

export const isComposerCompositionEvent = isCompositionKeyEvent;

export const isPrimaryComposerSubmitKey = (
  event: ComposerSubmitKeyModifiers | null,
  compositionActive = false,
): boolean => {
  if (isComposerCompositionEvent(event, compositionActive)) return false;
  if (!event) return false;
  return !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey;
};
