import { useRef } from "react";
import type { AgsdlSession } from "../../stores/useAgsdlStore";
import { importSystemResources } from "./architectLibraryActions";

export function canImportResources(session: AgsdlSession | undefined) {
  return session?.status === "draft" && !!session.project && !session.saving && !session.dirty && !session.draftConflict;
}

export function useResourcePicker(guarded: (work: () => Promise<void>) => Promise<void>) {
  const input = useRef<HTMLInputElement>(null);
  const target = useRef<{ blueprintId: string; version: string } | undefined>(undefined);
  return {
    open(blueprintId: string, version: string) {
      target.current = { blueprintId, version };
      input.current?.click();
    },
    input: <input type="file" multiple hidden ref={input} data-testid="architect-resource-input"
      accept="text/*,.txt,.md,.csv,.tsv,.json,.yaml,.yml,.xml,.toml"
      onChange={event => {
        const files = Array.from(event.currentTarget.files ?? []);
        const destination = target.current;
        target.current = undefined;
        event.currentTarget.value = "";
        if (destination && files.length) void guarded(() => importSystemResources(files, destination));
      }} />,
  };
}
