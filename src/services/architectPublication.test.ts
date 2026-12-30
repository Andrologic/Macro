import { ready, confirm, applied, refused, unknown, scripts } from "./architectPublication.testSupport";
import { expect, it } from "bun:test";
import { createArchitectLaunchStore } from "../stores/useArchitectLaunchStore";
import { database } from "./operateServerInbox.testSupport";
import { interruptedDelivery } from "./macroPilot/serverSession.testSupport";
import { macroServerContract as contract } from "../../contracts/macro-pilot/v2/macro-server/validate.mjs";
import type { Wire } from "../../contracts/macro-pilot/v2/macro-server/rules.mjs";
import capabilities from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-capabilities-personal.json";
import prepare from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/request-publication-prepare-ready.json";
import aborted from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-publication-abort.json";
import { ArchitectPublication, type PublicationJournal, type PublicationTransport } from "./architectPublication";

const { plan } = ready.result;
const key = { blueprintId: plan.source.system_id, number: plan.source.version };
const { actor } = applied.result.receipt;

function abortReply(request: Wire) {
  const response = structuredClone(aborted);
  const { receipt } = response.result;
  receipt.operation_id = request.body.operation_id;
  receipt.parameters_sha256 = contract.parametersDigest(request);
  receipt.result.publication_id = request.body.publication_id;
  return response;
}

async function setup(baseRevision: number | null = null) {
  const prepared = structuredClone(ready);
  const target = baseRevision === null ? null : { deployment_id: plan.deployment.deployment_id, revision: baseRevision };
  if (target) {
    Object.assign(prepared.result.plan.deployment, { base_revision: target.revision, next_revision: target.revision + 1 });
    prepared.result.plan_sha256 = contract.planDigest(prepared.result.plan);
  }
  const calls: Wire[] = [];
  const invalid: Wire[] = [];
  const journal: PublicationJournal = new Map();
  let sequence = 0;
  let stored: Wire | null = null;
  const decisions: string[] = [];
  function accept(request: Wire) {
    const retry = contract.inspectRetry(stored, request, actor);
    if (!retry.valid) throw new Error(retry.code);
    decisions.push(retry.action);
    if (retry.action === "execute") stored = applied.result.receipt;
    const response = { ...applied, request_id: request.request_id,
      result: { receipt: stored, replayed: retry.action === "replay" } };
    if (!contract.validateExchange(request, response).valid) invalid.push(response);
  }
  let respond: (request: Wire) => Promise<Wire> = async () => prepared;
  const transport: PublicationTransport = {
    contract, capabilities, server: "Test", relayOrigin: "https://relay.example", ...actor,
    permissions: ["deployments.publish", "deployments.activate"], rights_generation: 1,
    instance_id: plan.instance_id, library_id: plan.source.library_id, space_id: plan.space_id,
    now: () => Date.parse(plan.prepared_at),
    id: () => ++sequence === 2 ? confirm.body.operation_id : `request-test-${sequence}`,
    describe: () => ({ scripts, configuration: prepare.body.configuration as ReturnType<PublicationTransport["describe"]>["configuration"],
      requiresMessage: false, missing: [], target }),
    stage: async () => ({ publication_id: plan.publication_id, ...plan.version }),
    exchange: async request => {
      calls.push(structuredClone(request));
      const response = { ...await respond(request), request_id: request.request_id };
      if (!contract.validateExchange(request, response).valid) invalid.push(response);
      return response;
    },
  };
  const reconnect = () => new ArchitectPublication({ ...transport }, journal);
  const service = reconnect();
  const result = await service.prepare(key, new Map());
  if (result.kind !== "ready") throw new Error("Expected a plan");
  return {
    service, reconnect, calls, invalid, accept, decisions, transport, review: result.review,
    read: async () => stored ? { ...unknown, result: { receipt: stored } } : missing,
    reply: (handler: typeof respond) => { respond = handler; },
    activate: (approvals = confirm.body.approvals) => service.confirm(key, result.review, approvals),
  };
}

const missing = { contract: unknown.contract, type: "error", account_id: unknown.account_id,
  instance_id: unknown.instance_id, operation: "operation.read", code: "not_found", retryable: false };

for (const state of ["pending", "unknown"] as const) {
  it(`keeps a verified ${state} receipt read-only when an older lookup returns not_found`, async () => {
    const test = await setup();
    test.reply(async () => { throw new Error("offline"); });
    expect(await test.activate()).toEqual({ kind: "unknown" });
    let deliver!: (response: Wire) => void;
    test.reply(() => new Promise(resolve => { deliver = resolve; }));
    const old = test.service.receipt(key);
    const current = test.reconnect();
    test.reply(async () => ({ ...unknown, result: { receipt: { ...unknown.result.receipt, state } } }));
    expect(await current.receipt(key)).toEqual({ kind: state });
    deliver(missing);
    expect(await old).toEqual({ kind: "unknown" });
    expect(await current.resend(key)).toEqual({ kind: "unknown" });
    expect(await test.activate()).toEqual({ kind: "unknown" });
    test.reply(async () => ({ ...unknown, result: { receipt: applied.result.receipt } }));
    expect(await current.receipt(key)).toEqual({ kind: "applied", suspended: false, deploymentId: plan.deployment.deployment_id, revision: 1 });
    expect(test.calls.map(call => call.operation)).toEqual([
      "publication.prepare", "publication.confirm", "operation.read", "operation.read", "operation.read",
    ]);
    expect(test.invalid).toEqual([]);
  });
}

it("replays the exact confirmation once if the original arrives after not_found and both replies are lost", async () => {
  const test = await setup();
  const approvals = [...confirm.body.approvals];
  test.reply(async () => { throw new Error("disconnected"); });
  expect(await test.activate(approvals)).toEqual({ kind: "unknown" });
  approvals.length = 0;
  const current = test.reconnect();
  test.reply(test.read);
  expect(await current.receipt(key)).toEqual({ kind: "resend" });
  const original = test.calls[1];
  test.accept(original);
  test.reply(async request => {
    test.accept(request);
    throw new Error("reply lost");
  });
  expect(await current.resend(key)).toEqual({ kind: "unknown" });
  expect(await current.resend(key)).toEqual({ kind: "unknown" });
  expect(test.calls[3].body).toEqual(original.body);
  expect(test.calls[3].request_id).not.toBe(original.request_id);
  expect(test.decisions).toEqual(["execute", "replay"]);
  test.reply(async () => { throw new Error("lookup interrupted"); });
  expect(await current.receipt(key)).toEqual({ kind: "unknown" });
  expect(await current.resend(key)).toEqual({ kind: "unknown" });
  test.reply(test.read);
  expect(await test.reconnect().receipt(key)).toEqual({ kind: "applied", suspended: false, deploymentId: plan.deployment.deployment_id, revision: 1 });
  expect(test.calls).toHaveLength(6);
  expect(test.invalid).toEqual([]);
});

for (const schedule of ["none", "preserved"]) {
  it(`accepts an updated deployment with schedule ${schedule}`, async () => {
    const test = await setup(1);
    test.reply(async request => {
      const response = structuredClone(applied);
      const { receipt } = response.result;
      receipt.parameters_sha256 = contract.parametersDigest(request);
      receipt.result.plan_sha256 = request.body.plan_sha256;
      receipt.result.mandate.plan_sha256 = request.body.plan_sha256;
      receipt.result.mandate.deployment_revision = 2;
      receipt.result.deployment.revision = 2;
      receipt.result.deployment.schedule = schedule;
      return response;
    });
    expect(await test.activate()).toEqual({ kind: "applied", suspended: false, deploymentId: plan.deployment.deployment_id, revision: 2 });
    expect(test.invalid).toEqual([]);
  });
}

async function durableSetup() {
  const test = await setup();
  const storage = database();
  const transport = { ...test.transport, token: "secret-token", archive: "private-archive" };
  async function restart(change: Partial<PublicationTransport> = {}) {
    const store = createArchitectLaunchStore(storage);
    await store.getState().bindPublication({ ...transport, ...change });
    return store;
  }
  const store = await restart();
  const activate = () => store.getState().publication!.confirm(key, test.review, confirm.body.approvals);
  test.reply(async () => { throw new Error("offline"); });
  return { ...test, storage, store, restart, activate };
}

it("restores only the scoped confirmation in a fresh store and clears it after a verified receipt", async () => {
  const test = await durableSetup();
  test.reply(async request => {
    expect([...test.storage.values.values()][0]).toContain(request.body.operation_id);
    test.accept(request);
    throw new Error("lost reply");
  });
  expect(await test.activate()).toEqual({ kind: "unknown" });
  const persisted = [...test.storage.values.values()][0];
  for (const field of ["secret-token", "private-archive", "configuration", "archive_sha256", "start_message"]) {
    expect(persisted).not.toContain(field);
  }
  for (const change of [{ account_id: "other-account" }, { instance_id: "other-instance" },
    { space_id: "other-space" }, { library_id: "other-library" }, { relayOrigin: "https://other.example" }]) {
    expect((await test.restart(change)).getState().publication!.pendingVersion(key)).toBeUndefined();
  }
  const restarted = (await test.restart({ session_id: "session-new" })).getState();
  expect(restarted.journal).not.toBe(test.store.getState().journal);
  expect(restarted.publication!.pendingVersion(key)).toBe(key.number);
  expect(await restarted.publication!.prepare(key, new Map())).toMatchObject({ kind: "rejected" });
  expect(await restarted.publication!.resend(key)).toEqual({ kind: "unknown" });
  expect(test.calls).toHaveLength(2);
  test.reply(test.read);
  expect(await restarted.publication!.receipt(key)).toEqual({ kind: "applied", suspended: false, deploymentId: plan.deployment.deployment_id, revision: 1 });
  expect((await test.restart()).getState().publication!.pendingVersion(key)).toBeUndefined();
  expect(test.calls.map(call => call.operation)).toEqual(["publication.prepare", "publication.confirm", "operation.read"]);
});

it("requires fresh not_found evidence and explicit resend, and remembers observed receipts across restarts", async () => {
  const test = await durableSetup();
  await test.activate();
  test.reply(test.read);
  expect(await test.store.getState().publication!.receipt(key)).toEqual({ kind: "resend" });
  const service = (await test.restart()).getState().publication!;
  expect(await service.resend(key)).toEqual({ kind: "unknown" });
  expect(await service.receipt(key)).toEqual({ kind: "resend" });
  test.reply(async () => { throw new Error("lost"); });
  expect(await service.resend(key)).toEqual({ kind: "unknown" });
  expect(test.calls[4].body).toEqual(test.calls[1].body);
  expect(test.calls[4].request_id).not.toBe(test.calls[1].request_id);
  test.reply(async () => unknown);
  expect(await service.receipt(key)).toEqual({ kind: "unknown" });
  test.reply(test.read);
  const next = (await test.restart()).getState().publication!;
  expect(await next.receipt(key)).toEqual({ kind: "unknown" });
  expect(await next.resend(key)).toEqual({ kind: "unknown" });
  expect(test.calls.filter(call => call.operation === "publication.confirm")).toHaveLength(2);
});

it("blocks confirmation on a competing CAS and refuses a damaged journal", async () => {
  const test = await durableSetup();
  test.storage.dbCompareAndSwapAppSetting = async ({ key }) => {
    test.storage.values.set(key, "{");
    return { applied: false };
  };
  expect(await test.activate()).toEqual({ kind: "unknown" });
  expect(test.store.getState().publication).toBeNull();
  expect((await test.restart()).getState().publication).toBeNull();
  expect(test.calls).toHaveLength(1);
});

it("withdraws an unsent confirmation before rebinding and allows fresh consent in the new session", async () => {
  const test = await durableSetup();
  const saving = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<void>();
  const write = test.storage.dbCompareAndSwapAppSetting;
  test.storage.dbCompareAndSwapAppSetting = async params => {
    saving.resolve();
    await delayed.promise;
    return write(params);
  };
  const submission = test.activate();
  await saving.promise;
  // Reopening the dialog must not turn a still-local request into a resend.
  test.reply(test.read);
  const whileSaving = await test.store.getState().publication!.receipt(key);
  const session_id = "session-new";
  const rebound = test.store.getState().bindPublication({ ...test.transport, session_id });
  expect(test.store.getState().publication).toBeNull();
  delayed.resolve();
  await rebound;
  expect(whileSaving).toEqual({ kind: "unknown" });
  expect(await submission).toEqual({ kind: "unknown" });
  expect(test.store.getState().publication!.pendingVersion(key)).toBeUndefined();
  const next = (await test.restart({ session_id })).getState().publication!;
  expect(next.pendingVersion(key)).toBeUndefined();
  expect(test.calls).toHaveLength(1);
  test.reply(async () => ready);
  const prepared = await next.prepare(key, new Map());
  if (prepared.kind !== "ready") throw new Error("Expected a new plan");
  test.reply(async request => {
    const response = structuredClone(applied);
    response.result.receipt.actor.session_id = session_id;
    response.result.receipt.operation_id = request.body.operation_id;
    return response;
  });
  expect(await next.confirm(key, prepared.review, confirm.body.approvals)).toMatchObject({ kind: "applied" });
  expect(test.calls.map(call => call.operation)).toEqual(["publication.prepare", "publication.prepare", "publication.confirm"]);
  expect(test.calls[2].body.operation_id).not.toBe(confirm.body.operation_id);
  expect(test.invalid).toEqual([]);
});

for (const at of ["deviceKey", "send"] as const) {
  it(`restores only a possibly dispatched confirmation after disconnect during ${at}`, async () => {
    const test = await durableSetup();
    const delivery = interruptedDelivery(at);
    const service = test.store.getState().publication!;
    service.transport.exchange = delivery.sealed;
    const submission = test.activate();
    await delivery.paused;
    expect([...test.storage.values.values()][0]).toContain(confirm.body.operation_id);
    const session_id = "session-new";
    const rebound = test.store.getState().bindPublication({ ...test.transport, session_id });
    if (at === "send") await rebound;
    else await new Promise(resolve => setTimeout(resolve, 0));
    delivery.disconnect();
    expect(await submission).toEqual({ kind: "unknown" });
    await rebound;
    expect(delivery.sent.map(message => message.operation)).toEqual(at === "send" ? ["publication.confirm"] : []);
    const pending = at === "send" ? key.number : undefined;
    expect(test.store.getState().publication!.pendingVersion(key)).toBe(pending);
    const next = (await test.restart({ session_id })).getState().publication!;
    expect(next.pendingVersion(key)).toBe(pending);
    if (at === "send") {
      test.reply(test.read);
      expect(await next.receipt(key)).toEqual({ kind: "unknown" });
      expect(next.pendingVersion(key)).toBe(key.number);
      expect(test.calls.at(-1)?.body.operation_id).toBe(confirm.body.operation_id);
    }
    expect(test.calls.some(call => call.operation === "publication.abort")).toBe(false);
  });
}

it("rejects a withdrawn confirmation and releases its transfer when rights renew during persistence", async () => {
  const test = await durableSetup();
  const service = test.store.getState().publication!;
  const write = test.storage.dbCompareAndSwapAppSetting;
  test.storage.dbCompareAndSwapAppSetting = async params => {
    if (params.expectedValueJson === null) service.transport.rights_generation++;
    return write(params);
  };
  test.reply(async request => abortReply(request));
  expect(await test.activate()).toEqual({ kind: "rejected", code: "capability_unavailable" });
  expect(service.pendingVersion(key)).toBeUndefined();
  expect((await test.restart()).getState().publication!.pendingVersion(key)).toBeUndefined();
  expect(test.calls.map(call => call.operation)).toEqual(["publication.prepare", "publication.abort"]);
  expect(test.calls[1]).toMatchObject({ rights_generation: 2, body: { publication_id: plan.publication_id } });
  expect(test.invalid).toEqual([]);
});

it("releases an unsent transfer with publish permission alone when the channel fails before delivery", async () => {
  const test = await durableSetup();
  const delivery = interruptedDelivery("deviceKey");
  const service = test.store.getState().publication!;
  const exchange = service.transport.exchange;
  service.transport.exchange = (request, dispatch) => request.operation === "publication.confirm"
    ? delivery.sealed(request, dispatch) : exchange(request);
  test.reply(async request => abortReply(request));
  const submission = test.activate();
  await delivery.paused;
  service.transport.permissions = ["deployments.publish"];
  delivery.disconnect();
  expect(await submission).toEqual({ kind: "rejected", code: "capability_unavailable" });
  expect(delivery.sent).toEqual([]);
  expect(test.calls.map(call => call.operation)).toEqual(["publication.prepare", "publication.abort"]);
  expect(test.invalid).toEqual([]);
  expect((await test.restart()).getState().publication!.pendingVersion(key)).toBeUndefined();
});

it("keeps the original confirmation uncertain when a resend is disconnected before dispatch", async () => {
  const test = await durableSetup();
  await test.activate();
  const service = test.store.getState().publication!;
  test.reply(test.read);
  expect(await service.receipt(key)).toEqual({ kind: "resend" });
  const retry = service.resend(key);
  await test.store.getState().bindPublication(null);
  expect(await retry).toEqual({ kind: "unknown" });
  const next = (await test.restart({ session_id: "session-new" })).getState().publication!;
  expect(await next.receipt(key)).toEqual({ kind: "unknown" });
  expect(next.pendingVersion(key)).toBe(key.number);
  expect(await next.resend(key)).toEqual({ kind: "unknown" });
  expect(await next.confirm(key, test.review, confirm.body.approvals)).toEqual({ kind: "unknown" });
  expect(test.calls.map(call => call.operation)).toEqual(["publication.prepare", "publication.confirm", "operation.read", "operation.read"]);
  expect(test.calls[3].body.operation_id).toBe(test.calls[1].body.operation_id);
});

it("preserves another system's uncertain confirmation when withdrawing an unsent one", async () => {
  const test = await durableSetup();
  await test.activate();
  const before = [...test.storage.values];
  const other = { ...key, blueprintId: "another-system" };
  const review = structuredClone(test.review);
  review.plan.source.system_id = other.blueprintId;
  review.plan_sha256 = contract.planDigest(review.plan);
  const service = test.store.getState().publication!;
  const submission = service.confirm(other, review, confirm.body.approvals);
  expect(service.pendingVersion(other)).toBe(other.number);
  await test.store.getState().bindPublication(null);
  expect(await submission).toEqual({ kind: "unknown" });
  expect([...test.storage.values]).toEqual(before);
  expect(test.calls.map(call => call.operation)).toEqual(["publication.prepare", "publication.confirm"]);
});

it("refuses a script from another agent or changed whitespace before consent", async () => {
  for (const script of [{ ...scripts[0], component: "agents/other" }, { ...scripts[0], command: scripts[0].command + " " }]) {
    const test = await setup();
    const describe = test.transport.describe;
    test.service.transport.describe = version => ({ ...describe(version), scripts: [script] });
    expect(await test.activate()).toEqual({ kind: "rejected", code: "plan_changed" });
    expect(await test.service.prepare(key, new Map())).toEqual({ kind: "rejected", code: "plan_changed" });
    expect(test.calls.some(call => call.operation === "publication.confirm")).toBe(false);
  }
});

it("releases closed and blocked transfers without cancelling a confirmation in doubt", async () => {
  const test = await setup();
  const blocked = (await import("../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-publication-prepare-blocked.json")).default;
  test.reply(async request => request.operation === "publication.prepare" ? blocked : abortReply(request));
  await test.service.discard(test.review);
  expect(test.calls.at(-1)?.body.publication_id).toBe(plan.publication_id);
  expect(await test.service.prepare(key, new Map())).toMatchObject({ kind: "blocked" });
  expect(test.calls.map(call => call.operation)).toEqual([
    "publication.prepare", "publication.abort", "publication.prepare", "publication.abort",
  ]);
  expect(test.invalid).toEqual([]);

  const uncertain = await setup();
  uncertain.reply(async () => { throw new Error("offline"); });
  await uncertain.activate();
  await uncertain.service.discard(uncertain.review);
  expect(uncertain.calls.some(call => call.operation === "publication.abort")).toBe(false);
});

for (const lookup of [false, true]) {
  it(`releases the transfer after a verified rejection from ${lookup ? "operation.read" : "publication.confirm"}`, async () => {
    const test = await durableSetup();
    if (lookup) await test.activate();
    test.reply(async request => {
      if (request.operation === "publication.abort") return abortReply(request);
      return lookup ? { ...unknown, result: { receipt: refused.result.receipt } } : refused;
    });
    const service = test.store.getState().publication!;
    expect(await (lookup ? service.receipt(key) : test.activate())).toEqual({ kind: "rejected", code: "plan_changed" });
    expect(test.calls.at(-1)).toMatchObject({ operation: "publication.abort", body: { publication_id: plan.publication_id } });
    expect(test.invalid).toEqual([]);
    expect((await test.restart()).getState().publication!.pendingVersion(key)).toBeUndefined();
  });
}

it("keeps the first attempt and its transfer when only a resend is refused", async () => {
  const test = await durableSetup();
  const service = test.store.getState().publication!;
  await test.activate();
  test.reply(test.read);
  expect(await service.receipt(key)).toEqual({ kind: "resend" });
  test.reply(async () => ({ ...missing, operation: "publication.confirm", code: "forbidden" }));
  expect(await service.resend(key)).toEqual({ kind: "unknown" });
  expect(test.invalid).toEqual([]);
  expect(test.calls.some(call => call.operation === "publication.abort")).toBe(false);
  expect((await test.restart()).getState().publication!.pendingVersion(key)).toBe(key.number);
});

it("keeps the transfer on a conflicting operation or an unrelated rejection", async () => {
  const unrelated = structuredClone(refused);
  unrelated.result.receipt.actor.device_id = "device-other";
  for (const response of [unrelated, { ...missing, operation: "publication.confirm", code: "operation_conflict" }]) {
    const test = await durableSetup();
    test.reply(async () => response);
    expect(await test.activate()).toEqual({ kind: "unknown" });
    expect(test.invalid).toEqual([]);
    expect(test.calls.map(call => call.operation)).toEqual(["publication.prepare", "publication.confirm"]);
    expect((await test.restart()).getState().publication!.pendingVersion(key)).toBe(key.number);
  }
});

it("releases the staged transfer when a newer revision prevents local confirmation", async () => {
  const test = await setup(1);
  test.reply(async request => abortReply(request));
  const description = test.service.transport.describe(key);
  test.service.transport.describe = () => ({ ...description, target: { deployment_id: plan.deployment.deployment_id, revision: 2 } });
  expect(await test.activate()).toEqual({ kind: "rejected", code: "stale_revision" });
  expect(test.calls.map(call => call.operation)).toEqual(["publication.prepare", "publication.abort"]);
  expect(test.calls[1].body.publication_id).toBe(plan.publication_id);
  expect(test.invalid).toEqual([]);
});

it("releases an expired plan after the server capabilities have been renewed", async () => {
  const test = await setup();
  test.reply(async request => abortReply(request));
  const port = test.service.transport;
  const now = Date.parse(plan.expires_at);
  port.now = () => now;
  port.capabilities = structuredClone(capabilities);
  port.capabilities.result.observed_at = new Date(now).toISOString();
  port.capabilities.result.expires_at = new Date(now + 300_000).toISOString();
  expect(await test.activate()).toEqual({ kind: "rejected", code: "plan_expired" });
  expect(test.calls.map(call => call.operation)).toEqual(["publication.prepare", "publication.abort"]);
});
