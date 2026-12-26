import { describe, expect, it } from "bun:test";

import {
  extractJsonObjectFromModelOutput,
  extractMetadataFromModelOutput,
  getConversationFallbackDescription,
  getConversationFallbackTitle,
} from "./chatMetadataTransforms";

describe("chatMetadataTransforms", () => {
  it("keeps fallback text, whitespace normalization and length limits", () => {
    expect(getConversationFallbackTitle(" \n\t ")).toBe("New Conversation");
    expect(getConversationFallbackDescription(" \n\t ")).toBe("General discussion.");
    expect(getConversationFallbackTitle("  Résumé\n du  projet et des choix importants "))
      .toBe("Résumé du projet et des choix");
    expect(getConversationFallbackDescription("  Résumé\n du  projet "))
      .toBe("Résumé du projet");
    expect(getConversationFallbackTitle("é".repeat(90))).toBe("é".repeat(72));
    expect(getConversationFallbackDescription("é".repeat(200))).toBe("é".repeat(180));
  });

  it("extracts JSON after discarding thinking and surrounding model text", () => {
    expect(extractJsonObjectFromModelOutput(
      '<THINK>{"title":"Discard"}</THINK>\n```json\n{"title":"Été","description":"Projet"}\n```',
    )).toEqual({ title: "Été", description: "Projet" });
    expect(() => extractJsonObjectFromModelOutput("No object")).toThrow("No JSON object found");
    expect(() => extractJsonObjectFromModelOutput("{broken}")).toThrow(SyntaxError);
  });

  it("normalizes generated metadata without changing its language", () => {
    expect(extractMetadataFromModelOutput(JSON.stringify({
      title: "  Réparer\n le  résumé ", description: " Résoudre\t la régression. ",
    }))).toEqual({ title: "Réparer le résumé", description: "Résoudre la régression." });
    expect(extractMetadataFromModelOutput(JSON.stringify({
      title: "é".repeat(90), description: "à".repeat(200),
    }))).toEqual({ title: "é".repeat(72), description: "à".repeat(180) });
  });

  it("rejects missing, non-string and empty metadata values", () => {
    for (const value of [{}, { title: 1, description: "Body" }, { title: "Title", description: null }]) {
      expect(() => extractMetadataFromModelOutput(JSON.stringify(value))).toThrow("Invalid metadata shape");
    }
    for (const value of [{ title: " \n", description: "Body" }, { title: "Title", description: "\t" }]) {
      expect(() => extractMetadataFromModelOutput(JSON.stringify(value))).toThrow("Empty metadata values");
    }
  });
});
