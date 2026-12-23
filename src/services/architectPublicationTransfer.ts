import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { CONTRACT, LIMITS, canonicalJson, type Wire } from "../../contracts/macro-pilot/v2/macro-server/rules.mjs";
import type { PublicationTransport } from "./architectPublication";
import type { VersionKey } from "./ipc/architectLibrary";

type Port = Omit<PublicationTransport, "stage">;
type Files = { archive: Uint8Array; settings: Uint8Array };
const parts = ["archive", "settings"] as const;

export function hasCapability(t: Port, capability: string) {
  const c = t.capabilities;
  return t.contract.validateMessage(c).valid && c.type === "response" && c.operation === "capabilities.read"
    && c.account_id === t.account_id && c.instance_id === t.instance_id
    && Date.parse(c.result.observed_at) <= t.now() && t.now() < Date.parse(c.result.expires_at)
    && c.result.capabilities.includes(capability);
}

export function publicationRequest(t: Port, operation: string, body: Wire) {
  return { contract: CONTRACT, type: "request", account_id: t.account_id, instance_id: t.instance_id,
    request_id: t.id(), rights_generation: t.rights_generation, operation, body };
}

function descriptor(data: Uint8Array) {
  return { bytes: data.byteLength, sha256: bytesToHex(sha256(data)) };
}

function base64(data: Uint8Array) {
  let binary = "";
  for (let i = 0; i < data.length; i += 8192) binary += String.fromCharCode(...data.subarray(i, i + 8192));
  return btoa(binary);
}

function sameCursors(a: Wire, b: Wire) {
  return parts.every(part => canonicalJson(a[part]) === canonicalJson(b[part]));
}

// Bind to a single authenticated space. The reader supplies the exact, immutable version files.
export function withPublicationTransfer<T extends Port>(port: T, read: (key: VersionKey) => Promise<Files>): T & PublicationTransport {
  return Object.assign(port, {
    stage(this: PublicationTransport, key: VersionKey) {
      return stage(this, key, read);
    },
  });
}

async function stage(t: Port, key: VersionKey, read: (key: VersionKey) => Promise<Files>) {
  const scope = () => [t.relayOrigin, t.account_id, t.instance_id, t.space_id, t.library_id,
    t.device_id, t.session_id, t.rights_generation];
  const initial = scope();
  function checkScope() {
    if (scope().some((value, i) => value !== initial[i]) || !t.permissions.includes("deployments.publish")
      || !hasCapability(t, "macro-server-publication-1")) throw new Error("capability_unavailable");
  }
  async function send(request: Wire): Promise<Wire | null> {
    checkScope();
    if (!t.contract.validateMessage(request).valid) throw new Error("validation_failed");
    let response: Wire;
    try {
      response = await t.exchange(request);
    } catch {
      checkScope();
      return null;
    }
    checkScope();
    if (!t.contract.validateExchange(request, response).valid) throw new Error("invalid_response");
    if (response.type === "error") throw new Error(response.code);
    return response.result;
  }
  checkScope();
  const { target } = t.describe(key);
  const destination = target ? { kind: "update", deployment_id: target.deployment_id, expected_revision: target.revision } : { kind: "new" };
  const source = { library_id: t.library_id, system_id: key.blueprintId, version: key.number };
  const files = await read(key);
  checkScope();
  if (files.archive.length > 512 * 1024 ** 2 || files.settings.length > 1024 ** 2) throw new Error("resource_limit");
  const archive = descriptor(files.archive);
  const settings = descriptor(files.settings);
  const begin = publicationRequest(t, "publication.begin", {
    operation_id: t.id(), source, archive, settings,
    target: destination,
  });
  let result = await send(begin);
  if (!result && hasCapability(t, "macro-server-receipts-1")) {
    result = await send(publicationRequest(t, "operation.read", {
      operation: begin.operation, operation_id: begin.body.operation_id,
    }));
    // operation.read only correlates the operation ID. Validate the original begin as well.
    const { contract, account_id, instance_id, operation, request_id } = begin;
    const response = { contract, account_id, instance_id, operation, request_id, type: "response",
      result: { receipt: result?.receipt, replayed: true } };
    if (result && !t.contract.validateExchange(begin, response).valid) throw new Error("invalid_response");
  }
  if (!result) throw new Error("publication_unavailable");
  const { receipt } = result;
  if (!t.contract.inspectRetry(receipt, begin, t).valid) throw new Error("operation_conflict");
  if (receipt.state !== "applied") throw new Error(receipt.failure ?? "publication_unavailable");
  let transfer = receipt.result;
  const { publication_id } = transfer;
  for (const part of parts) {
    const file = files[part];
    for (let offset = 0; offset < file.length; offset += LIMITS.chunkBytes) {
      const data = file.subarray(offset, offset + LIMITS.chunkBytes);
      const last = { offset, ...descriptor(data) };
      const body = { publication_id, part, ...last, data: base64(data) };
      const chunk = publicationRequest(t, "publication.chunk", body);
      const check = t.contract.inspectChunk(transfer, chunk, t.now());
      if (!check.valid) throw new Error(check.code);
      let next = await send(chunk);
      if (!next) {
        // Only resend if neither durable cursor has moved. Never guess after a second loss.
        next = await send(publicationRequest(t, "publication.status", { publication_id }));
        if (next && next.state === "receiving" && sameCursors(next, transfer)) {
          if (Date.parse(next.expires_at) <= t.now()) throw new Error("transfer_expired");
          next = await send(publicationRequest(t, "publication.chunk", body));
        }
      }
      if (!next) throw new Error("publication_unavailable");
      if (Date.parse(next.expires_at) <= t.now()) throw new Error("transfer_expired");
      const expected = { ...transfer, [part]: { ...transfer[part], next_offset: offset + data.length, last_chunk: last } };
      const complete = parts.every(p => expected[p].next_offset === expected[p].bytes);
      if (next.state !== (complete ? "complete" : "receiving")
        || !sameCursors(next, expected)) throw new Error("integrity_failed");
      transfer = next;
    }
  }
  return { publication_id, archive_sha256: archive.sha256, settings_sha256: settings.sha256 };
}
