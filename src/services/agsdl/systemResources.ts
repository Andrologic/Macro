import { MAX_AGSDL_BYTES } from "./document";
import { AgsdlUserError } from "./userErrors";
import type { ProjectFileChange, ProjectFileEntry } from "../ipc/architectLibrary";

export const SYSTEM_RESOURCES_DIRECTORY = "resources/";

export async function prepareSystemResources(
  files: readonly File[],
  existing: readonly ProjectFileEntry[],
): Promise<ProjectFileChange[]> {
  const byteSize = files.reduce((total, file) => total + file.size, 0);
  if (byteSize > MAX_AGSDL_BYTES)
    throw new AgsdlUserError("agsdl.library.projectLimit", "Project edits exceed the 1 MiB limit.");

  const names = new Set(existing.map(file => file.path.normalize("NFC").toLowerCase()));
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const changes: ProjectFileChange[] = [];
  for (const file of files) {
    if (!file.name || file.name === "." || file.name === ".." || /[/\\]/.test(file.name))
      throw new AgsdlUserError("agsdl.architect.resources.invalidName", "Invalid resource name.", file.name);
    const path = SYSTEM_RESOURCES_DIRECTORY + file.name;
    const comparison = path.normalize("NFC").toLowerCase();
    if (names.has(comparison))
      throw new AgsdlUserError("agsdl.architect.resources.duplicate", "A resource with that name already exists.", file.name);
    names.add(comparison);
    const bytes = await file.arrayBuffer();
    let text: string;
    try {
      text = decoder.decode(bytes);
      if (text.includes("\0")) throw new Error("Binary resource");
    } catch {
      throw new AgsdlUserError("agsdl.architect.resources.textOnly", "Expected a UTF-8 resource.", file.name);
    }
    changes.push({ kind: "write", path, text, executable: false });
  }
  return changes;
}
