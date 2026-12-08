import type { FlowDocumentContract } from "../../types/agsdl";

export const AGSDL_CONTRACT = "agsdl-0.5.0";
export const AGSDL_040_CONTRACT = "agsdl-0.4.0";
const LEGACY_RUN_INPUT_CONTRACT = "agsdl-prototype-run-input";
const LEGACY_FLOW_CONTRACT = "agsdl-0.3.0";

export type { FlowDocumentContract } from "../../types/agsdl";

export function isFlowDocumentContract(contract: unknown): contract is FlowDocumentContract {
  return contract === LEGACY_FLOW_CONTRACT || uses040Flow(contract);
}

export function uses040Flow(contract: unknown): contract is Exclude<FlowDocumentContract, typeof LEGACY_FLOW_CONTRACT> {
  return contract === AGSDL_040_CONTRACT || supportsRunInput(contract);
}

export function supportsRunInput(contract: unknown): contract is typeof AGSDL_CONTRACT | typeof LEGACY_RUN_INPUT_CONTRACT {
  return contract === AGSDL_CONTRACT || contract === LEGACY_RUN_INPUT_CONTRACT;
}

export function defaultAgentHarness(contract: unknown): "argentic" | "codex" {
  return uses040Flow(contract) ? "argentic" : "codex";
}
