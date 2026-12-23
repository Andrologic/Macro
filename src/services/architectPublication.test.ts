import { expect, it } from "bun:test";
import { macroServerContract as contract } from "../../contracts/macro-pilot/v2/macro-server/validate.mjs";
import type { Wire } from "../../contracts/macro-pilot/v2/macro-server/rules.mjs";
import capabilities from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-capabilities-personal.json";
import prepare from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/request-publication-prepare-ready.json";
import ready from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-publication-prepare-ready.json";
import confirm from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/request-publication-confirm.json";
import applied from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-publication-confirm.json";
import unknown from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-operation-read-unknown.json";
import { ArchitectPublication, type PublicationJournal, type PublicationTransport } from "./architectPublication";

const { plan } = ready.result;
const key = { blueprintId: plan.source.system_id, number: plan.source.version };
const { actor } = applied.result.receipt;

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
    describe: () => ({ configuration: prepare.body.configuration as ReturnType<PublicationTransport["describe"]>["configuration"],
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
    service, reconnect, calls, invalid, accept, decisions,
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
    expect(await current.receipt(key)).toEqual({ kind: "applied", suspended: false });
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
  expect(await test.reconnect().receipt(key)).toEqual({ kind: "applied", suspended: false });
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
    expect(await test.activate()).toEqual({ kind: "applied", suspended: false });
    expect(test.invalid).toEqual([]);
  });
}
