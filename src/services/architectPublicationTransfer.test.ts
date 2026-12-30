import { expect, it, spyOn } from "bun:test";
import { LIMITS, type Wire } from "../../contracts/macro-pilot/v2/macro-server/rules.mjs";
import { macroServerContract as contract } from "../../contracts/macro-pilot/v2/macro-server/validate.mjs";
import capabilities from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-capabilities-personal.json";
import begin from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-publication-begin.json";
import { withPublicationTransfer } from "./architectPublicationTransfer";
import blocked from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-publication-prepare-blocked.json";
import { useArchitectLaunchStore } from "../stores/useArchitectLaunchStore";
import { architectLibrary } from "./ipc/architectLibrary";

const key = { blueprintId: "system-test", number: 2 };
const digest = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

function setup(loss?: "begin" | "before" | "after" | "final" | "unavailable", alter?: (transfer: Wire) => void) {
  const files = {
    archive: new Uint8Array(LIMITS.chunkBytes + 5).fill(255),
    settings: new TextEncoder().encode(JSON.stringify({ label: "é".repeat(50000) })),
  };
  const calls: Wire[] = [];
  const receipt = structuredClone(begin.result.receipt);
  let transfer: Wire;
  let reads = 0;
  const transport = withPublicationTransfer({
    contract, capabilities: structuredClone(capabilities), ...receipt.actor, instance_id: begin.instance_id,
    library_id: "library-test", space_id: "space-test", server: "Test", relayOrigin: "https://relay.example",
    permissions: ["deployments.publish"], rights_generation: 1,
    now: () => Date.parse(receipt.completed_at), id: () => `request-test-${calls.length + 1}`,
    describe: () => ({ configuration: { inputs: [], connections: [], start_message: null },
      missing: [], requiresMessage: false, target: loss === "final" ? null : { deployment_id: "deployment-test", revision: 3 } }),
    async exchange(request: Wire) {
      calls.push(request);
      const { operation, request_id, body } = request;
      const reply = (result: Wire) => ({ ...begin, request_id, operation, result: structuredClone(result) });
      if (operation === "publication.begin") {
        receipt.operation_id = body.operation_id;
        receipt.parameters_sha256 = contract.parametersDigest(request);
        Object.assign(receipt.result.archive, body.archive);
        Object.assign(receipt.result.settings, body.settings);
        transfer = structuredClone(receipt.result);
        if (loss === "begin") throw new Error("offline");
        return reply({ receipt, replayed: false });
      }
      if (operation === "publication.prepare") return reply(blocked.result);
      if (operation === "publication.abort") throw new Error("lost cleanup response");
      if (operation === "operation.read") return reply({ receipt });
      if (operation === "publication.status") {
        alter?.(transfer);
        return reply(transfer);
      }
      if (operation !== "publication.chunk") throw new Error(operation);
      if (loss === "unavailable") return { contract: request.contract, type: "error", request_id, operation,
        account_id: request.account_id, instance_id: request.instance_id, code: "unavailable", retryable: true };
      if (loss === "before" && calls.length === 2) throw new Error("offline");
      const { part, offset, bytes, sha256 } = body;
      const data = files[part as keyof typeof files].subarray(offset, offset + bytes);
      expect(body.data).toBe(Buffer.from(data).toString("base64"));
      expect(sha256).toBe(digest(data));
      expect(offset).toBe(transfer[part].next_offset);
      Object.assign(transfer[part], { next_offset: offset + bytes, last_chunk: { offset, bytes, sha256 } });
      if (transfer.settings.next_offset === files.settings.length) transfer.state = "complete";
      if (loss === "final" && transfer.state === "complete") throw new Error("offline");
      if (loss === "after" && calls.length === 2) throw new Error("offline");
      if (!loss) alter?.(transfer);
      return reply(transfer);
    },
  }, async () => { reads++; return files; });
  return { transport, calls, files, reads: () => reads };
}

for (const loss of [undefined, "begin", "before", "after"] as const) {
  it(`stages both files without activation (loss: ${loss ?? "none"})`, async () => {
    const { transport, calls, files } = setup(loss);
    expect(await transport.stage(key)).toEqual({ publication_id: begin.result.receipt.result.publication_id,
      archive_sha256: digest(files.archive), settings_sha256: digest(files.settings) });
    expect(calls[0].body.target).toEqual({ kind: "update", deployment_id: "deployment-test", expected_revision: 3 });
    expect(calls[0].body.source).toEqual({ library_id: transport.library_id, system_id: key.blueprintId, version: key.number });
    const recovery = loss === "begin" ? ["operation.read"] : loss ? ["publication.chunk", "publication.status"] : [];
    expect(calls.map(c => c.operation)).toEqual(["publication.begin", ...recovery,
      ...Array(loss === "after" ? 3 : 4).fill("publication.chunk")]);
    if (loss === "before") expect(calls[3].body).toEqual(calls[1].body);
  });
}

it("refuses before reading files when publication is unavailable", async () => {
  const { transport, calls, reads } = setup();
  transport.capabilities.result.capabilities = [];
  await expect(transport.stage(key)).rejects.toThrow("capability_unavailable");
  expect(reads()).toBe(0);
  expect(calls).toHaveLength(0);
});

it("rejects a changed settings digest in an archive acknowledgement", async () => {
  const { transport, calls } = setup(undefined, state => { state.settings.sha256 = "0".repeat(64); });
  await expect(transport.stage(key)).rejects.toThrow("integrity_failed");
  expect(calls.map(c => c.operation)).toEqual(["publication.begin", "publication.chunk", "publication.abort"]);
});

it("never skips bytes on a plausible but uncommitted status offset", async () => {
  const { transport, calls } = setup("after", state => {
    state.archive.next_offset--;
    state.archive.last_chunk.bytes--;
  });
  await expect(transport.stage(key)).rejects.toThrow("integrity_failed");
  expect(calls.map(c => c.operation)).toEqual(["publication.begin", "publication.chunk", "publication.status", "publication.abort"]);
});

it("accepts a verified complete status after losing the final settings acknowledgement", async () => {
  const { transport, calls } = setup("final");
  expect((await transport.stage(key)).publication_id).toBe(begin.result.receipt.result.publication_id);
  expect(calls[0].body.target).toEqual({ kind: "new" });
  expect(calls.map(c => c.operation)).toEqual(["publication.begin", ...Array(4).fill("publication.chunk"), "publication.status"]);
});

it("stops when the server aborts the transfer", async () => {
  const { transport, calls } = setup("after", state => { state.state = "aborted"; });
  await expect(transport.stage(key)).rejects.toThrow("integrity_failed");
  expect(calls).toHaveLength(3);
});

it("stops before the next segment if rights change while awaiting an acknowledgement", async () => {
  const { transport, calls } = setup(undefined, () => { transport.rights_generation++; });
  await expect(transport.stage(key)).rejects.toThrow("capability_unavailable");
  expect(calls.map(c => c.operation)).toEqual(["publication.begin", "publication.chunk"]);
});

it("does not resend an uncommitted segment at the exact transfer deadline", async () => {
  const { transport, calls } = setup("before", state => { state.expires_at = begin.result.receipt.completed_at; });
  await expect(transport.stage(key)).rejects.toThrow("transfer_expired");
  expect(calls.map(c => c.operation)).toEqual(["publication.begin", "publication.chunk", "publication.status"]);
});

it("binds the Desktop reader only on demand and keeps local launch available across read failures", async () => {
  const { transport, files, calls } = setup();
  const { stage: injectedStage, ...port } = transport;
  port.permissions.push("deployments.activate");
  const source = {
    key, artifactId: crypto.randomUUID(), settings: new TextDecoder().decode(files.settings),
    archiveSha256: digest(files.archive), settingsSha256: digest(files.settings),
  };
  const metadata = spyOn(architectLibrary, "publicationSource").mockResolvedValue(source);
  const archive = spyOn(architectLibrary, "publicationArchive").mockResolvedValue(files.archive.buffer);
  const store = useArchitectLaunchStore.getState();
  try {
    expect(store.publication).toBeNull();
    store.open(key);
    store.bindPublication(port);
    const service = useArchitectLaunchStore.getState().publication!;
    expect(service.transport.stage).not.toBe(injectedStage);
    expect(metadata).not.toHaveBeenCalled();
    metadata.mockRejectedValueOnce(new Error("/private/path"))
      .mockResolvedValueOnce({ ...source, key: { ...key, number: 1 } });
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(service.prepare(key, new Map())).rejects.toThrow("publication_unavailable");
    }
    expect(archive).not.toHaveBeenCalled();
    metadata.mockResolvedValueOnce({ ...source, settings: source.settings + " " });
    await expect(service.prepare(key, new Map())).rejects.toThrow("integrity_failed");
    archive.mockResolvedValueOnce(new ArrayBuffer(4));
    await expect(service.prepare(key, new Map())).rejects.toThrow("integrity_failed");
    expect(calls).toHaveLength(0);
    expect(await service.prepare(key, new Map())).toEqual({ kind: "blocked", blockers: blocked.result.blockers });
    expect(archive).toHaveBeenCalledWith(key, source.artifactId, source.settingsSha256);
    expect(calls.map(c => c.operation)).toEqual(["publication.begin", ...Array(4).fill("publication.chunk"), "publication.prepare", "publication.abort"]);
    calls.length = 0;
    const pending = service.prepare(key, new Map());
    store.bindPublication(null);
    store.bindPublication(port);
    await expect(pending).rejects.toThrow("capability_unavailable");
    expect(calls).toHaveLength(0);
    expect(useArchitectLaunchStore.getState().window).toEqual({ version: key });
  } finally {
    metadata.mockRestore();
    archive.mockRestore();
    store.bindPublication(null);
    store.close();
  }
});

it("releases a verified transfer on a refused chunk even if cleanup loses its answer", async () => {
  const { transport, calls } = setup("unavailable");
  await expect(transport.stage(key)).rejects.toThrow("unavailable");
  expect(calls.map(c => c.operation)).toEqual(["publication.begin", "publication.chunk", "publication.abort"]);
  expect(calls[2].body.publication_id).toBe(begin.result.receipt.result.publication_id);
});

it("retries the same abandoned upload cleanup before another begin only in its original scope", async () => {
  const { transport, calls } = setup();
  const exchange = transport.exchange;
  let offline = false;
  const attempts: Wire[] = [];
  transport.exchange = async request => {
    attempts.push(request);
    if (request.operation === "publication.chunk") offline = true;
    if (offline) throw new Error("offline");
    return exchange(request);
  };
  await expect(transport.stage(key)).rejects.toThrow("publication_unavailable");
  const abort = attempts.at(-1)!;
  expect(abort.operation).toBe("publication.abort");
  expect(calls.map(c => c.operation)).toEqual(["publication.begin"]);
  offline = false;
  const session = transport.session_id;
  transport.session_id = "session-another";
  attempts.length = 0;
  const aborted = (await import("../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-publication-abort.json")).default;
  transport.exchange = async request => {
    attempts.push(request);
    if (request.operation === "publication.abort") {
      const response = structuredClone(aborted);
      response.request_id = request.request_id;
      const { receipt } = response.result;
      receipt.operation_id = request.body.operation_id;
      receipt.parameters_sha256 = contract.parametersDigest(request);
      receipt.result.publication_id = request.body.publication_id;
      return response;
    }
    throw new Error("offline");
  };
  await expect(transport.stage(key)).rejects.toThrow();
  expect(attempts[0].operation).toBe("publication.begin");
  transport.session_id = session;
  attempts.length = 0;
  await expect(transport.stage(key)).rejects.toThrow();
  expect(attempts[0].operation).toBe("publication.abort");
  expect(attempts[0].body).toEqual(abort.body);
  expect(attempts[1].operation).toBe("publication.begin");
  attempts.length = 0;
  await expect(transport.stage(key)).rejects.toThrow();
  expect(attempts[0].operation).toBe("publication.begin");
});
