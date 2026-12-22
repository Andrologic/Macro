import type { Citation } from "../../types/citation";
import { architectLibrary } from "../ipc/architectLibrary";

export const SYSTEM_ARTIFACT_SOURCE = "macro-system-artifact:";

export type SystemArtifact =
  | { kind: "version" | "archive" | "project"; blueprintId: string; name: string; number: number; note?: string }
  | { kind: "demo"; name: string; number: number; source: string; note?: string; saved?: boolean };

export function readSystemArtifact(citation: Citation): SystemArtifact | undefined {
  if (citation.type !== "document" || !citation.source.startsWith(SYSTEM_ARTIFACT_SOURCE) || !citation.snippet) return;
  try {
    const artifact = JSON.parse(citation.snippet) as SystemArtifact;
    if (!artifact || typeof artifact.name !== "string" || !Number.isSafeInteger(artifact.number) || artifact.number < 1 ||
        (artifact.note !== undefined && typeof artifact.note !== "string")) return;
    if (artifact.kind === "demo") {
      if (import.meta.env.DEV && import.meta.env.VITE_MACRO_DEMO === "1" && typeof artifact.source === "string") return artifact;
    } else if (["version", "archive", "project"].includes(artifact.kind) && typeof artifact.blueprintId === "string") {
      return artifact;
    }
  } catch { /* Ignore unreadable historical receipts. */ }
}

export async function verifySystemArtifact(blueprintId: string, conversationId: string) {
  const draft = await architectLibrary.getDraft(blueprintId);
  if (draft.id !== blueprintId || draft.conversationId !== conversationId) throw new Error("The system is unavailable in this conversation.");
  return draft;
}

/** A portable file name, independent of any path supplied by the assistant. */
export function exportFileName(name: string, number?: number) {
  const printable = [...name].map(char => char.charCodeAt(0) < 32 ? "-" : char).join("");
  const safe = printable.replace(/[<>:"/\\|?*]/g, "-").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "").slice(0, 120) || "Blueprint";
  return number === undefined ? safe : `${safe}-v${number}`;
}
