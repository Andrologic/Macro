import { composeStartMessage } from "./agsdl/startMessage";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { hasCapability, publicationRequest } from "./architectPublicationTransfer";
import { serverAccess, type ServerAccessPort } from "./macroPilot/serverAccess";
import type { MacroServerContract, Wire } from "../../contracts/macro-pilot/v2/macro-server/rules.mjs";
import type { Binding } from "./operateServerInbox";
import type { VersionKey } from "./ipc/architectLibrary";
import { publicationReservations } from "./launchJournalReservations";
import { ServerDispatch } from "./macroPilot/serverTransport";

type Field = { key: string; type: "boolean" | "number" | "text" };
type Configuration = {
  start_message: string | null;
  inputs: (Field & { value: string | boolean })[];
  connections: { component: string; connection_id: string }[];
};
type Permission = { component: string; capability: string; access: string; destination: string | null;
  subject_sha256: string | null; approval_id: string | null };
type Script = { component: string; command: string };
function approvedScripts(permissions: Permission[], scripts: Script[] = []) {
  const commands = new Map<string, string>();
  for (const permission of permissions) {
    if (permission.capability !== "custom_scripts") continue;
    const match = scripts.find(({ component, command }) => component === permission.component
      && bytesToHex(sha256(utf8ToBytes(command))) === permission.subject_sha256);
    if (!match || !permission.approval_id || commands.has(permission.approval_id)) return null;
    commands.set(permission.approval_id, match.command);
  }
  return commands;
}

export type Review = {
  /** Local preview only. Never copied into the confirmation or its journal. */
  commands: Map<string, string>;
  configuration: Configuration;
  plan_sha256: string;
  plan: {
    plan_id: string; publication_id: string; space_id: string; configuration_sha256: string;
    source: { library_id: string; system_id: string; version: number };
    deployment: { deployment_id: string; base_revision: number | null; next_revision: number };
    models: { component: string; provider: string; provider_id: string | null; model_id: string; destination: string | null }[];
    connections: { component: string; connection_id: string; destination: string; secret_names: string[] }[];
    permissions: Permission[];
    changes: string[];
  };
};
export type PublicationState =
  | { kind: "ready"; review: Review }
  | { kind: "blocked"; blockers: { component: string; code: string; capability: string | null; connection_id: string | null }[] }
  | { kind: "rejected"; code: string }
  | { kind: "pending" | "unknown" | "resend" }
  | { kind: "applied"; suspended: boolean; deploymentId: string; revision: number };

// Bound to one authenticated space. The adapter owns archive transfer and F3 schema compilation.
export interface PublicationTransport {
  contract: MacroServerContract;
  access?: ServerAccessPort;
  server: string;
  relayOrigin: string;
  session_id: string;
  device_id: string;
  permissions: readonly string[];
  account_id: string;
  instance_id: string;
  space_id: string;
  library_id: string;
  rights_generation: number;
  capabilities: Wire;
  now(): number;
  id(): string;
  blueprintId?(deploymentId: string): string | undefined;
  describe(version: VersionKey): {
    scripts?: Script[];
    configuration: Configuration;
    missing: (Field & { label?: string })[];
    requiresMessage: boolean;
    entryPrompt?: string;
    target: { deployment_id: string; revision: number } | null;
  };
  /** Read what `describe` needs before a publication opens. */
  load?(version: VersionKey): Promise<void>;
  stage(version: VersionKey): Promise<{ publication_id: string; archive_sha256: string; settings_sha256: string }>;
  exchange(request: Wire, dispatch?: ServerDispatch): Promise<Wire>;
}

export type Pending = {
  request: Wire;
  version: number;
  actor: { account_id: string; device_id: string; session_id: string };
  receipt: "unverified" | "missing" | "observed";
};
export type PublicationJournal = Map<string, Map<string, Pending>>;

export function publicationScope(t: PublicationTransport) {
  return JSON.stringify([t.relayOrigin, t.account_id, t.instance_id, t.space_id, t.library_id]);
}

export class ArchitectPublication {
  private unresolved: Map<string, Pending>;
  private readonly scope: string;

  constructor(readonly transport: PublicationTransport, journal: PublicationJournal,
    private readonly save?: () => Promise<void>, private readonly active = () => true) {
    this.scope = publicationScope(transport);
    this.unresolved = journal.get(this.scope) ?? new Map();
    journal.set(this.scope, this.unresolved);
  }

  available(capability = "macro-server-publication-1") {
    const t = this.transport;
    if (!this.active() || publicationScope(t) !== this.scope || !t.permissions.includes("deployments.activate")
      || (capability === "macro-server-publication-1" && !t.permissions.includes("deployments.publish"))) return false;
    return hasCapability(t, capability);
  }

  inventoryBinding(): Binding | null {
    const t = this.transport;
    if (!this.active() || publicationScope(t) !== this.scope
      || !t.permissions.includes("server.read") || !t.permissions.includes("deployments.read")
      || !hasCapability(t, "macro-server-inventory-1")) return null;
    return { origin: t.relayOrigin, instance_id: t.instance_id, account_id: t.account_id, space_id: t.space_id,
      session_id: t.session_id, device_id: t.device_id, generation: t.rights_generation };
  }

  connections() {
    const t = this.transport;
    if (!this.available()) return;
    const { relayOrigin, account_id, session_id, device_id, instance_id, space_id, rights_generation } = t;
    const adapter = t.access;
    return serverAccess(adapter, { relayOrigin, account_id, session_id, device_id, instance_id, space_id, rights_generation },
      t.permissions, () => t.capabilities.result, () => this.available() && t.access === adapter
        && t.account_id === account_id && t.instance_id === instance_id && t.space_id === space_id
        && t.relayOrigin === relayOrigin && t.session_id === session_id && t.device_id === device_id
        && t.rights_generation === rights_generation && t.permissions.includes("connections.manage")).mcp;
  }

  private request(operation: string, body: Wire) {
    return publicationRequest(this.transport, operation, body);
  }

  private async send(request: Wire, dispatch?: ServerDispatch) {
    const t = this.transport;
    if (!t.contract.validateMessage(request).valid) throw new Error("validation_failed");
    const response = await (dispatch ? dispatch.delegate(() => t.exchange(request, dispatch)) : t.exchange(request));
    if (!t.contract.validateExchange(request, response).valid) throw new Error("invalid_response");
    return response;
  }

  pendingVersion(key: Pick<VersionKey, "blueprintId">) { return this.unresolved.get(key.blueprintId)?.version; }

  canOpen(key: VersionKey) {
    return this.pendingVersion(key) === undefined ? this.available() : this.available("macro-server-receipts-1");
  }

  async prepare(key: VersionKey, values: Map<string, string>, message = ""): Promise<PublicationState> {
    const t = this.transport;
    if (!this.available() || this.pendingVersion(key) !== undefined) return { kind: "rejected", code: "capability_unavailable" };
    const { configuration, missing, target, requiresMessage, entryPrompt, scripts } = structuredClone(t.describe(key));
    if (requiresMessage) {
      if (!message.trim()) return { kind: "rejected", code: "validation_failed" };
      configuration.start_message = composeStartMessage(entryPrompt, message);
    }
    for (const field of missing) {
      const value = values.get(field.key);
      if (!value || (field.type === "boolean" && !["true", "false"].includes(value))) {
        return { kind: "rejected", code: "validation_failed" };
      }
      configuration.inputs.push({ key: field.key, type: field.type, value: field.type === "boolean" ? value === "true" : value });
    }
    const staged = await t.stage(key);
    if (!this.available()) return { kind: "rejected", code: "capability_unavailable" };
    let keep = false;
    try {
      const response = await this.send(this.request("publication.prepare", { publication_id: staged.publication_id, configuration }));
      if (response.type === "error" && response.retryable) throw new Error("publication_unavailable");
      if (response.type === "error") return { kind: "rejected", code: response.code };
      const { plan, plan_sha256, blockers } = response.result;
      if (response.result.outcome === "blocked") return { kind: "blocked", blockers };
      if (plan.space_id !== t.space_id || plan.source.library_id !== t.library_id || plan.source.system_id !== key.blueprintId
        || plan.source.version !== key.number || plan.usage !== t.capabilities.result.usage
        || plan.version.archive_sha256 !== staged.archive_sha256 || plan.version.settings_sha256 !== staged.settings_sha256
        || plan.deployment.base_revision !== (target?.revision ?? null)
        || (target && plan.deployment.deployment_id !== target.deployment_id)) return { kind: "rejected", code: "plan_changed" };
      const commands = approvedScripts(plan.permissions, scripts);
      if (!commands) return { kind: "rejected", code: "plan_changed" };
      keep = true;
      return { kind: "ready", review: { configuration, plan, plan_sha256, commands } };
    } finally {
      if (!keep) await this.releaseTransfer(staged.publication_id);
    }
  }

  private async releaseTransfer(publication_id: string) {
    try {
      const t = this.transport;
      if (!this.active() || publicationScope(t) !== this.scope || !t.permissions.includes("deployments.publish")
        || !hasCapability(t, "macro-server-publication-1")) return;
      for (const pending of this.unresolved.values()) {
        if (pending.request.body.publication_id === publication_id) return;
      }
      await this.send(this.request("publication.abort", { publication_id, operation_id: this.transport.id() }));
    } catch {
      // A lost connection leaves cleanup to the server's transfer expiry.
    }
  }

  async discard(review: Review) {
    if (this.pendingVersion({ blueprintId: review.plan.source.system_id }) !== undefined) return;
    await this.releaseTransfer(review.plan.publication_id);
  }

  async confirm(key: VersionKey, review: Review, approvals: string[]): Promise<PublicationState> {
    const t = this.transport;
    if (this.pendingVersion(key) !== undefined) return { kind: "unknown" };
    if (!this.available()) return { kind: "rejected", code: "capability_unavailable" };
    const { plan, plan_sha256 } = review;
    const reject = async (code: string): Promise<PublicationState> => {
      await this.discard(review);
      return { kind: "rejected", code };
    };
    const { target, scripts } = t.describe(key);
    const commands = approvedScripts(plan.permissions, scripts);
    if (!commands || commands.size !== review.commands.size
      || [...commands].some(([id, command]) => review.commands.get(id) !== command)) {
      return reject("plan_changed");
    }
    if (plan.source.version !== key.number || plan.source.system_id !== key.blueprintId
      || plan.space_id !== t.space_id || plan.source.library_id !== t.library_id
      || (target && plan.deployment.deployment_id !== target.deployment_id)
      || t.contract.configurationDigest(review.configuration) !== plan.configuration_sha256) {
      return reject("plan_changed");
    }
    const request = this.request("publication.confirm", {
      operation_id: t.id(), publication_id: plan.publication_id, plan_id: plan.plan_id, plan_sha256,
      deployment_id: plan.deployment.deployment_id, expected_revision: plan.deployment.base_revision,
      approvals: [...approvals], confirmation: "activate_deployment",
    });
    const check = t.contract.inspectConfirmation(request, { plan, currentRevision: target?.revision ?? null, now: t.now() });
    if (!check.valid) return reject(check.code);
    const { account_id, session_id, device_id } = t;
    this.unresolved.set(key.blueprintId, { request, version: key.number, receipt: "unverified", actor: { account_id, session_id, device_id } });
    return this.resolveReceipt(key, "confirm");
  }

  async receipt(key: VersionKey): Promise<PublicationState> {
    if (!this.available("macro-server-receipts-1")) return { kind: "unknown" };
    return this.resolveReceipt(key, "read");
  }

  private canResend(original: Pending) {
    const t = this.transport;
    return this.available() && original.actor.device_id === t.device_id && original.actor.session_id === t.session_id
      && original.request.rights_generation === t.rights_generation;
  }

  async resend(key: VersionKey): Promise<PublicationState> {
    const original = this.unresolved.get(key.blueprintId);
    if (original?.receipt !== "missing" || !this.canResend(original)) return { kind: "unknown" };
    original.request = { ...original.request, request_id: this.transport.id() };
    return this.resolveReceipt(key, "resend");
  }

  private async submit(blueprintId: string, original: Pending, first: boolean) {
    const { request } = original;
    const owns = () => this.unresolved.get(blueprintId) === original && original.request === request
      && original.receipt === "unverified";
    const finish = first ? publicationReservations.begin(this.scope, original) : () => {};
    const dispatch = new ServerDispatch(finish, () => owns() && this.canResend(original));
    try {
      if (this.save) await this.save();
      if (dispatch.eligible()) {
        try { return await this.send(request, dispatch); }
        catch (error) { if (!dispatch.unsent) throw error; }
      }
      // Cancelling a resend says nothing about the original delivery.
      if (!first || !owns()) throw new Error("outcome_unknown");
      this.unresolved.delete(blueprintId);
      await this.save?.();
      return null;
    } finally {
      finish();
    }
  }

  private async resolveReceipt(key: VersionKey, action: "confirm" | "resend" | "read"): Promise<PublicationState> {
    const original = this.unresolved.get(key.blueprintId);
    if (!original || publicationReservations.has(original)) return { kind: "unknown" };
    if (original.receipt === "missing") original.receipt = "unverified";
    const { request, version } = original;
    const submit = action !== "read";
    try {
      const response = submit ? await this.submit(key.blueprintId, original, action === "confirm")
        : await this.send(this.request("operation.read", {
          operation: request.operation, operation_id: request.body.operation_id,
        }));
      if (!response) {
        if (!this.active() || publicationScope(this.transport) !== this.scope) return { kind: "unknown" };
        await this.releaseTransfer(request.body.publication_id);
        return { kind: "rejected", code: "capability_unavailable" };
      }
      // Reconnection can replace the operation, and a resend replaces its request.
      if (!this.active() || publicationScope(this.transport) !== this.scope
        || this.unresolved.get(key.blueprintId) !== original || original.request !== request) {
        return { kind: "unknown" };
      }
      if (response.type === "error") {
        // A correlated receipt proves registration, even if an older lookup arrives late.
        if (original.receipt === "observed") return { kind: "unknown" };
        if (!submit && response.code === "not_found" && this.canResend(original)) {
          original.receipt = "missing";
          return { kind: "resend" };
        }
        if (action !== "confirm" || response.retryable || response.code === "operation_conflict") return { kind: "unknown" };
        this.unresolved.delete(key.blueprintId);
        await this.save?.();
        await this.releaseTransfer(request.body.publication_id);
        return { kind: "rejected", code: response.code };
      }
      const { receipt } = response.result;
      // operation.read correlates only the operation ID. Recheck the original mutation too.
      const reply = { ...response, request_id: request.request_id, operation: request.operation, result: { receipt, replayed: true } };
      if (!this.transport.contract.validateExchange(request, reply).valid
        || !this.transport.contract.inspectRetry(receipt, request, original.actor).valid) return { kind: "unknown" };
      original.receipt = "observed";
      if (receipt.state === "pending" || receipt.state === "unknown") {
        await this.save?.();
        return { kind: receipt.state };
      }
      if (receipt.state === "rejected") {
        this.unresolved.delete(key.blueprintId);
        await this.save?.();
        await this.releaseTransfer(request.body.publication_id);
        return { kind: "rejected", code: receipt.failure };
      }
      const deployment = receipt.result.deployment;
      if (deployment.version !== version || receipt.result.mandate.space_id !== this.transport.space_id
        || deployment.run_started !== false
        || (deployment.schedule !== "none" && !(request.body.expected_revision !== null && deployment.schedule === "preserved"))) {
        await this.save?.();
        return { kind: "unknown" };
      }
      this.unresolved.delete(key.blueprintId);
      await this.save?.();
      return { kind: "applied", suspended: deployment.state === "suspended",
        deploymentId: deployment.deployment_id, revision: deployment.revision };
    } catch {
      return { kind: "unknown" };
    }
  }
}
