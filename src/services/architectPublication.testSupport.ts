import { createHash } from "node:crypto";
import { macroServerContract as contract } from "../../contracts/macro-pilot/v2/macro-server/validate.mjs";
import readyFixture from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-publication-prepare-ready.json";
import confirmFixture from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/request-publication-confirm.json";
import appliedFixture from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-publication-confirm.json";
import refusedFixture from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-publication-confirm-rejected.json";
import recoveredFixture from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-operation-read-applied.json";
import unknownFixture from "../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-operation-read-unknown.json";

// Bind the contract examples to a known local command, including both digests
// carried by receipts. The wire examples intentionally omit the source text.
export const scripts = [{ component: "agents/rapport", command: "printf 'résumé'  \nprintf 'fin'" }];
export const ready = structuredClone(readyFixture);
const permission = ready.result.plan.permissions.find(item => item.capability === "custom_scripts")!;
permission.component = scripts[0].component;
permission.subject_sha256 = createHash("sha256").update(scripts[0].command).digest("hex");
ready.result.plan_sha256 = contract.planDigest(ready.result.plan);
export const confirm = structuredClone(confirmFixture);
confirm.body.plan_sha256 = ready.result.plan_sha256;
export const applied = structuredClone(appliedFixture);
export const refused = structuredClone(refusedFixture);
export const recovered = structuredClone(recoveredFixture);
export const unknown = structuredClone(unknownFixture);
for (const { result: { receipt } } of [applied, refused, recovered, unknown]) {
  receipt.parameters_sha256 = contract.parametersDigest(confirm);
  if (receipt.result) {
    receipt.result.plan_sha256 = ready.result.plan_sha256;
    receipt.result.mandate.plan_sha256 = ready.result.plan_sha256;
  }
}
