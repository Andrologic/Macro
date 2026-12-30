// Child of the Rust test `renew_for_weeks_against_macro_connect`. It runs the real
// service, with synthetic accounts, and obeys one command per line.
import { createInterface } from 'node:readline';
import { createHmac } from 'node:crypto';
import { associationTranscript, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { contract, Harness, id, random } from './support';

const connect = new Harness({ status: true });
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const receive = async () => {
  const { done, value } = await lines.next();
  if (done) throw new Error('test channel closed');
  return value;
};
try {
  console.log(JSON.stringify([connect.origin, connect.certificate]));
  const fragment = new URLSearchParams(await receive());
  const login = connect.accounts.open();
  const { account_id } = login.device;
  connect.status.states.set(account_id, 'active');
  const request: Wire = {
    contract, type: 'request', request_id: id('request'), account_id, operation: 'association.confirm',
    body: { operation_id: id('operation'), association_id: fragment.get('association_id'), offer_sha256: fragment.get('offer_sha256'),
      device_encryption_public_key: random(), confirmation_hmac: '' },
  };
  request.body.confirmation_hmac = createHmac('sha256', fragment.get('secret')!).update(associationTranscript(request)).digest('hex');
  const { body } = await connect.message(login, request);
  if (body.type !== 'response') throw new Error(`association refused: ${body.code}`);
  const { instance_id } = body.result.receipt.result.binding;
  // Desktop goes away. Only `revoke` brings its session back, for one request.
  const session = connect.accounts.sessions.get(login.token)!;
  connect.accounts.sessions.clear();
  connect.accounts.requests.length = 0;

  const commands: Record<string, (value: string) => unknown> = {
    advance: value => { connect.skew += Number(value); },
    restart: () => connect.restart(),
    source: value => { connect.status.override = value === 'down' ? () => new Response(null, { status: 503 }) : null; },
    account: value => { connect.status.states.set(account_id, value as 'active' | 'inactive'); },
    /** Requests of any device, then questions about the account. */
    counts: () => [connect.accounts.requests.length, connect.status.questions.length],
    async revoke(value) {
      const [mandate_id, deployment_id] = value.split(' ');
      session.device_session.expires_at = new Date(connect.now() + 60_000).toISOString();
      connect.accounts.sessions.set(login.token, session);
      const answer = await connect.message(login, { contract, type: 'request', request_id: id('request'), account_id, instance_id,
        operation: 'mandate.revoke', rights_generation: 1, body: { operation_id: id('operation'), mandate_id, mandate_revision: 1, deployment_id } });
      connect.accounts.sessions.clear();
      return answer.body.result.receipt.state;
    },
  };
  for (let line = await receive(); line !== 'end'; line = await receive()) {
    const [name, ...rest] = line.split(' ');
    console.log(JSON.stringify((await commands[name](rest.join(' '))) ?? null));
  }
  if (connect.failures.length) throw new Error(connect.failures.join());
} finally { await connect.stop(); }
process.exit(0);
