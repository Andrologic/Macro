import type { Citation } from "../../types/citation";
import { architectLibrary } from "../ipc/architectLibrary";

export const SYSTEM_ARTIFACT_SOURCE = "macro-system-artifact:";

const messageIdsByCitations = new WeakMap<readonly Citation[], ReadonlySet<string>>();

export function selectSystemArtifactMessageIds(citations: readonly Citation[]): ReadonlySet<string> {
  const cached = messageIdsByCitations.get(citations);
  if (cached) return cached;

  const ids = new Set<string>();
  for (const citation of citations) {
    if (citation.source.startsWith(SYSTEM_ARTIFACT_SOURCE)) ids.add(citation.messageId);
  }
  messageIdsByCitations.set(citations, ids);
  return ids;
}

export type SystemArtifact =
  | { kind: "version" | "archive" | "project"; blueprintId: string; name: string; number: number; note?: string };

export function readSystemArtifact(citation: Citation): SystemArtifact | undefined {
  if (citation.type !== "document" || !citation.source.startsWith(SYSTEM_ARTIFACT_SOURCE) || !citation.snippet) return;
  try {
    const artifact = JSON.parse(citation.snippet) as SystemArtifact;
    if (!artifact || typeof artifact.name !== "string" || !Number.isSafeInteger(artifact.number) || artifact.number < 1 ||
        (artifact.note !== undefined && typeof artifact.note !== "string")) return;
    if (["version", "archive", "project"].includes(artifact.kind) && typeof artifact.blueprintId === "string") {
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
