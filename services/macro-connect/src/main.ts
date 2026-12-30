import { ConnectAccountSessions, HttpsAccountStatus } from './accounts';
import { readConfig } from './config';
import { serveDeletions } from './deletion-socket';
import { serveConnect } from './http';
import { Store } from './store';

process.umask(0o077);
try {
  const config = readConfig(process.env);
  const store = new Store(config.database, config);
  const accounts = new ConnectAccountSessions(config.accountOrigin, config.accountCa);
  const status = config.accountStatus;
  const accountStatus = status && new HttpsAccountStatus(status.origin, status.credential, status.ca);
  const deletions = config.deletionSocket && await serveDeletions(config.deletionSocket, store);
  const server = serveConnect({ ...config, store, accounts, accountStatus, report: failure => console.error(`Unexpected failure: ${failure}`) });
  console.log(`Macro Connect for ${config.origin} listens on ${config.hostname}, port ${server.port}`);
  if (!status) console.log('No account status source: the rights of a space end 24 hours after its association');
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    if (deletions) await deletions.stop(true);
    await server.stop();
    store.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} catch {
  console.error('Macro Connect could not start. Check configuration, database and listeners.');
  process.exit(1);
}
