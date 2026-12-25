import { expect, mock, test } from "bun:test";
type ChatOptionsForReview = Parameters<typeof import("./streamingChat").sendChatNonStreaming>[0];
import type { PendingToolApproval } from "../types";

const send = mock(async (_options: ChatOptionsForReview) => "APPROVE");
mock.module("./streamingChat", () => ({ sendChatNonStreaming: send }));
const { createToolReviewer } = await import("./automaticToolReview");

const turn = {
  conversationId: "chat", selectedProviderId: "provider", selectedModelId: "model",
  providerAdmission: { kind: "conversation" } as const, userContent: "Read the documentation",
  providerConfig: {
    id: "provider", name: "Example", providerType: "openai", baseUrl: "https://example.test",
    hasStoredApiKey: false, isEnabled: true, isLocal: false,
  },
};
const action: PendingToolApproval = {
  conversationId: "chat", assistantMessageId: "message", toolCallId: "call",
  toolId: "web_fetch", riskLevel: "automatic", actionGroup: "escape",
  args: { url: "https://example.test/docs" }, summary: "Fetch", rememberKey: "domain:example.test",
};

test("a separate tool-free request uses the admitted model and accepts only exact decisions", async () => {
  const review = createToolReviewer(turn, new AbortController().signal);
  expect(await review(action)).toBe("APPROVE");
  const [request] = send.mock.calls[0];
  expect(request).toMatchObject({ providerAdmission: turn.providerAdmission, modelId: "model", allowedToolIds: [] });
  expect(request.messages).toHaveLength(2);
  expect(JSON.parse(String(request.messages[1].content))).toEqual({
    request: turn.userContent, tool: action.toolId, arguments: action.args,
  });
  send.mockResolvedValueOnce("APPROVE or DENY");
  expect(await review(action)).toBe("ERROR");
  send.mockRejectedValueOnce(new Error("offline"));
  expect(await review(action)).toBe("ERROR");
});

test("cancelling the turn blocks a late approval", async () => {
  const controller = new AbortController();
  send.mockImplementationOnce(async () => { controller.abort(); return "APPROVE"; });
  expect(await createToolReviewer(turn, controller.signal)(action)).toBe("ERROR");
});
