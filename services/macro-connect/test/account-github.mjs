// Preload of the account service in account-check.ts: GitHub is simulated and any
// other outgoing request fails. Two identities, chosen by the file of the check.
import { readFileSync } from 'node:fs';

if (process.env.GITHUB_OAUTH_CLIENT_ID !== 'synthetic') throw new Error('Synthetic configuration required');
globalThis.fetch = async input => {
  switch (String(input)) {
    case 'https://github.com/login/device/code': return Response.json({ device_code: 'synthetic-device', user_code: 'TEST-CODE',
      verification_uri: 'https://github.com/login/device', expires_in: 600, interval: 5 });
    case 'https://github.com/login/oauth/access_token': return Response.json({ access_token: 'synthetic-token', token_type: 'bearer' });
    case 'https://api.github.com/user': return Response.json(JSON.parse(readFileSync(process.env.MACRO_CHECK_IDENTITY, 'utf8')));
    default: throw new Error('External network forbidden');
  }
};
