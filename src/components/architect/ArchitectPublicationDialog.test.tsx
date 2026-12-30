import { act } from "react";
import { ready, confirm, applied, refused, recovered, unknown, scripts } from "../../services/architectPublication.testSupport";
import { afterEach, expect, it } from "bun:test";
import { macroServerContract } from "../../../contracts/macro-pilot/v2/macro-server/validate.mjs";
import type { Wire } from "../../../contracts/macro-pilot/v2/macro-server/rules.mjs";
import { initializeI18n } from "../../i18n";
import invited from "../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-capabilities-invited.json";
import available from "../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-capabilities-personal.json";
import absent from "../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-capabilities-without-publication.json";
import prepare from "../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/request-publication-prepare-ready.json";
import blocked from "../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-publication-prepare-blocked.json";
import { describeVersion } from "../../services/architectPublicationTargets";
import { operateSelectionSnapshot } from "../../services/operateWorkspace";
import type { PublicationTransport } from "../../services/architectPublication";
import { useArchitectLaunchStore } from "../../stores/useArchitectLaunchStore";
import ArchitectLaunchDialog from "../operate/ArchitectLaunchDialog";
import { byText, click, createHost, fillField } from "./architectLibrary.testSupport";

const { plan } = ready.result;
const key = { blueprintId: plan.source.system_id, number: plan.source.version };
const store = useArchitectLaunchStore.getState();
let view: ReturnType<typeof createHost> | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
  useArchitectLaunchStore.setState({ ...store, journal: new Map() });
});

function bind(...responses: (Wire | null)[]) {
  const calls: Wire[] = [];
  const ids = [prepare.request_id, confirm.body.operation_id, confirm.request_id, unknown.request_id, recovered.request_id];
  const transport: PublicationTransport = {
    contract: macroServerContract, server: "Test server", capabilities: available,
    relayOrigin: "https://relay.example", ...applied.result.receipt.actor,
    permissions: ["deployments.publish", "deployments.activate"],
    instance_id: plan.instance_id, library_id: plan.source.library_id,
    space_id: plan.space_id, rights_generation: 1, now: () => Date.parse(plan.prepared_at), id: () => ids.shift() ?? crypto.randomUUID(),
    describe: () => ({ scripts, requiresMessage: false, configuration: { start_message: null, inputs: [], connections: prepare.body.configuration.connections },
      missing: describeVersion({ startMessageRequired: false, launchFields: { version: "macro-launch-fields/1", fields: [
        { key: "boutique", label: "Shop name", type: "text", required: true },
        { key: "seuil", label: "Threshold", type: "number", required: true },
      ] } }).missing, target: null }),
    stage: async () => ({ publication_id: plan.publication_id, ...plan.version }),
    exchange: async request => {
      calls.push(request);
      const response = responses.shift();
      if (!response) throw new Error("offline");
      return { ...response, request_id: request.request_id };
    },
  };
  store.bindPublication(transport);
  return { calls, transport };
}

async function open() {
  store.deploy(key, "Catalogue");
  view = createHost();
  await view.render(<ArchitectLaunchDialog initialVersion={key} />);
}
async function requestPlan() {
  await open();
  const inputs = document.querySelectorAll('[role="dialog"] input');
  expect(byText("button", "Prepare plan")?.disabled).toBe(true);
  for (const [index, input] of prepare.body.configuration.inputs.entries()) await fillField(inputs[index], input.value);
  await click(byText("button", "Prepare plan"));
}
async function approve() {
  expect(byText("button", "Confirm deployment")?.disabled).toBe(true);
  await click(document.querySelector('[role="dialog"] input[type=checkbox]'));
  await click(byText("button", "Confirm deployment"));
}

it("refuses an absent or expired publication capability before staging", async () => {
  const { transport, calls } = bind();
  transport.capabilities = absent;
  store.deploy(key, "Catalogue");
  expect(useArchitectLaunchStore.getState().window).toBeNull();
  const service = useArchitectLaunchStore.getState().publication!;
  expect(await service.prepare(key, new Map())).toEqual({ kind: "rejected", code: "capability_unavailable" });
  transport.capabilities = available;
  transport.now = () => Date.parse(available.result.expires_at);
  expect(service.available()).toBe(false);
  expect(calls).toEqual([]);
});

it("shows F3 blockers without offering activation", async () => {
  bind(blocked);
  await requestPlan();
  expect(document.body.textContent).toContain("agents/navigateur · Automate the browser");
  expect(document.body.textContent).toContain("Check its settings or change the component.");
  expect(document.body.textContent).not.toContain("capability_unavailable");
  expect(byText("button", "Confirm deployment")).toBeUndefined();
});

it("requires approval and sends exactly F3 prepare and confirm, with no run or schedule", async () => {
  const { calls } = bind(ready, applied);
  await requestPlan();
  expect(document.querySelector("label pre")?.textContent).toBe(scripts[0].command);
  expect(calls).toEqual([prepare]);
  for (const value of ["Server owner’s provider", "provider-demo", "model-demo", "connection-catalogue",
    "Shop name · Démonstration", "Threshold · 12.5", "agents/rapport", "Write to private files",
    plan.models[0].destination, plan.connections[0].destination, "CATALOGUE_TOKEN"]) {
    expect(document.body.textContent).toContain(value);
  }
  await approve();
  expect(calls).toEqual([prepare, confirm]);
  expect(document.body.textContent).toContain("Deployment confirmed.");
  expect(byText("button", "View in Operate")).toBeUndefined();
});

it("rechecks the original grant before handing a confirmed deployment to Operate", async () => {
  const { calls, transport } = bind(ready, applied);
  transport.capabilities = structuredClone(available);
  transport.capabilities.result.capabilities.push("macro-server-inventory-1");
  transport.permissions = [...transport.permissions, "server.read", "deployments.read"];
  const previous = operateSelectionSnapshot();
  await requestPlan();
  expect(byText("button", "View in Operate")).toBeUndefined();
  await approve();
  const viewAction = byText("button", "View in Operate");
  expect(viewAction).toBeDefined();
  transport.rights_generation++;
  await click(viewAction);
  expect(byText("button", "View in Operate")).toBeUndefined();
  expect(document.querySelector('[role="dialog"] [role="alert"]')).not.toBeNull();
  expect(operateSelectionSnapshot()).toBe(previous);
  expect(calls).toEqual([prepare, confirm]);
});

it("uses local labels for boolean fields and sends only typed values", async () => {
  const { calls, transport } = bind(blocked);
  transport.describe = () => ({ ...describeVersion({ startMessageRequired: false, launchFields: {
    version: "macro-launch-fields/1", fields: [
      { key: "include", label: "Include archived items", type: "boolean", required: true },
      { key: "detail", label: "Optional details", type: "text", required: false },
    ],
  } }), target: null });
  await open();
  const select = document.querySelector<HTMLSelectElement>('[role="dialog"] select')!;
  expect(select.closest("label")?.textContent).toContain("Include archived items");
  expect(document.body.textContent).not.toContain("Optional details");
  expect([...select.options].map(option => option.textContent)).toEqual(["Choose a value", "Yes", "No"]);
  expect(byText("button", "Prepare plan")?.disabled).toBe(true);
  await act(async () => {
    select.value = "false";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click(byText("button", "Prepare plan"));
  expect(calls[0].body.configuration.inputs).toEqual([{ key: "include", type: "boolean", value: false }]);
});

it("distinguishes deployment revisions from the new version and shows changed inputs without inventing old values", async () => {
  const update = structuredClone(ready);
  Object.assign(update.result.plan.deployment, { base_revision: 5, next_revision: 6 });
  Object.assign(update.result.plan, { changes: ["version", "inputs"] });
  update.result.plan_sha256 = macroServerContract.planDigest(update.result.plan);
  const { transport } = bind(update);
  const describe = transport.describe;
  transport.describe = version => ({ ...describe(version), target: { deployment_id: plan.deployment.deployment_id, revision: 5 } });
  await requestPlan();
  expect(document.body.textContent).toContain("Deployment revision 5 → 6");
  expect(document.body.textContent).toContain("Version 3 · Inputs");
  expect(document.body.textContent).toContain("Previous values are unavailable.");
  expect(document.body.textContent).toContain("Shop name · Démonstration");
});

it("shows the refusal code and never claims success", async () => {
  bind(ready, refused);
  await requestPlan();
  await approve();
  expect(document.body.textContent).toContain("plan_changed");
  expect(document.body.textContent).not.toContain("Deployment confirmed.");
});

it("recovers a lost reply across reopening with operation.read only", async () => {
  const { calls } = bind(ready, null, unknown, recovered);
  await requestPlan();
  await approve();
  view!.unmount();
  store.close();
  await open();
  await click(byText("button", "Check receipt"));
  expect(document.body.textContent).toContain("Outcome unknown");
  await click(byText("button", "Check receipt"));
  expect(document.body.textContent).toContain("Deployment confirmed.");
  expect(calls.map(call => call.operation)).toEqual(["publication.prepare", "publication.confirm", "operation.read", "operation.read"]);
});

it("keeps a pending receipt across a capability refresh and rejects an unrelated result", async () => {
  const pending = { ...applied, result: { ...applied.result, receipt: {
    ...applied.result.receipt, state: "pending", completed_at: null, result: null,
  } } };
  const unrelated = structuredClone(recovered);
  unrelated.result.receipt.parameters_sha256 = "a".repeat(64);
  const { transport } = bind(ready, pending, unrelated);
  await requestPlan();
  await approve();
  expect(document.body.textContent).toContain("Waiting for confirmation");
  view!.unmount();
  view = undefined;
  store.bindPublication({ ...transport });
  store.deploy({ ...key, number: 4 }, "Catalogue");
  expect(useArchitectLaunchStore.getState().window?.version).toEqual(key);
  expect(await useArchitectLaunchStore.getState().publication!.receipt(key)).toEqual({ kind: "unknown" });
});

it("refuses confirmation when the capability disappears during review", async () => {
  const { transport, calls } = bind(ready);
  await requestPlan();
  transport.capabilities = absent;
  await approve();
  expect(document.body.textContent).toContain("capability_unavailable");
  expect(calls).toEqual([prepare]);
});

it("keeps receipts by origin and account through disconnects and rechecks the original actor", async () => {
  const { transport } = bind(ready, null, recovered);
  await requestPlan();
  await approve();
  view!.unmount();
  view = undefined;
  store.bindPublication(null);
  for (const change of [{ relayOrigin: "https://other.example" }, { account_id: "other-account" }]) {
    store.bindPublication({ ...transport, ...change });
    expect(useArchitectLaunchStore.getState().publication!.pendingVersion(key)).toBeUndefined();
  }
  store.bindPublication({ ...transport, session_id: "new-session" });
  const service = useArchitectLaunchStore.getState().publication!;
  expect(service.pendingVersion(key)).toBe(key.number);
  expect(await service.receipt(key)).toMatchObject({ kind: "applied" });
});

it("resends only on explicit approval after not_found, keeping the operation ID", async () => {
  const missing: Wire = { ...unknown, type: "error", code: "not_found", retryable: false };
  delete missing.result;
  const { calls } = bind(ready, null, missing, applied);
  await requestPlan();
  await approve();
  await click(byText("button", "Check receipt"));
  expect(calls).toHaveLength(3);
  await click(byText("button", "Resend the same confirmation"));
  expect(calls[3].body).toEqual(confirm.body);
  expect(calls[3].request_id).not.toBe(confirm.request_id);
  expect(document.body.textContent).toContain("Deployment confirmed.");
});

it("keeps a required message while retrying unavailable preparation", async () => {
  const { transport, calls } = bind(null, null, blocked);
  const describe = transport.describe;
  transport.describe = version => ({ ...describe(version), requiresMessage: true, missing: [] });
  await open();
  expect(byText("button", "Prepare plan")?.disabled).toBe(true);
  await fillField(document.querySelector<HTMLInputElement>('[role="dialog"] input')!, "Orders today");
  await click(byText("button", "Prepare plan"));
  expect(document.body.textContent).toContain("Server unavailable");
  await click(byText("button", "Retry"));
  expect(calls.map(call => call.operation)).toEqual(["publication.prepare", "publication.abort", "publication.prepare", "publication.abort"]);
  expect(calls.filter(call => call.operation === "publication.prepare").map(call => call.body.configuration.start_message))
    .toEqual(["Orders today", "Orders today"]);
});

it("does not accept an applied receipt from another device", async () => {
  const other = structuredClone(applied);
  other.result.receipt.actor.device_id = "other-device";
  bind(ready, other);
  await requestPlan();
  await approve();
  expect(document.body.textContent).toContain("Outcome unknown");
});

it("requires both publish and activation rights before staging", () => {
  const { transport } = bind();
  for (const permission of transport.permissions) {
    store.bindPublication({ ...transport, permissions: [permission] });
    store.deploy(key, "Catalogue");
    expect(useArchitectLaunchStore.getState().window).toBeNull();
  }
});

it("keeps a newer uncertain confirmation when the old reply arrives after reconnect", async () => {
  const { transport, calls } = bind(ready, { ...recovered, result: { receipt: refused.result.receipt } }, null, ready, null);
  const first = useArchitectLaunchStore.getState().publication!;
  const values = new Map(prepare.body.configuration.inputs.map(input => [input.key, String(input.value)]));
  const initial = await first.prepare(key, values);
  if (initial.kind !== "ready") throw new Error("Expected a plan");
  const exchange = transport.exchange;
  let deliver!: (reply: Wire) => void;
  transport.exchange = request => new Promise(resolve => {
    calls.push(request);
    deliver = resolve;
  });
  const late = first.confirm(key, initial.review, confirm.body.approvals);
  expect(calls[1]).toEqual(confirm);

  let id = 0;
  store.bindPublication(null);
  store.bindPublication({ ...transport, exchange, id: () => `reconnected-${++id}` });
  const current = useArchitectLaunchStore.getState().publication!;
  expect(await current.receipt(key)).toEqual({ kind: "rejected", code: "plan_changed" });
  const next = await current.prepare(key, values);
  if (next.kind !== "ready") throw new Error("Expected a new plan");
  expect(await current.confirm(key, next.review, confirm.body.approvals)).toEqual({ kind: "unknown" });
  expect(calls[3].operation).toBe("publication.abort");
  expect(calls[5].body.operation_id).not.toBe(confirm.body.operation_id);
  expect(current.pendingVersion(key)).toBe(key.number);

  deliver({ ...refused, request_id: confirm.request_id });
  await late;
  expect(current.pendingVersion(key)).toBe(key.number);
});

it("ignores an earlier attempt's late refusal after an explicit resend", async () => {
  const missing: Wire = { ...unknown, type: "error", code: "not_found", retryable: false };
  delete missing.result;
  const { transport } = bind(ready, missing, null);
  const service = useArchitectLaunchStore.getState().publication!;
  const values = new Map(prepare.body.configuration.inputs.map(input => [input.key, String(input.value)]));
  const initial = await service.prepare(key, values);
  if (initial.kind !== "ready") throw new Error("Expected a plan");
  const exchange = transport.exchange;
  let deliver!: (reply: Wire) => void;
  transport.exchange = () => new Promise(resolve => { deliver = resolve; });
  const late = service.confirm(key, initial.review, confirm.body.approvals);
  transport.exchange = exchange;
  expect(await service.receipt(key)).toEqual({ kind: "resend" });
  expect(await service.resend(key)).toEqual({ kind: "unknown" });
  deliver(refused);
  expect(await late).toEqual({ kind: "unknown" });
  expect(service.pendingVersion(key)).toBe(key.number);
});

it("offers the guest's own MCP authorization for a missing connection without publishing a credential", async () => {
  const missing = { ...blocked, result: { ...blocked.result, blockers: [{
    component: "agents/catalogue", capability: "remote_mcp", connection_id: "catalogue", code: "connection_missing",
  }] } };
  const { transport, calls } = bind(missing);
  const { relayOrigin, account_id, session_id, device_id, instance_id, space_id, rights_generation } = transport;
  transport.permissions = [...transport.permissions, "connections.manage"];
  await initializeI18n();
  transport.capabilities = invited;
  let authorized = false;
  transport.access = {
    scope: { relayOrigin, account_id, session_id, device_id, instance_id, space_id, rights_generation },
    isCurrent: () => true,
    mcp: {
      list: async () => [{ connection_id: "catalogue", destination: "https://catalogue.example/mcp",
        permissions: ["catalogue.read"], binding_sha256: "a".repeat(64), generation: authorized ? 1 : 0,
        state: authorized ? "active" : "reauth_required", pending: false, authentication: "authorization" }],
      connect: async (row, secret) => { expect(row.generation).toBe(0); expect(secret).toBeUndefined(); transport.capabilities = structuredClone(invited); authorized = true; },
      revoke: async () => {},
    },
  };
  await requestPlan();
  await click(byText("button", "HTTP MCP connections · Refresh"));
  await click(byText("button", "Connect"));
  expect(document.body.textContent).toContain("Access active");
  expect(byText("button", "Prepare plan")).toBeDefined();
  expect(byText("button", "Confirm deployment")).toBeUndefined();
  expect(calls).toEqual([prepare, expect.objectContaining({ operation: "publication.abort",
    body: { publication_id: plan.publication_id, operation_id: expect.any(String) } })]);
});

it("shows the frozen entry instruction and appends the deployment message to it", async () => {
  const { calls, transport } = bind(blocked);
  const entryPrompt = "Count the first batch.\nReport all orders.";
  transport.describe = () => ({ ...describeVersion({ startMessageRequired: true, entryPrompt }), target: null });
  await open();
  expect(document.body.textContent).toContain(entryPrompt);
  expect(byText("button", "Prepare plan")?.disabled).toBe(true);
  await fillField(document.querySelector('[role="dialog"] input')!, "Use today's data.");
  await click(byText("button", "Prepare plan"));
  expect(calls[0].body.configuration.start_message).toEqual(entryPrompt + "\n\nUse today's data.");
});
