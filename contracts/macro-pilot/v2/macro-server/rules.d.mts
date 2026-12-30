export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Checked<T = object> = ({ valid: true; code: null } & T) | { valid: false; code: string };
/** Objet JSON déjà contrôlé par validateMessage, ou état durable de même forme. */
export type Wire = { [key: string]: any };
export type Plane = 'connect' | 'instance';
export type Principal = 'session' | 'instance';
export interface OperationPolicy { readonly plane: Plane; readonly permission: string | null; readonly capability: string | null; readonly principal: Principal }
export interface SessionActor { kind: 'session'; active: boolean; account_id: string; session_id: string; device_id: string }
export interface InstanceActor { kind: 'instance'; active: boolean; account_id: string; instance_id: string }
type Device = Pick<SessionActor, 'account_id' | 'session_id' | 'device_id'>;

export const CONTRACT: 'macro-server-1';
export const LIMITS: Readonly<Record<'messageBytes' | 'sealedBytes' | 'chunkBytes' | 'offerMs' | 'capabilitiesMs' | 'mandateMs' | 'scheduleEndMs', number>>;
export const SPACE_RIGHTS_EXTENSION: 'macro-server-space-rights-1';
export const DEVICE_RIGHTS_EXTENSION: 'macro-server-device-rights-1';
export function validateDeviceRights(contract: MacroServerContract, request: Wire, reply: unknown, device: Device): Checked<{ rights: Wire }>;
export const OPERATIONS: Readonly<Record<string, OperationPolicy>>;
export function operationPolicy(request: Wire): OperationPolicy;
export function canonicalJson(value: unknown): string;
export function associationTranscript(request: Wire): Uint8Array;
export function sealedAssociatedData(envelope: Wire): Uint8Array;

/** État relu par la cible, jamais tiré du message. */
export interface RunState { account_id: string; instance_id: string; run_id: string; status: 'active' | 'paused' | 'stopping' | 'succeeded' | 'terminated' | 'failed' | 'interrupted' }
export interface PendingRequest {
  run_id: string; request_id: string; thread_ids: readonly string[]; kind: 'question' | 'approval';
  open: boolean; held: boolean; accepts: readonly ('text' | 'decline' | 'accept' | 'refuse')[];
}

/** Autorisation de l'espace, relue dans la base de l'instance. */
export interface SpaceRights {
  relay_origin: string; account_id: string; instance_id: string; space_id: string;
  rights_generation: number; rights_validated_at_ms: number;
}

export interface MacroServerContract {
  validateMessage(message: unknown): Checked;
  validateExchange(request: unknown, response: unknown): Checked;
  validateAssociation(input: { offer: Wire; request: Wire; binding: Wire; now: number; appliedResponse?: Wire }): Checked;
  validateBindings(bindings: Wire[]): Checked;
  authorizeRequest(request: unknown, context: { actor: SessionActor | InstanceActor; binding: Wire; rights: Wire | null; capabilities: readonly string[] }): Checked;
  inspectRetry(stored: Wire | null, request: Wire, actor: Device): Checked<{ action: 'execute' | 'replay' }>;
  inspectChunk(transfer: Wire, request: unknown, now: number): Checked<{ action: 'append' | 'replay' }>;
  inspectConfirmation(request: unknown, state: { plan: Wire; currentRevision: number | null; now: number }): Checked;
  inspectSchedule(request: unknown, state: { scheduleId?: string | null; deployment: Wire | null; mandate: Wire | null; now: number; lastObservedAt: number }): Checked;
  inspectLifecycle(request: unknown, state: { scheduleId?: string | null; deployment: Wire | null; mandate: Wire | null; scheduled: boolean; now: number; lastObservedAt: number }): Checked;
  inspectLaunch(request: unknown, state: { deployment: Wire | null; mandate: Wire | null; occupied: boolean; now: number; lastObservedAt: number }): Checked;
  inspectStop(request: unknown, state: { run: RunState | null }): Checked;
  inspectAnswer(request: unknown, state: { run: RunState | null; pending: PendingRequest | null }): Checked;
  inspectRelaunch(attempts: readonly { request: Wire; response: Wire | null }[]): Checked;
  evaluateDeparture(mandate: Wire, context: { scope: Wire; now: number; lastObservedAt: number }): Checked;
  inspectMandateValidation(request: unknown, state: { authorized: boolean; revoked: boolean; revocationSequence: number }): Checked;
  admitMandateValidation(mandate: Wire, request: unknown, response: unknown, state: { requestStartedAt: number; now: number; appliedThroughSequence: number }): Checked<{ mandate: Wire }>;
  inspectSpaceRightsValidation(request: unknown, state: { authority: boolean; accountActive: boolean; instanceActive: boolean; binding: Wire; rightsGeneration: number; revocationSequence: number }): Checked;
  admitSpaceRightsValidation(space: SpaceRights, request: unknown, response: unknown, state: { relayOrigin: string; requestStartedAt: number; now: number; lastObservedAt: number; appliedThroughSequence: number }): Checked<{ rights_validated_at_ms: number }>;
  validateOpened(envelope: unknown, message: unknown, context: { actor: Device; binding: Wire; deviceEncryptionPublicKey: string; now: number }): Checked;
  offerDigest(offer: Wire): string;
  planDigest(plan: Wire): string;
  configurationDigest(configuration: Wire): string;
  parametersDigest(request: Wire): string;
}
export function createMacroServerContract(dependencies: { shape: (value: unknown) => unknown; sha256Hex: (bytes: Uint8Array) => string }): MacroServerContract;
