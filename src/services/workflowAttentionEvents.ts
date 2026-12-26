import { isOperateWorkspace } from './operateWorkspace';
import {
  detectNewConversationAttentionEvents,
  type ConversationAttentionContext,
  type ConversationAttentionEvent,
  type ConversationAttentionState,
} from './conversationAttention';

export {
  getActiveChatAttentionKeys,
  hasChatAttentionStateChanged,
  type ConversationAttentionState as WorkflowChatAttentionState,
} from './conversationAttention';

/** Old Operate conversations can still be read, but they no longer ask for anything. */
export const detectNewChatAttentionEvents = (
  previousState: ConversationAttentionState,
  nextState: ConversationAttentionState,
  context: ConversationAttentionContext,
): ConversationAttentionEvent[] =>
  detectNewConversationAttentionEvents(previousState, nextState, context)
    .filter((event) => !isOperateWorkspace(event.mode));
