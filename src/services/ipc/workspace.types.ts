import type {
DebugResetProjectReportDto as NativeDebugResetProjectReportDto,
ProjectIconDto as NativeProjectIconDto,
ProjectIconResolutionDto as NativeProjectIconResolutionDto,
ProjectRegistryDiagnosticsDto as NativeProjectRegistryDiagnosticsDto,
ProjectRegistryRepairReportDto as NativeProjectRegistryRepairReportDto,
WorkspaceBootstrapDto as NativeWorkspaceBootstrapDto,
WorkspaceMetadataDto as NativeWorkspaceMetadataDto,
WorkspaceMetadataRecoveryHintDto as NativeWorkspaceMetadataRecoveryHintDto,
WorkspaceMetadataRecoveryReportDto as NativeWorkspaceMetadataRecoveryReportDto,
WorkspaceProjectRegistryReconcileReportDto as NativeWorkspaceProjectRegistryReconcileReportDto,
WorkspaceProjectRegistryReconcileSkippedDto as NativeWorkspaceProjectRegistryReconcileSkippedDto
} from '../../types/generated/ipc';
import type { OmitFields, OptionalFields } from './compatibility.types';

/** workspace IPC contracts and explicit frontend adaptations of generated native bindings. */

import type {
Project,
ProjectGroup,
} from "../../types";

/** Frontend compatibility: preserves adapted fields and omission rules; exposes the existing public view. */
export type ProjectRegistryRepairReportDto = OptionalFields<OmitFields<NativeProjectRegistryRepairReportDto, "project_access_states_updated">, "singleton_groups_migrated">;

/** Frontend compatibility: preserves adapted fields and omission rules. */
export type ProjectRegistryDiagnosticsDto = OmitFields<NativeProjectRegistryDiagnosticsDto,
  | "rawStandaloneProjects"
  | "rawProjectGroups"
  | "sanitizedStandaloneProjects"
  | "sanitizedProjectGroups"
  | "repairReport"
> & {
  rawStandaloneProjects?: Project[];
  rawProjectGroups: ProjectGroup[];
  sanitizedStandaloneProjects?: Project[];
  sanitizedProjectGroups: ProjectGroup[];
  repairReport: ProjectRegistryRepairReportDto;
};

export type WorkspaceMetadataRecoveryHintDto = NativeWorkspaceMetadataRecoveryHintDto;

/** Frontend compatibility: preserves adapted fields and omission rules. */
export type WorkspaceMetadataRecoveryReportDto = OptionalFields<OmitFields<NativeWorkspaceMetadataRecoveryReportDto, "status">, "restoredCommit" | "message"> & {
  status:
    | "none"
    | "restored_from_history"
    | "reconstructed_from_hints"
    | "blocked_dirty"
    | "blocked_conflict";
};

/** Frontend compatibility: preserves adapted fields and omission rules. */
export type WorkspaceProjectRegistryReconcileSkippedDto = OptionalFields<NativeWorkspaceProjectRegistryReconcileSkippedDto, "projectId">;

/** Frontend compatibility: preserves adapted fields and omission rules. */
export type WorkspaceProjectRegistryReconcileReportDto = OmitFields<NativeWorkspaceProjectRegistryReconcileReportDto, "discoveredProjects" | "addedProjects" | "skippedProjects"> & {
  discoveredProjects: Project[];
  addedProjects: Project[];
  skippedProjects: WorkspaceProjectRegistryReconcileSkippedDto[];
};

/** Frontend compatibility: preserves adapted fields and omission rules. */
export type WorkspaceBootstrapDto = OmitFields<NativeWorkspaceBootstrapDto,
  | "standaloneProjects"
  | "projectGroups"
> & {
  standaloneProjects: Project[];
  projectGroups: ProjectGroup[];
};

export type ProjectIconDto = NativeProjectIconDto;

export type ProjectIconResolutionDto = NativeProjectIconResolutionDto;

export type WorkspaceMetadataDto = NativeWorkspaceMetadataDto;

export type DebugResetProjectReportDto = NativeDebugResetProjectReportDto;
