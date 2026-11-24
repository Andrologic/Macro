import { getArchitectPlan } from "../../services/architectPlanService";
import { SYSTEM_ARTIFACT_SOURCE, verifySystemArtifact, type SystemArtifact } from "../../services/agsdl/conversationArtifacts";
import { architectLibrary } from "../../services/ipc/architectLibrary";
import { useArchitectLibraryStore } from "../useArchitectLibraryStore";
import { agsdlSessionKey, useAgsdlStore, type AgsdlTarget } from "../useAgsdlStore";
import { useCitationsStore } from "../useCitationsStore";
import { AgsdlAuthoringRefusal } from "./tools";

export interface VersionAction {
  toolName: "agsdl_save_version" | "agsdl_download";
  args: Record<string, unknown>;
  conversationId: string;
  assistantMessageId?: string;
  toolCallId?: string;
  isCurrent: () => boolean;
  blueprintId?: string;
  demoTarget?: AgsdlTarget;
}

const demoVersions = new Map<string, Extract<SystemArtifact, { kind: "demo" }>[]>();

export async function runSystemVersionAction(action: VersionAction): Promise<string> {
  const { args, blueprintId, demoTarget, conversationId, assistantMessageId, toolCallId, isCurrent } = action;
  const saving = action.toolName === "agsdl_save_version";
  if (!assistantMessageId || !toolCallId || !isCurrent()) throw new AgsdlAuthoringRefusal("The authoring turn has ended.");
  const note = args.note;
  if (note !== undefined && (typeof note !== "string" || note.length > 4000)) throw new AgsdlAuthoringRefusal("The note must be text of at most 4000 characters.");
  const requestedVersion = args.version;
  if (requestedVersion !== undefined && (typeof requestedVersion !== "number" || !Number.isSafeInteger(requestedVersion) || requestedVersion < 1))
    throw new AgsdlAuthoringRefusal("Specify a positive version number.");
  if (args.format !== undefined && args.format !== "archive" && args.format !== "project")
    throw new AgsdlAuthoringRefusal("Choose archive or project.");
  const format = args.format === "project" ? "project" : "archive";
  let artifact: SystemArtifact;
  if (demoTarget) {
    const plan = await getArchitectPlan(demoTarget.branchName, demoTarget.planId);
    if (!plan?.agsdl || plan.conversationId !== conversationId || !isCurrent()) throw new AgsdlAuthoringRefusal("Select the system in Architect.");
    const versions = demoVersions.get(conversationId) ?? [];
    if (saving) {
      const session = await useAgsdlStore.getState().load(demoTarget);
      if (!isCurrent() || session.status !== "draft" || (args.expected_revision !== "demo-current" && args.expected_revision !== session.version))
        throw new AgsdlAuthoringRefusal("The draft changed. Read the current revision before saving a version.");
      artifact = { kind: "demo", saved: true, number: versions.length + 1, name: plan.label || plan.title, source: session.source, note };
      demoVersions.set(conversationId, [...versions, artifact]);
    } else {
      const version = requestedVersion === undefined ? versions.at(-1) : versions.find(item => item.number === requestedVersion);
      if (!version) throw new AgsdlAuthoringRefusal("Save a version before requesting a download.");
      artifact = { ...version, saved: false };
    }
  } else {
    if (!blueprintId) throw new AgsdlAuthoringRefusal("Select the system in Architect.");
    const draft = await verifySystemArtifact(blueprintId, conversationId);
    if (!isCurrent()) throw new AgsdlAuthoringRefusal("The authoring turn has ended.");
    if (saving) {
      const session = await useAgsdlStore.getState().load({ blueprintId }, true);
      if (!isCurrent() || session.version !== args.expected_revision || draft.archived)
        throw new AgsdlAuthoringRefusal("The draft changed or is read-only. Read it with agsdl_get before saving a version.");
      const versions = await architectLibrary.listVersions(blueprintId);
      const latest = versions.filter(item => item.storageState !== "recovery").sort((a, b) => b.number - a.number)[0];
      if (!session.dirty && latest?.revision === session.persistedRevision)
        throw new AgsdlAuthoringRefusal(`The draft already matches version ${latest.number}.`);
      const preview = session.project && await architectLibrary.validateDraft(blueprintId, session.persistedRevision, session.project.pending);
      if (preview && !preview.projection) throw new AgsdlAuthoringRefusal(
        JSON.stringify({ message: "The draft cannot be frozen yet.", diagnostics: preview.diagnostics.slice(0, 20) }),
      );
      const assertCurrent = () => isCurrent() && useAgsdlStore.getState().sessions[agsdlSessionKey({ blueprintId })]?.version === session.version;
      if (!assertCurrent()) throw new AgsdlAuthoringRefusal("The draft changed. Read its current revision before saving.");
      const version = await useArchitectLibraryStore.getState().saveVersion(blueprintId, note?.trim() || null, isCurrent);
      artifact = { kind: "version", blueprintId, number: version.number, name: draft.name, note };
    } else {
      const versions = await architectLibrary.listVersions(blueprintId);
      const number = requestedVersion ?? Math.max(0, ...versions.filter(item => item.storageState !== "recovery").map(item => item.number));
      const version = versions.find(item => item.number === number);
      if (!version || version.storageState === "recovery") throw new AgsdlAuthoringRefusal("This version is unavailable. Ask which saved version to use or whether to save the draft.");
      if (!isCurrent()) throw new AgsdlAuthoringRefusal("The authoring turn has ended.");
      artifact = { kind: format, blueprintId, number, name: draft.name, note: version.note ?? undefined };
    }
  }

  try {
    await useCitationsStore.getState().addCitationAndPersist({
      type: "document", scope: "context", source: `${SYSTEM_ARTIFACT_SOURCE}${assistantMessageId}/${toolCallId}`,
      title: artifact.name, snippet: JSON.stringify(artifact), messageId: assistantMessageId, conversationId,
    });
  } catch {
    if (saving) return `Version ${artifact.number} WAS saved, but the conversation card could not be stored. Do not save it again.`;
    throw new AgsdlAuthoringRefusal("The download card could not be stored. No file was written.");
  }
  return saving ? `Version ${artifact.number} saved. Macro has added a version card to this reply.`
    : `Version ${artifact.number} is ready. Macro has added a download card to this reply. No file was written.`;
}
