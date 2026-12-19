/**
 * Citations Store
 * Manages sources used in chat conversations (web pages, files, documents)
 */

import {
  acquireAttachmentImport, ConversationAttachmentError, MAX_CONVERSATION_ATTACHMENT_FILES,
  MAX_CONVERSATION_ATTACHMENT_TOTAL_BYTES, createAttachmentCitation,
  type PreparedConversationAttachment,
} from '../services/conversationFileAttachments';
import { create } from 'zustand';
import * as tauriIpc from '../services/tauriIpc';
export type {
  Citation,
  CitationScope,
  CitationType,
  SourcePassageKind,
} from '../types/citation';
import type {
  Citation,
  CitationScope,
  CitationType,
  SourcePassageKind,
} from '../types/citation';

interface DraftFile extends PreparedConversationAttachment {
  id: string;
  conversationId: string;
  submitting: boolean;
}

interface CitationsState {
  // Draft bytes are session-only. They never enter context queries or hydration.
  draftFiles: DraftFile[];
  stageFiles: (conversationId: string, files: PreparedConversationAttachment[]) => void;
  discardDraftFile: (id: string) => void;
  submitDraftFiles: (conversationId: string, ids: string[]) => (accepted: boolean) => Promise<void>;
  citations: Citation[];

  // Actions
  hydrateConversationCitations: (conversationId: string, options?: { throwOnError?: boolean }) => Promise<void>;
  ensureCitationContentLoaded: (id: string, options?: { throwOnError?: boolean }) => Promise<Citation | null>;
  ensureConversationCitationContentsLoaded: (
    conversationId: string,
    filter?: (citation: Citation) => boolean,
    options?: { throwOnError?: boolean },
  ) => Promise<Citation[]>;
  addCitation: (citation: Omit<Citation, 'id' | 'timestamp'>) => string;
  addCitationAndPersist: (
    citation: Omit<Citation, 'id' | 'timestamp'>,
  ) => Promise<string>;
  removeCitation: (id: string) => void;
  clearConversationCitations: (conversationId: string) => void;
  clearConversationCitationsBulk: (conversationIds: string[]) => void;
  pruneConversationCitations: (conversationId: string, keepMessageIds: string[]) => void;
  pruneConversationSourceCitations: (conversationId: string, keepMessageIds: string[]) => void;
  getConversationCitations: (conversationId: string) => Citation[];
  getConversationContextCitations: (conversationId: string) => Citation[];
  getConversationSourceCitations: (conversationId: string) => Citation[];
  getConversationInterestingSourceCitations: (conversationId: string) => Citation[];
  getConversationUsedSourceCitations: (conversationId: string) => Citation[];
  getCitationsByType: (conversationId: string, type: CitationType) => Citation[];
}

const isCitationType = (value: string): value is CitationType =>
  value === 'web' || value === 'file' || value === 'document' || value === 'source_passage';

const isCitationScope = (value: string): value is CitationScope =>
  value === 'context' || value === 'source';

const isSourcePassageKind = (value: string | null | undefined): value is SourcePassageKind =>
  value === 'interesting' || value === 'used';

const mapDbCitation = (citation: tauriIpc.DbConversationCitation): Citation | null => {
  if (!isCitationType(citation.type) || !isCitationScope(citation.scope)) return null;
  return {
    id: citation.id,
    type: citation.type,
    scope: citation.scope,
    source: citation.source,
    title: citation.title,
    snippet: citation.snippet ?? undefined,
    content: citation.content ?? undefined,
    messageId: citation.message_id,
    conversationId: citation.conversation_id,
    timestamp: citation.updated_at || citation.created_at,
    url: citation.url ?? undefined,
    favicon: citation.favicon ?? undefined,
    path: citation.path ?? undefined,
    language: citation.language ?? undefined,
    sizeBytes: citation.size_bytes ?? undefined,
    kind: isSourcePassageKind(citation.kind) ? citation.kind : undefined,
    reason: citation.reason ?? undefined,
  };
};

const toDbCitationInput = (citation: Citation): tauriIpc.DbUpsertConversationCitationInput => ({
  id: citation.id,
  conversation_id: citation.conversationId,
  message_id: citation.messageId,
  type: citation.type,
  scope: citation.scope,
  source: citation.source,
  title: citation.title,
  snippet: citation.snippet ?? null,
  content: citation.content ?? null,
  url: citation.url ?? null,
  favicon: citation.favicon ?? null,
  path: citation.path ?? null,
  language: citation.language ?? null,
  size_bytes: citation.sizeBytes ?? null,
  kind: citation.kind ?? null,
  reason: citation.reason ?? null,
  timestamp: citation.timestamp,
});

const persistCitation = async (citation: Citation): Promise<void> => {
  if (!tauriIpc.isTauriAvailable()) return;
  await tauriIpc.upsertConversationCitation(toDbCitationInput(citation));
};

const citationPersistencePromisesById = new Map<string, Promise<void>>();
const citationPersistenceTailsByConversationId = new Map<string, Promise<void>>();

const enqueueCitationPersistence = (
  conversationId: string,
  citationId: string | null,
  operation: () => Promise<void>,
): Promise<void> => {
  const previous = citationPersistenceTailsByConversationId.get(conversationId);
  const persistence = previous
    ? previous.catch(() => undefined).then(operation)
    : operation();
  citationPersistenceTailsByConversationId.set(conversationId, persistence);
  if (citationId) {
    citationPersistencePromisesById.set(citationId, persistence);
  }
  void persistence.then(
    () => {
      if (citationPersistenceTailsByConversationId.get(conversationId) === persistence) {
        citationPersistenceTailsByConversationId.delete(conversationId);
      }
      if (citationId && citationPersistencePromisesById.get(citationId) === persistence) {
        citationPersistencePromisesById.delete(citationId);
      }
    },
    () => {
      if (citationPersistenceTailsByConversationId.get(conversationId) === persistence) {
        citationPersistenceTailsByConversationId.delete(conversationId);
      }
      if (citationId && citationPersistencePromisesById.get(citationId) === persistence) {
        citationPersistencePromisesById.delete(citationId);
      }
    },
  );
  return persistence;
};

const persistCitationAsync = (citation: Citation): void => {
  const persistence = enqueueCitationPersistence(
    citation.conversationId,
    citation.id,
    () => persistCitation(citation),
  );
  void persistence.catch((error) => {
    console.warn('[citations] Failed to persist citation:', error);
  });
};

const deletePersistedCitationAsync = (id: string, conversationId?: string): void => {
  if (!tauriIpc.isTauriAvailable()) return;
  const persistence = conversationId
    ? enqueueCitationPersistence(
        conversationId,
        id,
        () => tauriIpc.deleteConversationCitation(id),
      )
    : tauriIpc.deleteConversationCitation(id);
  void persistence.catch((error) => {
    console.warn('[citations] Failed to delete persisted citation:', error);
  });
};

const deletePersistedConversationCitationsAsync = (conversationId: string): void => {
  if (!tauriIpc.isTauriAvailable()) return;
  const persistence = enqueueCitationPersistence(
    conversationId,
    null,
    () => tauriIpc.deleteConversationCitations(conversationId),
  );
  void persistence.catch((error) => {
    console.warn('[citations] Failed to delete persisted conversation citations:', error);
  });
};

const contentLoadPromisesByCitationId = new Map<string, Promise<Citation | null>>();
const citationHydrationRequestIdsByConversationId = new Map<string, number>();
let nextCitationHydrationRequestId = 0;

const invalidateCitationHydration = (conversationId: string): void => {
  citationHydrationRequestIdsByConversationId.set(
    conversationId,
    ++nextCitationHydrationRequestId,
  );
};

export const useCitationsStore = create<CitationsState>((set, get) => ({
  citations: [],
  draftFiles: [],
  stageFiles: (conversationId, files) => set(state => ({
    draftFiles: [...state.draftFiles, ...files.map(file => ({
      ...file, conversationId, id: crypto.randomUUID(), submitting: false,
    }))],
  })),
  discardDraftFile: id => set(state => ({
    draftFiles: state.draftFiles.filter(file => file.id !== id || file.submitting),
  })),
  submitDraftFiles: (conversationId, ids) => {
    const files = get().draftFiles.filter(file => file.conversationId === conversationId && ids.includes(file.id) && !file.submitting);
    if (files.length !== ids.length) throw new ConversationAttachmentError('import_busy');
    const release = acquireAttachmentImport();
    try {
      // The toolbox may have changed since the files were staged.
      const current = get().getConversationContextCitations(conversationId).filter(item => item.type === 'file');
      if (current.length + files.length > MAX_CONVERSATION_ATTACHMENT_FILES) throw new ConversationAttachmentError('too_many_files');
      if ([...current, ...files].reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0) > MAX_CONVERSATION_ATTACHMENT_TOTAL_BYTES) {
        throw new ConversationAttachmentError('total_too_large');
      }
      set(state => ({ draftFiles: state.draftFiles.map(file => ids.includes(file.id) ? { ...file, submitting: true } : file) }));
    } finally {
      release();
    }

    // Until acceptance, even a live read_file call or a reload must see no draft.
    let settled = false;
    return async accepted => {
      if (settled) return;
      settled = true;
      const updateDraft = (id: string, remove: boolean) => set(state => ({
        draftFiles: remove
          ? state.draftFiles.filter(file => file.id !== id)
          : state.draftFiles.map(file => file.id === id ? { ...file, submitting: false } : file),
      }));
      // Start every write synchronously so turn preparation sees the whole batch.
      const failed: string[] = [];
      await Promise.all(files.map(async file => {
        if (!get().draftFiles.some(item => item.id === file.id && item.submitting)) return;
        if (!accepted) return updateDraft(file.id, false);
        try {
          await get().addCitationAndPersist(createAttachmentCitation(file, conversationId));
          updateDraft(file.id, true);
        } catch {
          updateDraft(file.id, false);
          failed.push(file.fileName);
        }
      }));
      if (failed.length) throw new Error(failed.join(', '));
    };
  },

  hydrateConversationCitations: async (conversationId, options) => {
    if (!tauriIpc.isTauriAvailable()) return;
    const requestId = ++nextCitationHydrationRequestId;
    citationHydrationRequestIdsByConversationId.set(conversationId, requestId);
    const citationsAtStart = new Map(
      get().citations
        .filter((citation) => citation.conversationId === conversationId)
        .map((citation) => [citation.id, citation]),
    );
    try {
      const pendingPersistence = citationPersistenceTailsByConversationId.get(conversationId);
      if (pendingPersistence) {
        await pendingPersistence.catch(() => undefined);
      }
      if (citationHydrationRequestIdsByConversationId.get(conversationId) !== requestId) {
        return;
      }
      const loaded = (await tauriIpc.listConversationCitations(conversationId))
        .map(mapDbCitation)
        .filter((citation): citation is Citation => Boolean(citation));
      if (citationHydrationRequestIdsByConversationId.get(conversationId) !== requestId) {
        return;
      }
      set((state) => {
        const currentConversationCitations = state.citations.filter(
          (citation) => citation.conversationId === conversationId,
        );
        const currentById = new Map(
          currentConversationCitations.map((citation) => [citation.id, citation]),
        );
        const locallyChanged = currentConversationCitations.filter((citation) => {
          const citationAtStart = citationsAtStart.get(citation.id);
          return !citationAtStart || citationAtStart !== citation;
        });
        const locallyChangedIds = new Set(locallyChanged.map((citation) => citation.id));
        const hydrated = loaded.filter((citation) => {
          const citationAtStart = citationsAtStart.get(citation.id);
          if (!citationAtStart) {
            return !locallyChangedIds.has(citation.id);
          }
          return currentById.get(citation.id) === citationAtStart;
        });
        return {
          citations: [
            ...state.citations.filter((citation) => citation.conversationId !== conversationId),
            ...hydrated,
            ...locallyChanged,
          ],
        };
      });
    } catch (error) {
      console.warn('[citations] Failed to hydrate conversation citations:', error);
      if (options?.throwOnError) throw error;
    }
  },

  ensureCitationContentLoaded: async (id, options) => {
    const existing = get().citations.find((citation) => citation.id === id) ?? null;
    if (!existing) return null;
    if (typeof existing.content === 'string') return existing;
    if (!tauriIpc.isTauriAvailable()) return existing;

    const pending = contentLoadPromisesByCitationId.get(id) ?? tauriIpc
      .getConversationCitationContent(id)
      .then((content) => {
        const current = get().citations.find((citation) => citation.id === id) ?? null;
        if (typeof content !== 'string') {
          return current;
        }
        if (!current || current !== existing) {
          return current;
        }
        let updatedCitation: Citation | null = null;
        set((state) => ({
          citations: state.citations.map((citation) =>
            citation.id === id && citation === existing
              ? (updatedCitation = { ...citation, content })
              : citation
          ),
        }));
        return updatedCitation ?? get().citations.find((citation) => citation.id === id) ?? null;
      })
      .finally(() => {
        contentLoadPromisesByCitationId.delete(id);
      });

    contentLoadPromisesByCitationId.set(id, pending);
    try {
      return await pending;
    } catch (error) {
      if (options?.throwOnError) throw error;
      console.warn('[citations] Failed to load citation content:', error);
      return get().citations.find((citation) => citation.id === id) ?? null;
    }
  },

  ensureConversationCitationContentsLoaded: async (conversationId, filter, options) => {
    const citations = get().citations.filter(
      (citation) =>
        citation.conversationId === conversationId &&
        (!filter || filter(citation)),
    );
    const loaded = await Promise.all(
      citations.map((citation) => get().ensureCitationContentLoaded(citation.id, options)),
    );
    if (options?.throwOnError && loaded.includes(null)) {
      throw new Error('A citation was removed while its content was loading.');
    }
    return loaded.filter((citation): citation is Citation => Boolean(citation));
  },

  addCitation: (citationData) => {
    if (citationData.type === 'web' || citationData.type === 'file') {
      const existing = get().citations.find((c) => {
        if (c.conversationId !== citationData.conversationId) return false;
        if (c.scope !== citationData.scope || c.type !== citationData.type) return false;
        if (citationData.type === 'web') {
          return (c.url || c.source) === (citationData.url || citationData.source);
        }
        return (c.path || c.source) === (citationData.path || citationData.source);
      });
      if (existing) {
        const timestamp = new Date().toISOString();
        let updatedCitation: Citation | null = null;
        set((state) => ({
          citations: state.citations.map((citation) =>
            citation.id === existing.id
              ? (updatedCitation = {
                  ...citation,
                  ...citationData,
                  id: citation.id,
                  timestamp,
                  snippet: citationData.snippet ?? citation.snippet,
                  content: citationData.content ?? citation.content,
                  url: citationData.url ?? citation.url,
                  favicon: citationData.favicon ?? citation.favicon,
                  path: citationData.path ?? citation.path,
                  language: citationData.language ?? citation.language,
                  sizeBytes: citationData.sizeBytes ?? citation.sizeBytes,
                })
              : citation
          ),
        }));
        if (updatedCitation) persistCitationAsync(updatedCitation);
        return existing.id;
      }
    }

    const id = `cite-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const citation: Citation = {
      ...citationData,
      id,
      timestamp: new Date().toISOString(),
    };

    set((state) => ({
      citations: [...state.citations, citation],
    }));
    persistCitationAsync(citation);

    return id;
  },

  addCitationAndPersist: async (citationData) => {
    if (!tauriIpc.isTauriAvailable()) {
      throw new Error('Durable citation persistence requires the Tauri runtime.');
    }
    const citationsBeforeAdd = get().citations;
    const id = get().addCitation(citationData);
    const citation = get().citations.find((candidate) => candidate.id === id);
    if (!citation) {
      throw new Error(`Citation ${id} disappeared before persistence.`);
    }
    try {
      await (citationPersistencePromisesById.get(id) ?? persistCitation(citation));
      return id;
    } catch (error) {
      const previousCitation = citationsBeforeAdd.find((candidate) => candidate.id === id);
      const currentCitation = get().citations.find((candidate) => candidate.id === id);
      if (currentCitation !== citation) {
        throw error;
      }
      set((state) => ({
        citations: previousCitation
          ? state.citations.map((candidate) =>
              candidate.id === id ? previousCitation : candidate
            )
          : state.citations.filter((candidate) => candidate.id !== id),
      }));
      throw error;
    }
  },

  removeCitation: (id) => {
    const removed = get().citations.find((citation) => citation.id === id);
    if (removed) {
      invalidateCitationHydration(removed.conversationId);
    }
    set((state) => ({
      citations: state.citations.filter((c) => c.id !== id),
    }));
    deletePersistedCitationAsync(id, removed?.conversationId);
  },

  clearConversationCitations: (conversationId) => {
    invalidateCitationHydration(conversationId);
    set((state) => ({
      draftFiles: state.draftFiles.filter(file => file.conversationId !== conversationId),
      citations: state.citations.filter((c) => c.conversationId !== conversationId),
    }));
    deletePersistedConversationCitationsAsync(conversationId);
  },

  clearConversationCitationsBulk: (conversationIds) => {
    if (conversationIds.length === 0) return;
    conversationIds.forEach(invalidateCitationHydration);
    const ids = new Set(conversationIds);
    set((state) => ({
      draftFiles: state.draftFiles.filter(file => !ids.has(file.conversationId)),
      citations: state.citations.filter((citation) => !ids.has(citation.conversationId)),
    }));
    conversationIds.forEach(deletePersistedConversationCitationsAsync);
  },

  pruneConversationCitations: (conversationId, keepMessageIds) => {
    const keepSet = new Set(keepMessageIds);
    const removed = get().citations
      .filter((citation) =>
        citation.conversationId === conversationId && !keepSet.has(citation.messageId),
      );
    if (removed.length > 0) {
      invalidateCitationHydration(conversationId);
    }
    set((state) => ({
      citations: state.citations.filter((citation) =>
        citation.conversationId !== conversationId || keepSet.has(citation.messageId),
      ),
    }));
    removed.forEach((citation) => {
      deletePersistedCitationAsync(citation.id, citation.conversationId);
    });
  },

  pruneConversationSourceCitations: (conversationId, keepMessageIds) => {
    const keepSet = new Set(keepMessageIds);
    const removed = get().citations.filter(
      (citation) =>
        citation.conversationId === conversationId &&
        citation.scope === 'source' &&
        !keepSet.has(citation.messageId),
    );
    if (removed.length > 0) {
      invalidateCitationHydration(conversationId);
    }
    set((state) => ({
      citations: state.citations.filter((c) => {
        if (c.conversationId !== conversationId) return true;
        if (c.scope === 'context') return true;
        if (c.scope === 'source') return keepSet.has(c.messageId);
        return true;
      }),
    }));
    removed.forEach((citation) => {
      deletePersistedCitationAsync(citation.id, citation.conversationId);
    });
  },

  getConversationCitations: (conversationId) => {
    return get().citations.filter((c) => c.conversationId === conversationId);
  },

  getConversationContextCitations: (conversationId) => {
    return get().citations.filter(
      (c) => c.conversationId === conversationId && c.scope === 'context'
    );
  },

  getConversationSourceCitations: (conversationId) => {
    return get().citations.filter(
      (c) => c.conversationId === conversationId && c.scope === 'source'
    ).sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  },

  getConversationInterestingSourceCitations: (conversationId) => {
    return get().citations.filter(
      (c) =>
        c.conversationId === conversationId &&
        c.scope === 'source' &&
        (c.kind || 'used') === 'interesting'
    ).sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  },

  getConversationUsedSourceCitations: (conversationId) => {
    return get().citations.filter(
      (c) =>
        c.conversationId === conversationId &&
        c.scope === 'source' &&
        (c.kind || 'used') === 'used'
    ).sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  },

  getCitationsByType: (conversationId, type) => {
    return get().citations.filter(
      (c) => c.conversationId === conversationId && c.type === type
    );
  },
}));

export default useCitationsStore;
