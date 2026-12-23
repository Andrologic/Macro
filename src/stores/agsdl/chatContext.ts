import i18n from "../../i18n";
import { readAgsdlSelectionPayload,readRuntimeCapture,stripAgsdlChatContext } from '../../services/agsdl/chatContextPayload';
import { resolveAgsdlSelectionPath } from "./selectionRevision";
export { resolveAgsdlSelectionPath, isAgsdlChatContextCurrent } from "./selectionRevision";
import { serializeAgsdlChatContext } from "../../services/agsdl/selectionContext";
import { AgsdlUserError } from "../../services/agsdl/userErrors";
import type { AgsdlDocumentReference,AgsdlSelectionReference,ContextReference } from "../../types";
import { agsdlSessionKey,useAgsdlStore,type BlueprintDocumentTarget } from "../useAgsdlStore";
import { selectedBlueprintForConversation, useArchitectLibraryStore } from "../useArchitectLibraryStore";
import { useChatStore } from "../useChatStore";
export { agsdlContextForModel } from '../../services/agsdl/chatContextPayload';
export { serializeAgsdlChatContext } from "../../services/agsdl/selectionContext";

export type AgsdlChatContext = AgsdlSelectionReference;

export function getAgsdlContext(refs: readonly ContextReference[]): AgsdlChatContext | undefined {
  return refs.find(ref => ref.kind === 'agsdl')?.data as AgsdlChatContext | undefined;
}

/** Attach a document reference to the plan's currently selected chat. Never sends or changes draft text. */
export async function prepareAgsdlChatContext(
  target: BlueprintDocumentTarget,
  selection: Pick<AgsdlDocumentReference, "path" | "title" | "relatedPaths" | "diagnostic">,
): Promise<void> {
  const session = useAgsdlStore.getState().sessions[agsdlSessionKey(target)];
  if (!session) throw new AgsdlUserError("agsdl.chatDocumentMissing", i18n.t("agsdl.chatDocumentMissing", { ns: "agsdl", defaultValue: "Load the blueprint first." }));
  const path = resolveAgsdlSelectionPath(session.source, selection.path);
  const relatedPaths = selection.relatedPaths?.map(path => resolveAgsdlSelectionPath(session.source, path));
  const chat = useChatStore.getState();
  const conversationId = chat.selectedConversationId;
  const ownsBlueprintDraft = (blueprintId: string) => conversationId &&
    useArchitectLibraryStore.getState().versionNumber === null &&
    selectedBlueprintForConversation(conversationId)?.id === blueprintId;
  const ownsTarget = target.number === undefined && ownsBlueprintDraft(target.blueprintId);
  if (!conversationId || !ownsTarget) {
    throw new AgsdlUserError("agsdl.chatConversationMissing", i18n.t("agsdl.chatConversationMissing", { ns: "agsdl", defaultValue: "Open this blueprint’s conversation before attaching its context." }));
  }
  const context: AgsdlChatContext = {
    ...target, ...selection, path, relatedPaths, document: "agsdl", id: crypto.randomUUID(),
    conversationId, version: session.version,
    persistedRevision: session.persistedRevision,
  };
  // The common reference collection owns selection, persistence and removal.
  if (useChatStore.getState().selectedConversationId !== conversationId) return;
  for (const ref of useChatStore.getState().composerContextRefs) {
    if (ref.kind === 'agsdl') useChatStore.getState().removeComposerContextRef(ref.id, ref.kind);
  }
  useChatStore.getState().addComposerContextRef({ id: context.id, kind: 'agsdl', title: context.title, data: context });
}

/** Read only the display metadata from our persisted selection envelope. */
export function readAgsdlChatSelection(hiddenContext?: string): { title: string; review: boolean } | undefined {
  const runtime = readRuntimeCapture(hiddenContext);
  if (runtime) return { title: runtime.reference.title, review: runtime.diagnostics.length > 0 };
  const selection = readAgsdlSelectionPayload(hiddenContext);
  return selection ? { title: selection.title, review: !!selection.diagnostic } : undefined;
}

/** Replace only selection context when editing; preserve unrelated message context. */
export function replaceAgsdlChatContext(hiddenContext: string | undefined, context: AgsdlChatContext | undefined, capture?: import("../../services/agsdl/runtimeSelection").RuntimeSelectionCapture): string | undefined {
  const previous = stripAgsdlChatContext(hiddenContext);
  return [previous, serializeAgsdlChatContext(context, capture)].filter(Boolean).join('\n\n') || undefined;
}

/** Compatibility reader for messages sent before selections became normal references. */
export function legacyAgsdlReference(hiddenContext: string | undefined, conversationId: string, messageId: string): ContextReference | undefined {
  const runtime = readRuntimeCapture(hiddenContext);
  if (runtime) return { id: runtime.reference.id, kind: 'agsdl', title: runtime.reference.title, data: runtime.reference };
  const value = readAgsdlSelectionPayload(hiddenContext, true);
  if (!value) return undefined;
  const context: AgsdlChatContext = {
    id: `legacy-agsdl:${messageId}`, conversationId, document: 'agsdl',
    ...(value.blueprint_id !== undefined ? { blueprintId: value.blueprint_id } : { planId: value.plan_id, branchName: value.target_branch }),
    version: value.revision, persistedRevision: value.persisted_revision ?? 0,
    path: value.path, title: value.title, diagnostic: value.diagnostic, relatedPaths: value.related_paths,
  };
  return { id: context.id, kind: 'agsdl', title: context.title, data: context };
}
