import type {
DirEntryDto as NativeFsDirEntryDto,
FileContentDto as NativeFsFileContentDto
} from '../../types/generated/ipc';
import type { OptionalFields } from './compatibility.types';

/** filesystem IPC contracts and explicit frontend adaptations of generated native bindings. */

/** Frontend compatibility: preserves adapted fields and omission rules. */
export type FsFileContentDto = OptionalFields<NativeFsFileContentDto, "revision">;

/** Frontend compatibility: preserves adapted fields and omission rules. */
export type FsDirEntryDto = OptionalFields<NativeFsDirEntryDto,
  | "size"
  | "modified"
  | "created"
  | "language"
>;
