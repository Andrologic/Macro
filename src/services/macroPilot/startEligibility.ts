import { PilotError } from './protocol';

type StartRejectionCode = 'invalid_reference' | 'unavailable';

// Only the synchronous start eligibility check, before the first effect gate,
// may issue this proof. Ordinary PilotErrors do not prove absence of effects.
export class PilotStartPreflightRejection extends PilotError {
  constructor(code: StartRejectionCode) { super(code); }
}
