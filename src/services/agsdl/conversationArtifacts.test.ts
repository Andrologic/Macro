import { expect, it } from "bun:test";
import type { Citation } from "../../types/citation";
import { selectSystemArtifactMessageIds } from "./conversationArtifacts";

function citation(messageId: string, source: string): Citation {
  return {
    id: source, messageId, source, type: "document", scope: "context",
    conversationId: "chat", title: "Document", timestamp: "2026-01-01",
  };
}

it("shares system card membership across replies and updates it on addition and removal", () => {
  const ordinary = citation("a", "notes.md");
  const first = citation("b", "macro-system-artifact:b/1");
  const second = citation("c", "macro-system-artifact:c/2");
  const initial = [ordinary, first];
  const ids = selectSystemArtifactMessageIds(initial);
  expect(selectSystemArtifactMessageIds(initial)).toBe(ids);
  expect(ids).toEqual(new Set(["b"]));

  const added = [...initial, second];
  expect(selectSystemArtifactMessageIds(added)).toEqual(new Set(["b", "c"]));
  expect(selectSystemArtifactMessageIds(added.filter(item => item !== first))).toEqual(new Set(["c"]));
});
