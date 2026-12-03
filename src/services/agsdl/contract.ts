import type { FlowDocumentContract } from "../../types/agsdl";

export const AGSDL_CONTRACT = "agsdl-0.4.0";
export const RUN_INPUT_CONTRACT = "agsdl-prototype-run-input";
const LEGACY_FLOW_CONTRACT = "agsdl-0.3.0";

export type { FlowDocumentContract } from "../../types/agsdl";

export function isFlowDocumentContract(contract: unknown): contract is FlowDocumentContract {
  return contract === LEGACY_FLOW_CONTRACT || uses040Flow(contract);
}

export function uses040Flow(contract: unknown): contract is typeof AGSDL_CONTRACT | typeof RUN_INPUT_CONTRACT {
  return contract === AGSDL_CONTRACT || contract === RUN_INPUT_CONTRACT;
}
