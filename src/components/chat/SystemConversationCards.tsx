import { useMemo, useState } from "react";
import { open, save } from "../../services/tauriDialog";
import { architectLibrary } from "../../services/ipc/architectLibrary";
import { exportFileName, readSystemArtifact, verifySystemArtifact, type SystemArtifact } from "../../services/agsdl/conversationArtifacts";
import { downloadAgsdlExport } from "../../services/agsdl/exportDocument";
import { useAppStore } from "../../stores/useAppStore";
import { useArchitectLibraryStore } from "../../stores/useArchitectLibraryStore";
import { useCitationsStore } from "../../stores/useCitationsStore";
import { agsdlErrorText } from "../agsdl/errorText";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";

export function SystemConversationCards({ messageId, conversationId }: { messageId: string; conversationId: string }) {
  const citations = useCitationsStore(state => state.citations);
  const cards = useMemo(() => citations.flatMap(citation => {
    if (citation.messageId !== messageId || citation.conversationId !== conversationId) return [];
    const artifact = readSystemArtifact(citation);
    return artifact ? [{ artifact, id: citation.id }] : [];
  }), [citations, conversationId, messageId]);
  return cards.map(({ artifact, id }) => <SystemCard key={id} artifact={artifact} conversationId={conversationId} />);
}

function SystemCard({ artifact, conversationId }: { artifact: SystemArtifact; conversationId: string }) {
  const { t } = useAgsdlTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const version = t("agsdl.library.version", { number: artifact.number });
  const name = exportFileName(artifact.name, artifact.number);
  const isSaved = artifact.kind === "version" || (artifact.kind === "demo" && artifact.saved);
  const filename = artifact.kind === "archive" ? `${name}.agsdl`
    : artifact.kind === "demo" && !artifact.saved ? `${name}.agsdl.json` : artifact.kind === "project" ? name : undefined;

  const act = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (artifact.kind === "demo") {
        if (!artifact.saved) downloadAgsdlExport({ filename: `${name}.agsdl.json`, content: artifact.source });
        return;
      }
      const draft = await verifySystemArtifact(artifact.blueprintId, conversationId);
      const key = { blueprintId: draft.id, number: artifact.number };
      if (artifact.kind === "version") {
        await useArchitectLibraryStore.getState().selectBlueprint(draft.projectId, draft.id, artifact.number);
        useAppStore.getState().setRightPanelOpen(true);
      } else if (artifact.kind === "archive") {
        const destination = await save({ defaultPath: filename, filters: [{ name: "AgSDL", extensions: ["agsdl"] }] });
        if (destination) await architectLibrary.exportArchive(key, destination);
      } else {
        const parent = await open({ directory: true });
        if (parent) await architectLibrary.exportProject({ kind: "version", key }, `${parent}/${name}`);
      }
    } catch (failure) {
      setError(agsdlErrorText(failure, t));
    } finally {
      setBusy(false);
    }
  };

  return <div className="my-2 flex min-w-0 items-start gap-3 rounded-lg border border-border bg-card p-3 text-xs" aria-label={`${artifact.name} · ${version}`}>
    <span className="grid size-8 shrink-0 place-items-center rounded-md bg-primary/10 text-primary" aria-hidden="true">
      <Icon name={isSaved ? "lock" : "download"} size={15} />
    </span>
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 break-words">
          <strong className="text-sm font-semibold">{artifact.name} · {version}</strong>
          {isSaved && <p className="mt-0.5 text-muted-foreground">{t("agsdl.saved")}</p>}
          {filename && <p className="mt-0.5 text-muted-foreground">{filename}</p>}
        </div>
        {!(artifact.kind === "demo" && artifact.saved) && <Button type="button" size="sm" variant={isSaved ? "secondary" : "primary"}
          isLoading={busy} onClick={() => void act()}>{t(isSaved ? "agsdl.graphInteraction.openVersion" : "agsdl.persistence.download")}</Button>}
      </div>
      {isSaved && artifact.note && <p className="!mb-0 !mt-2 whitespace-pre-wrap break-words text-muted-foreground">{artifact.note.trim()}</p>}
      {error && <p className="mt-2 text-red-500" role="alert">{error}</p>}
    </div>
  </div>;
}
