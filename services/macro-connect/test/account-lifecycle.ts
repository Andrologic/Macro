// Run only from account-guest.sh. The server and the account service are real.
// The GitHub identities, Desktop storage and device key belong to this isolated VM.
import { readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { keyPair, open, seal } from '../../../dev/macro-server/relay/hpke';
import { HttpsAccountStatus } from '../src/accounts';
import { accountClient } from './account-client';
import { newComputer, startDesktop, until } from './desktop';

const read = (file: string) => readFileSync(file, 'utf8').trim();
if (hostname() !== 'macro-accounts-qa' || read('/run/macro-accounts-qa') !== 'disposable') {
  throw new Error('Run account-lifecycle.sh in a disposable VM');
}
const origin = 'https://pilot.test';
const ca = read('/etc/macro-connect/public-ca.pem');
const { send, signIn, account, accounts } = accountClient(origin, ca);
const status = new HttpsAccountStatus('https://status.test:8444', read('/etc/macro-connect/status-token'), read('/etc/macro-connect/internal-ca.pem'));
const active = async (id: string) => (await status.observe(id)).active;
const person = (id: number) => writeFileSync('/var/lib/macro-accounts/identity', JSON.stringify({ id, login: `synthetic-${id}` }));

function check(label: string, value: unknown) {
  if (!value) throw new Error(`Failed: ${label}`);
  console.log(`ok ${label}`);
}

async function pair() {
  person(1);
  const login = await signIn();
  const { account: owner, device_session } = (await send('GET', '/pilot/v1/me', undefined, login.token)).body;
  check('owner account resolved', owner.account_id === login.device.account_id && device_session.ref.session_id === login.device.session_id);
  const sessions = new Map([[login.token, { account: owner, device_session }]]);
  const desktop = startDesktop(newComputer(origin, { sessions }, login), {
    fetch: (url, init) => fetch(url, { ...init, tls: { ca } } as RequestInit),
    newKey() {
      const pair = keyPair();
      return { public: pair.public, seal: (recipient, associated, message) => seal(pair, recipient, associated, message),
        open: (sender, encapsulated, associated, ciphertext) => open(pair, sender, encapsulated, associated, ciphertext) };
    },
  });
  try {
    await desktop.client.initialize();
    await until(() => desktop.client.getState().status === 'connected', 'account');
    const fragment = read('/root/install.out').match(/#(association_id=[^\s]+)/)?.[1];
    check('one-time link opens in the Desktop client', fragment && await desktop.session.openLink(`${origin}/connect#${fragment}`) === 'opened');
    await until(() => desktop.phase() === 'review', 'offer');
    await desktop.association()!.confirm();
    await until(() => desktop.phase() === 'online', 'installed space', 40_000);
  } finally {
    desktop.stop();
  }
  await account(login, 'session.logout');
  check('logout leaves the account active', await accounts.authenticate(login.token) === null && await active(owner.account_id));
  writeFileSync('/root/owner.id', owner.account_id, { mode: 0o600 });
}

async function remove() {
  person(2);
  const other = await signIn();
  person(1);
  const owner = await signIn();
  const id = read('/root/owner.id');
  check('same owner and separate second account', owner.device.account_id === id && other.device.account_id !== id);
  writeFileSync('/root/other.id', other.device.account_id, { mode: 0o600 });
  const result = await account(owner, 'account.delete', { confirmation: 'delete_cloud_account' });
  check('deletion registered during relay outage', result.status === 401 && !await active(id) && await active(other.device.account_id));
}

switch (process.argv[2]) {
  case 'pair': await pair(); break;
  case 'remove': await remove(); break;
  case 'verify': check('other account remains active', !await active(read('/root/owner.id')) && await active(read('/root/other.id'))); break;
  default: throw new Error('Unexpected test phase');
}
