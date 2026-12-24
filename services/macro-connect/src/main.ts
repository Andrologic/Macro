import { ConnectAccountSessions } from './accounts';
import { readConfig } from './config';
import { serveConnect } from './http';
import { Store } from './store';

process.umask(0o077);
try {
  const config = readConfig(process.env);
  const store = new Store(config.database, config);
  const accounts = new ConnectAccountSessions(config.accountOrigin, config.accountCa);
  const server = serveConnect({ ...config, store, accounts, report: failure => console.error(`Unexpected failure: ${failure}`) });
  console.log(`Macro Connect for ${config.origin} listens on ${config.hostname}, port ${server.port}`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await server.stop();
    store.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Macro Connect could not start');
  process.exit(1);
}
