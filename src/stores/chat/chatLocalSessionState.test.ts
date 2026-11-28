import { usePersistenceHealth } from "../../services/persistenceHealth";
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

import type {
  ChatMessage,
  ConversationQuestionnaireDraft,
  ConversationQuestionnaireState,
  PersistedContextReference,
} from "../../types";
import {
  COMPOSER_DRAFTS_STORAGE_KEY,
  UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY,
  clearUnsavedAssistantResponsesForConversations,
  clearQuestionnaireDraftsForConversations,
  loadComposerDraftsFromStorage,
  parseComposerDraft,
  loadMessageImagesFromStorage,
  loadQuestionnaireDraftsFromStorage,
  readQuestionnaireDraftsFromStorage,
  drainQuestionnaireDraftWrites,
  activateQuestionnaireDraftWriter,
  retireQuestionnaireDraftWriter,
  loadUnsavedAssistantResponsesFromStorage,
  readUnsavedAssistantResponsesFromStorage,
  removeUnsavedAssistantResponseFromStorage,
  saveComposerDraftsToStorage,
  readComposerDraftsFromStorage,
  drainComposerDraftWrites,
  activateComposerDraftWriter,
  retireComposerDraftWriter,
  saveMessageImagesToStorage,
  saveQuestionnaireDraftsToStorage,
  saveUnsavedAssistantResponseToStorage,
  setActiveQuestionnaireDraftStep,
  setQuestionnaireDraftForConversation,
  type MessageImageAttachment,
  type PersistedComposerDraft,
} from "./chatLocalSessionState";

let admitDraft: (() => Promise<void>) | undefined;
const finishDraft = mock(async () => {});
mock.module('../../services/chatAdmission', () => ({
  beginChatIntent: async (identity: import('../../services/ipc/chatAdmission').ChatIntentIdentity) => {
    await admitDraft?.();
    return { kind: 'globalChat', receipt: { operationId: 'draft-op', runtime: 'browser', revision: 0, identity } };
  },
  finishChatIntent: finishDraft,
}));

class MemoryLocalStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  clear(): void {
    this.values.clear();
  }
}

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "window",
);

const installWindowStorage = (): MemoryLocalStorage => {
  const localStorage = new MemoryLocalStorage();
  Object.defineProperty(globalThis, "window", {
    value: { localStorage },
    configurable: true,
  });
  return localStorage;
};

const restoreWindow = () => {
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, "window", originalWindowDescriptor);
    return;
  }
  Reflect.deleteProperty(globalThis, "window");
};

const draft: ConversationQuestionnaireDraft = {
  mode: "pending_reply",
  assistantMessageId: "assistant-1",
  currentStepIndex: 0,
  answersByStepId: { q1: "yes" },
  draftTextByStepId: { q2: "draft" },
};

describe("chatLocalSessionState", () => {
  beforeEach(() => {
    activateQuestionnaireDraftWriter();
    activateComposerDraftWriter();
    admitDraft = undefined;
    finishDraft.mockClear();
    installWindowStorage();
    usePersistenceHealth.setState({ issues: {} });
  });

  afterEach(async () => {
    await drainQuestionnaireDraftWrites().catch(() => undefined);
    await drainComposerDraftWrites().catch(() => undefined);
    restoreWindow();
  });

  it("refuses incomplete recovery inspection without changing the saved bytes", () => {
    const raw = JSON.stringify({ invalid: { role: "assistant" } });
    window.localStorage.setItem(UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY, raw);
    expect(loadUnsavedAssistantResponsesFromStorage()).toEqual([]);
    expect(() => readUnsavedAssistantResponsesFromStorage()).toThrow("Invalid saved response");
    expect(window.localStorage.getItem(UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY)).toBe(raw);
  });

  it("persists questionnaire drafts defensively", async () => {
    await saveQuestionnaireDraftsToStorage({ "conv-1": draft });
    expect(loadQuestionnaireDraftsFromStorage()).toEqual({ "conv-1": draft });

    window.localStorage.setItem(
      "macro_chat_questionnaire_drafts",
      JSON.stringify({
        valid: draft,
        invalid: { assistantMessageId: "assistant-2" },
      }),
    );

    expect(loadQuestionnaireDraftsFromStorage()).toEqual({ valid: draft });
    const original = window.localStorage.getItem('macro_chat_questionnaire_drafts');
    expect(() => readQuestionnaireDraftsFromStorage()).toThrow('invalid');
    await expect(saveQuestionnaireDraftsToStorage({})).rejects.toThrow('invalid');
    expect(window.localStorage.getItem('macro_chat_questionnaire_drafts')).toBe(original);
  });

  it("clears draft persistence alerts after storage recovers", async () => {
    const localStorage = window.localStorage;
    const setItem = localStorage.setItem;
    localStorage.setItem = () => { throw new Error("quota"); };

    await saveComposerDraftsToStorage({ 'context:unbound': { text: 'draft', images: [], contextRefs: [] } });
    await expect(saveQuestionnaireDraftsToStorage({})).rejects.toThrow("quota");
    expect(usePersistenceHealth.getState().issues).toEqual({
      macro_chat_composer_drafts_v1: "The composer draft could not be saved. Keep this session open.",
      macro_chat_questionnaire_drafts: "The questionnaire draft could not be saved. Keep this session open.",
    });

    localStorage.setItem = setItem;
    await saveComposerDraftsToStorage({});
    await saveQuestionnaireDraftsToStorage({});
    expect(usePersistenceHealth.getState().issues).toEqual({});
  });

  it('admits before durable draft writes and joins pending writes before inspection', async () => {
    let release!: () => void;
    admitDraft = () => new Promise<void>(resolve => { release = resolve; });
    const writing = saveQuestionnaireDraftsToStorage({ 'conv-1': draft });
    await Promise.resolve();
    await Promise.resolve();
    expect(window.localStorage.getItem('macro_chat_questionnaire_drafts')).toBeNull();
    let joined = false;
    const joining = drainQuestionnaireDraftWrites().then(() => { joined = true; });
    await Promise.resolve();
    expect(joined).toBe(false);
    release();
    await writing;
    await joining;
    expect(readQuestionnaireDraftsFromStorage()).toEqual({ 'conv-1': draft });
    admitDraft = async () => { throw new Error('native frozen'); };
    await expect(saveQuestionnaireDraftsToStorage({})).rejects.toThrow('native frozen');
    expect(readQuestionnaireDraftsFromStorage()).toEqual({ 'conv-1': draft });
    expect(finishDraft).not.toHaveBeenCalled();
    admitDraft = undefined;
    await saveQuestionnaireDraftsToStorage({});
    expect(readQuestionnaireDraftsFromStorage()).toEqual({});
    expect(finishDraft).toHaveBeenCalledTimes(1);
  });

  it('retires a suspended draft writer before it can write after admission', async () => {
    let release!: () => void;
    admitDraft = () => new Promise<void>(resolve => { release = resolve; });
    const writing = saveQuestionnaireDraftsToStorage({ 'conv-1': draft });
    await Promise.resolve(); await Promise.resolve();
    const retired = retireQuestionnaireDraftWriter();
    release();
    await expect(writing).rejects.toThrow('retired');
    await retired;
    expect(window.localStorage.getItem('macro_chat_questionnaire_drafts')).toBeNull();
    await expect(saveQuestionnaireDraftsToStorage({})).rejects.toThrow('retired');
  });

  it("updates questionnaire draft maps without mutating the previous value", () => {
    const withDraft = setQuestionnaireDraftForConversation({}, "conv-1", draft);
    const cleared = clearQuestionnaireDraftsForConversations(withDraft, [
      "conv-1",
    ]);

    expect(withDraft).toEqual({ "conv-1": draft });
    expect(cleared).toEqual({});
    expect(withDraft).toEqual({ "conv-1": draft });
  });

  it("derives an active step draft from questionnaire state", () => {
    const questionnaire = {
      conversationId: "conv-1",
      taskId: "task-1",
      mode: "editing_response",
      assistantMessageId: "assistant-1",
      responseMessageId: "response-1",
      questionnaire: { title: "Questions", steps: [] },
      currentStepIndex: 0,
      currentStep: { id: "q1", prompt: "Question?" },
      answersByStepId: { q1: "answer" },
      draftTextByStepId: { q2: "draft" },
      totalSteps: 2,
      isLastStep: false,
    } as unknown as ConversationQuestionnaireState;

    expect(setActiveQuestionnaireDraftStep({}, questionnaire, 1)).toEqual({
      "conv-1": {
        mode: "editing_response",
        assistantMessageId: "assistant-1",
        responseMessageId: "response-1",
        currentStepIndex: 1,
        answersByStepId: { q1: "answer" },
        draftTextByStepId: { q2: "draft" },
      },
    });
  });

  it("repairs corrupt image storage with a valid new value", () => {
    window.localStorage.setItem("macro_chat_message_images", '{"message":[{"dataUrl":"bad"}]}');
    const raw = window.localStorage.getItem("macro_chat_message_images");
    expect(loadMessageImagesFromStorage()).toEqual({});
    expect(window.localStorage.getItem("macro_chat_message_images")).toBe(raw);
    expect(saveMessageImagesToStorage({})).toBe(true);
    expect(window.localStorage.getItem("macro_chat_message_images")).toBe("{}");
    expect(usePersistenceHealth.getState().issues.macro_chat_message_images).toBeUndefined();
  });

  it("saves recovered images beside an invalid image", () => {
    const image = { id: "valid", mimeType: "image/png", dataUrl: "data:image/png;base64,YQ==", createdAt: "2026-09-05T10:00:00Z" };
    const raw = JSON.stringify({ message: [image, { id: "invalid", dataUrl: "bad" }] });
    window.localStorage.setItem("macro_chat_message_images", raw);
    const recovered = loadMessageImagesFromStorage();
    expect(recovered).toEqual({ message: [image] });
    expect(window.localStorage.getItem("macro_chat_message_images")).toBe(raw);
    expect(saveMessageImagesToStorage(recovered)).toBe(true);
    expect(loadMessageImagesFromStorage()).toEqual(recovered);
    expect(usePersistenceHealth.getState().issues.macro_chat_message_images).toBeUndefined();
  });

  it("rejects oversized history before parsing it", () => {
    window.localStorage.setItem("macro_chat_message_images", " ".repeat(40_000_001));
    expect(loadMessageImagesFromStorage()).toEqual({});
    expect(usePersistenceHealth.getState().issues.macro_chat_message_images).toContain("limit");
  });

  it("reports quota failures without losing the prior image record", () => {
    window.localStorage.setItem("macro_chat_message_images", "{}");
    const previous = window.localStorage.setItem;
    window.localStorage.setItem = () => { throw new Error("quota"); };
    expect(saveMessageImagesToStorage({})).toBe(false);
    expect(usePersistenceHealth.getState().issues.macro_chat_message_images).toContain("quota");
    window.localStorage.setItem = previous;
    expect(window.localStorage.getItem("macro_chat_message_images")).toBe("{}");
  });

  it("persists message images", () => {
    const image: MessageImageAttachment = {
      id: "image-1",
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,abc",
      createdAt: "2026-05-16T10:00:00.000Z",
    };

    saveMessageImagesToStorage({ "message-1": [image] });

    expect(loadMessageImagesFromStorage()).toEqual({ "message-1": [image] });
  });

  it("keeps failed assistant responses in local recovery storage", () => {
    const message: ChatMessage = {
      id: "assistant-1",
      turn_id: "turn-1",
      task_id: "",
      conversation_id: "conv-1",
      role: "assistant",
      content: "Réponse à récupérer",
      timestamp: "2026-08-30T08:00:00.000Z",
      hidden_context: "contexte ".repeat(600),
      tool_traces: [],
      generation_attempts: [{ id: "attempt-1", status: "abandoned", rawText: "Brouillon", acceptedText: "", costUsd: null }],
      persistence_state: "failed",
      persistence_error: "SQLite indisponible",
    };

    expect(saveUnsavedAssistantResponseToStorage(message)).toBe(true);
    expect(loadUnsavedAssistantResponsesFromStorage()).toEqual([message]);

    expect(removeUnsavedAssistantResponseFromStorage(message.id)).toBe(true);
    expect(loadUnsavedAssistantResponsesFromStorage()).toEqual([]);
    expect(
      window.localStorage.getItem(UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY),
    ).toBeNull();
  });

  it("rejects an oversized recovery record before reporting it as saved", () => {
    const message: ChatMessage = {
      id: "assistant-too-large",
      task_id: "",
      conversation_id: "conv-1",
      role: "assistant",
      content: "x".repeat(4_000_001),
      timestamp: "2026-08-30T08:00:00.000Z",
      persistence_state: "failed",
      persistence_error: "SQLite indisponible",
    };

    expect(saveUnsavedAssistantResponseToStorage(message)).toBe(false);
    expect(
      window.localStorage.getItem(UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY),
    ).toBeNull();
  });

  it("rejects a recovery record whose combined serialized fields exceed the limit", () => {
    const message: ChatMessage = {
      id: "assistant-combined-too-large",
      task_id: "",
      conversation_id: "conv-1",
      role: "assistant",
      content: "x".repeat(2_100_000),
      hidden_context: "y".repeat(2_100_000),
      timestamp: "2026-08-30T08:00:00.000Z",
      persistence_state: "failed",
      persistence_error: "SQLite indisponible",
    };

    expect(saveUnsavedAssistantResponseToStorage(message)).toBe(false);
    expect(
      window.localStorage.getItem(UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY),
    ).toBeNull();
  });

  it("restores an interrupted retry as failed without erasing unknown recovery data", () => {
    window.localStorage.setItem(
      UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY,
      JSON.stringify({
        "assistant-1": {
          id: "assistant-1",
          turn_id: "turn-1",
          task_id: "",
          conversation_id: "conv-1",
          role: "assistant",
          content: "Réponse locale",
          timestamp: "2026-08-30T08:00:00.000Z",
          persistence_state: "retrying",
          persistence_error: "Échec initial",
        },
        invalid: {
          id: "user-1",
          task_id: "",
          conversation_id: "conv-2",
          role: "user",
          content: "Ne pas restaurer",
          timestamp: "2026-08-30T08:01:00.000Z",
        },
      }),
    );

    expect(loadUnsavedAssistantResponsesFromStorage()).toEqual([
      expect.objectContaining({
        id: "assistant-1",
        persistence_state: "failed",
      }),
    ]);

    const original = window.localStorage.getItem(UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY);
    expect(clearUnsavedAssistantResponsesForConversations(["conv-1"])).toBe(false);
    expect(window.localStorage.getItem(UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY)).toBe(original);
  });

  it('joins composer admission, replacement and removal before allowing inspection', async () => {
    let release!: () => void;
    const entered = new Promise<void>(resolve => {
      admitDraft = () => { resolve(); return new Promise<void>(done => { release = done; }); };
    });
    const value = { 'conversation:composer': { text: 'first', images: [], contextRefs: [] } };
    const first = saveComposerDraftsToStorage(value);
    await entered;
    let inspected = false;
    const inspecting = drainComposerDraftWrites('composer').then(() => { inspected = true; });
    await Promise.resolve();
    expect(inspected).toBe(false);
    expect(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toBeNull();
    release(); expect(await first).toBe(true); await inspecting;
    admitDraft = undefined;
    expect(readComposerDraftsFromStorage()).toEqual(value);
    expect(await saveComposerDraftsToStorage({ 'conversation:composer': { ...value['conversation:composer'], text: 'edited' } })).toBe(true);
    finishDraft.mockImplementationOnce(async () => {
      expect(readComposerDraftsFromStorage()).toEqual({});
      throw new Error('ACK lost');
    });
    expect(await saveComposerDraftsToStorage({})).toBe(false);
    await expect(drainComposerDraftWrites('composer')).rejects.toThrow('not been saved');
    // An independent re-edit is admitted again; failure never restores old bytes.
    expect(readComposerDraftsFromStorage()).toEqual({});
    expect(await saveComposerDraftsToStorage(value)).toBe(true);
    await drainComposerDraftWrites('composer');
    expect(await saveComposerDraftsToStorage({})).toBe(true);
    expect(finishDraft).toHaveBeenCalledTimes(2);
  });

  it('preserves unknown composer documents and refuses unreadable inspection or failed writes', async () => {
    const valid = { text: 'retained', images: [], contextRefs: [] };
    for (const raw of ['{broken', JSON.stringify({ 'future:c': valid }), JSON.stringify({ 'conversation:c': { ...valid, future: true } }),
      JSON.stringify({ 'conversation:c': { ...valid, images: [{ id: 'x' }] } })]) {
      window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, raw);
      expect(() => readComposerDraftsFromStorage()).toThrow();
      expect(await saveComposerDraftsToStorage({})).toBe(false);
      expect(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toBe(raw);
    }
    window.localStorage.clear();
    const read = window.localStorage.getItem;
    window.localStorage.getItem = () => { throw new Error('storage unreadable'); };
    expect(() => readComposerDraftsFromStorage()).toThrow('storage unreadable');
    expect(await saveComposerDraftsToStorage({ 'conversation:c': valid })).toBe(false);
    window.localStorage.getItem = read;
    const write = window.localStorage.setItem;
    window.localStorage.setItem = () => { throw new Error('quota'); };
    expect(await saveComposerDraftsToStorage({ 'conversation:c': valid })).toBe(false);
    await expect(drainComposerDraftWrites('c')).rejects.toThrow('not been saved');
    window.localStorage.setItem = write;
    expect(await saveComposerDraftsToStorage({ 'conversation:c': valid })).toBe(true);
    expect(readComposerDraftsFromStorage()['conversation:c']).toEqual(valid);
  });

  it('does not mutate a composer copy when admission refuses or its ACK is lost', async () => {
    const previous = { 'context:Chat::none': { text: 'unbound', images: [], contextRefs: [] } };
    expect(await saveComposerDraftsToStorage(previous)).toBe(true);
    const raw = window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY);
    admitDraft = async () => { throw new Error('admission refused or ACK lost'); };
    expect(await saveComposerDraftsToStorage({ ...previous, 'conversation:refused': { text: 'keep in memory', images: [], contextRefs: [] } })).toBe(false);
    expect(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toBe(raw);
    await expect(drainComposerDraftWrites('refused')).rejects.toThrow('not been saved');
    await drainComposerDraftWrites('other');
    expect(finishDraft).not.toHaveBeenCalled();
    admitDraft = undefined;
    expect(await saveComposerDraftsToStorage(previous)).toBe(true);
  });

  it('joins composer retirement during admission and keeps unbound contexts independent', async () => {
    const value = { text: 'not dispatched', images: [], contextRefs: [] };
    let release!: () => void;
    let calls = 0;
    const entered = new Promise<void>(resolve => {
      admitDraft = () => { calls++; resolve(); return new Promise<void>(done => { release = done; }); };
    });
    expect(await saveComposerDraftsToStorage({ 'context:Chat::none': value })).toBe(true);
    expect(calls).toBe(0);
    const pending = saveComposerDraftsToStorage({ 'conversation:retired': value });
    await entered;
    let retired = false;
    const retirement = retireComposerDraftWriter().then(() => { retired = true; });
    await Promise.resolve(); expect(retired).toBe(false);
    release(); expect(await pending).toBe(false); await retirement;
    expect(readComposerDraftsFromStorage()).toEqual({ 'context:Chat::none': value });
    expect(finishDraft).not.toHaveBeenCalled();
    await drainComposerDraftWrites('unrelated');
    activateComposerDraftWriter(); admitDraft = undefined;
    expect(await saveComposerDraftsToStorage({ 'conversation:retired': value })).toBe(true);
    expect(await saveComposerDraftsToStorage({})).toBe(true);
  });

  it("round-trips a composer draft with an image and a context reference", async () => {
    await saveComposerDraftsToStorage({
      "conversation:conv-a": {
        text: "Inspect the screenshot and README.",
        images: [{
          id: "image-1",
          mimeType: "image/png",
          dataUrl: "data:image/png;base64,AQID",
          width: 32,
          height: 24,
          createdAt: "2026-08-29T09:00:00.000Z",
        }],
        contextRefs: [{
          id: "file:README.md",
          kind: "file",
          title: "README.md",
          path: "C:/repo/README.md",
          relativePath: "README.md",
          projectId: "project-1",
        }],
      },
    });

    expect(loadComposerDraftsFromStorage()).toEqual({
      "conversation:conv-a": {
        text: "Inspect the screenshot and README.",
        images: [expect.objectContaining({ id: "image-1", width: 32, height: 24 })],
        contextRefs: [expect.objectContaining({
          id: "file:README.md",
          kind: "file",
          relativePath: "README.md",
        })],
      },
    });
  });

  it("stores a validated AgSDL attachment with the composer draft", async () => {
    const ref: PersistedContextReference = {
      id: "block", kind: "agsdl", title: "Check prerequisites",
      agsdl: {
        id: "block", document: "agsdl", conversationId: "conv-a", blueprintId: "system",
        title: "Check prerequisites", path: "/flow/steps/check", version: "draft-1", persistedRevision: 1,
      },
    };
    const draft = { text: "", images: [], contextRefs: [ref] };
    expect(await saveComposerDraftsToStorage({ "conversation:conv-a": draft })).toBe(true);
    expect(readComposerDraftsFromStorage()).toEqual({ "conversation:conv-a": draft });
    expect(await saveComposerDraftsToStorage({
      "conversation:conv-a": { ...draft, contextRefs: [{ ...ref, id: "unrelated" }] },
    })).toBe(false);
    expect(readComposerDraftsFromStorage()).toEqual({ "conversation:conv-a": draft });
  });

  it("validates composer draft pieces without mutating the caller content", () => {
    const image: MessageImageAttachment = {
      id: "image-1",
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,AQID",
      createdAt: "2026-08-29T09:00:00.000Z",
    };
    const reference: PersistedContextReference = {
      id: "file:README.md",
      kind: "file",
      title: "README.md",
      path: "README.md",
    };

    expect(parseComposerDraft({ text: "draft", images: [image], contextRefs: [reference] }))
      .toEqual({ text: "draft", images: [image], contextRefs: [reference] });
    expect(parseComposerDraft({ text: "x".repeat(200_001), images: [], contextRefs: [] }))
      .toBeNull();
    expect(parseComposerDraft({ text: "draft", images: [{ ...image, mimeType: "text/plain" }], contextRefs: [] }))
      .toBeNull();
    expect(parseComposerDraft({ text: "draft", images: [], contextRefs: [{ ...reference, kind: "unknown" }] }))
      .toBeNull();
  });

  it("rejects every composer draft writer limit and keeps the previous storage", async () => {
    const image: MessageImageAttachment = {
      id: "image-1",
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,AQID",
      createdAt: "2026-08-29T09:00:00.000Z",
    };
    const reference: PersistedContextReference = {
      id: "file:README.md",
      kind: "file",
      title: "README.md",
      path: "README.md",
    };
    const previous = {
      "conversation:previous": { text: "previous", images: [], contextRefs: [] },
    };
    expect(await saveComposerDraftsToStorage(previous)).toBe(true);
    const previousRaw = window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY);
    const overLimitCases: Array<Record<string, PersistedComposerDraft>> = [
      { "conversation:text": { text: "x".repeat(200_001), images: [], contextRefs: [] } },
      { "conversation:images": { text: "draft", images: Array.from({ length: 11 }, () => image), contextRefs: [] } },
      { "conversation:refs": { text: "draft", images: [], contextRefs: Array.from({ length: 51 }, () => reference) } },
    ];

    for (const candidate of overLimitCases) {
      expect(await saveComposerDraftsToStorage(candidate)).toBe(false);
      expect(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toBe(previousRaw);
      expect(usePersistenceHealth.getState().issues[COMPOSER_DRAFTS_STORAGE_KEY]).toBeDefined();
    }
  });

  it("recovers valid drafts beyond the old reader limit and reports recoverable loss", () => {
    const drafts = Object.fromEntries(Array.from({ length: 51 }, (_, index) => [
      `conversation:${index}`,
      { text: `draft-${index}`, images: [], contextRefs: [] },
    ]));
    const raw = JSON.stringify(drafts);
    window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, raw);

    const restored = loadComposerDraftsFromStorage();

    expect(Object.keys(restored)).toHaveLength(50);
    expect(restored["conversation:50"]?.text).toBe("draft-50");
    expect(restored["conversation:0"]).toBeUndefined();
    expect(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toBe(raw);
    expect(usePersistenceHealth.getState().issues[COMPOSER_DRAFTS_STORAGE_KEY]).toContain("recovered");
  });

  it("recovers valid drafts beside invalid content and preserves the original storage", () => {
    const raw = JSON.stringify({
      "conversation:valid": { text: "kept", images: [], contextRefs: [] },
      "conversation:invalid": { text: "x".repeat(200_001), images: [], contextRefs: [] },
    });
    window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, raw);

    expect(loadComposerDraftsFromStorage()).toEqual({
      "conversation:valid": { text: "kept", images: [], contextRefs: [] },
    });
    expect(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toBe(raw);
    expect(usePersistenceHealth.getState().issues[COMPOSER_DRAFTS_STORAGE_KEY]).toContain("original data was preserved");
  });

  for (const broken of ['not-json', JSON.stringify({ bad: { text: 123 } })]) {
    it(`preserves damaged draft storage when replacement cannot be admitted: ${broken}`, async () => {
      window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, broken);
      const valid = { 'context:current': { text: "new", images: [], contextRefs: [] } };
      expect(await saveComposerDraftsToStorage(valid)).toBe(false);
      expect(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toBe(broken);
      expect(usePersistenceHealth.getState().issues[COMPOSER_DRAFTS_STORAGE_KEY]).toBeDefined();
    });
  }

  for (const scope of ['context', 'conversation']) {
    it(`preserves all ${scope} drafts when a partial restoration is automatically saved`, async () => {
      const drafts = Object.fromEntries(Array.from({ length: 51 }, (_, index) => [
        `${scope}:${index}`, { text: `draft-${index}`, images: [], contextRefs: [] },
      ]));
      expect(await saveComposerDraftsToStorage(drafts)).toBe(false);
      expect(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toBeNull();
      // An older or external writer may have left more entries than the UI restores.
      const original = JSON.stringify(drafts);
      window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, original);
      let admissions = 0;
      admitDraft = async () => { admissions++; };
      const restored = loadComposerDraftsFromStorage();
      expect(Object.keys(restored)).toHaveLength(50);
      expect(restored[`${scope}:0`]).toBeUndefined();
      // This is the restorePersistedComposerDrafts store cycle, with no user edit.
      expect(await saveComposerDraftsToStorage(restored)).toBe(false);
      expect(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toBe(original);
      restored[`${scope}:50`].text = 'edited';
      expect(await saveComposerDraftsToStorage(restored)).toBe(false);
      expect(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toBe(original);
      expect(admissions).toBe(0);
      expect(finishDraft).not.toHaveBeenCalled();
      expect(usePersistenceHealth.getState().issues[COMPOSER_DRAFTS_STORAGE_KEY]).toContain('Original data preserved');
    });
  }

  it("evicts oldest message entries at the count and serialized size limits", () => {
    const images = Object.fromEntries(Array.from({ length: 2001 }, (_, index) => [`message:${index}`, []]));
    expect(saveMessageImagesToStorage(images)).toBe(true);
    expect(Object.keys(loadMessageImagesFromStorage())).toHaveLength(2000);
    expect(loadMessageImagesFromStorage()["message:0"]).toBeUndefined();
    const image = { id: "image", mimeType: "image/png", dataUrl: `data:image/png;base64,${"A".repeat(8_000_000)}`, createdAt: "2026-09-05T10:00:00Z" };
    const large = Object.fromEntries(Array.from({ length: 5 }, (_, index) => [`message:${index}`, [image]]));
    expect(saveMessageImagesToStorage(large)).toBe(true);
    expect(Object.keys(loadMessageImagesFromStorage())).toEqual(["message:1", "message:2", "message:3", "message:4"]);
  });

  for (const kind of ["drafts", "images"] as const) {
    it(`handles quota pressure for ${kind} without bypassing draft admission`, async () => {
      const storage = window.localStorage;
      const write = storage.setItem.bind(storage);
      let writes = 0;
      storage.setItem = (key, value) => {
        writes += 1;
        if (Object.keys(JSON.parse(value)).length > 1) throw new DOMException("quota", "QuotaExceededError");
        write(key, value);
      };
      const image = { id: "image", mimeType: "image/png", dataUrl: "data:image/png;base64,YQ==", createdAt: "2026-09-05T10:00:00Z" };
      if (kind === "drafts") {
        const draft = { text: "new", images: [], contextRefs: [] };
        write(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify({ 'context:old': draft }));
        expect(await saveComposerDraftsToStorage({ 'context:old': draft, 'context:newest': draft })).toBe(false);
        expect(writes).toBe(1);
        expect(usePersistenceHealth.getState().issues[COMPOSER_DRAFTS_STORAGE_KEY]).toBeDefined();
        expect(loadComposerDraftsFromStorage()).toEqual({ 'context:old': draft });
      } else {
        expect(saveMessageImagesToStorage({ old: [image], newest: [image] })).toBe(true);
        expect(loadMessageImagesFromStorage()).toEqual({ newest: [image] });
        expect(writes).toBe(2);
        expect(usePersistenceHealth.getState().issues).toEqual({});
      }
    });
  }

  it("bounds quota retries when many entries exceed the storage quota", () => {
    const storage = window.localStorage;
    const write = storage.setItem.bind(storage);
    let writes = 0;
    storage.setItem = (key, value) => {
      writes += 1;
      if (value.length > 20_000) throw new DOMException("quota", "QuotaExceededError");
      write(key, value);
    };
    const image = { id: "image", mimeType: "image/png", dataUrl: `data:image/png;base64,${"A".repeat(1_000)}`, createdAt: "2026-09-05T10:00:00Z" };
    const images = Object.fromEntries(Array.from({ length: 1_000 }, (_, index) => [`message:${index}`, [image]]));
    expect(saveMessageImagesToStorage(images)).toBe(true);
    const kept = Object.keys(loadMessageImagesFromStorage());
    expect(kept.at(-1)).toBe("message:999");
    expect(kept.length).toBeGreaterThan(10);
    expect(writes).toBeLessThan(30);
  });

  it("rejects invalid new image content while allowing replacement of broken JSON", () => {
    window.localStorage.setItem("macro_chat_message_images", "not-json");
    expect(saveMessageImagesToStorage({ message: [{ dataUrl: "bad" }] } as never)).toBe(false);
    expect(window.localStorage.getItem("macro_chat_message_images")).toBe("not-json");
    expect(saveMessageImagesToStorage({ message: [] })).toBe(true);
    expect(loadMessageImagesFromStorage()).toEqual({ message: [] });
  });

  it("ignores invalid composer draft storage without throwing", () => {
    window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify({
      "conversation:valid": {
        text: "Still valid",
        images: [],
        contextRefs: [],
      },
      "conversation:invalid-image": {
        text: "Must be ignored",
        images: [{
          id: "image-1",
          mimeType: "text/plain",
          dataUrl: "javascript:alert(1)",
          createdAt: "today",
        }],
        contextRefs: [],
      },
      "conversation:invalid-ref": {
        text: "Must also be ignored",
        images: [],
        contextRefs: [{ id: "unknown", kind: "unknown", title: "Unknown" }],
      },
    }));

    expect(loadComposerDraftsFromStorage()).toEqual({
      "conversation:valid": {
        text: "Still valid",
        images: [],
        contextRefs: [],
      },
    });

    window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, "not-json");
    expect(loadComposerDraftsFromStorage()).toEqual({});
  });
});

it("does not overwrite an unreadable recovery entry during save or removal", () => {
  const raw = JSON.stringify({ "unknown": { content: "Preserve original bytes", futureShape: true } });
  window.localStorage.setItem(UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY, raw);
  const message: ChatMessage = { id: "new", conversation_id: "chat", task_id: "", turn_id: "turn",
    role: "assistant", content: "answer", timestamp: "2026-01-01", persistence_state: "failed" };
  expect(saveUnsavedAssistantResponseToStorage(message)).toBe(false);
  expect(removeUnsavedAssistantResponseFromStorage("unknown")).toBe(false);
  expect(clearUnsavedAssistantResponsesForConversations(["chat"])).toBe(false);
  expect(window.localStorage.getItem(UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY)).toBe(raw);
});
