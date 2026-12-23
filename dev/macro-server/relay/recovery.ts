// Child of the Rust tests that restore a space or replace its instance. The commands
// of the administrator and of the device use the local pipes. They have no route.
import { createHmac, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { associationTranscript, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { TestRelay } from './relay';

type Command =
  | { action: 'confirm'; fragment: string }
  | { action: 'revoke'; instance: string }
  | { action: 'elapse'; ms: number }
  | { action: 'resume' };

// Clock of the relay alone. It stops at the revocation, so that the test chooses
// the exact delay, until it resumes. The clocks of Rust and of TLS stay real.
let revokedAt: number | undefined;
let elapsed = 0;
const relay = new TestRelay({ now: () => revokedAt === undefined ? Date.now() : revokedAt + elapsed });

try {
  const device = relay.openDevice('account-shared');

  /** Returns once the space has checked the proof over HTTPS. */
  async function confirm(link: URLSearchParams): Promise<string> {
    const request: Wire = {
      contract: 'macro-server-1', type: 'request', operation: 'association.confirm',
      request_id: crypto.randomUUID(), account_id: device.account_id,
      body: {
        association_id: link.get('association_id')!, offer_sha256: link.get('offer_sha256')!,
        operation_id: crypto.randomUUID(), device_encryption_public_key: randomBytes(32).toString('base64url'),
      },
    };
    request.body.confirmation_hmac = createHmac('sha256', link.get('secret')!).update(associationTranscript(request)).digest('hex');
    const answer = await relay.confirmThroughSpace(device.session_id, request);
    return answer.result.receipt.instance_id;
  }

  async function run(command: Command): Promise<string> {
    switch (command.action) {
      case 'confirm': return confirm(new URLSearchParams(command.fragment));
      case 'revoke':
        revokedAt = Date.now();
        relay.revokeInstance(command.instance);
        return command.instance;
      case 'elapse':
        if (revokedAt === undefined) throw new Error('nothing was revoked');
        elapsed = command.ms;
        return new Date(revokedAt + elapsed).toISOString();
      case 'resume':
        revokedAt = undefined;
        elapsed = 0;
        return 'resumed';
    }
  }

  console.log(JSON.stringify([relay.origin, relay.certificate]));
  // The end of the pipe stops the relay, even if the test failed.
  for await (const line of createInterface({ input: process.stdin })) {
    console.log(await run(JSON.parse(line)));
  }
} finally {
  await relay.stop();
}
