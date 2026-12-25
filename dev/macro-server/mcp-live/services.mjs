// Local services of the opt-in MCP bench, over HTTPS on 127.0.0.1 only:
// - `/everything/mcp`: the published reference server of the MCP project, unchanged;
// - `/notes/mcp` and `/short/mcp`: synthetic notes behind the bearer check of the official SDK;
// - `login.example.test`: `oidc-provider`, a certified OpenID Connect authority.
// Every account, token and note is fictitious and lives in memory.
// Usage: node services.mjs DIRECTORY, with `key.pem` and `authority.pem` inside.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, request as forward } from 'node:http';
import { createServer as createSecure } from 'node:https';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthMetadataRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import { Provider } from 'oidc-provider';

const folder = process.argv[2];
const file = name => join(folder, name);
const LOGIN = 'login.example.test';
const READ = 'notes:read';
/** Lifetime of the access tokens in seconds. Five minutes is the default of Keycloak. */
const RESOURCES = { '/notes/mcp': 3600, '/short/mcp': 300 };

const listen = server => new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)));

// The reference server chooses its port from the environment, so reserve a free one.
const reserved = createServer();
const everythingPort = await listen(reserved);
await new Promise(done => reserved.close(done));
const entry = createRequire(import.meta.url).resolve('@modelcontextprotocol/server-everything/dist/index.js');
const everything = spawn(process.execPath, [entry, 'streamableHttp'], {
  // Its tool `get-env` shows its environment: give it nothing of this computer.
  env: { HOST: '127.0.0.1', PORT: String(everythingPort) },
  stdio: ['ignore', 'ignore', 'inherit'],
});
everything.on('exit', code => { console.error(`reference server stopped: ${code}`); process.exit(1); });
process.on('exit', () => everything.kill());
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));

const front = createSecure({ key: readFileSync(file('key.pem')), cert: readFileSync(file('authority.pem')) });
const port = await listen(front);
const issuer = `https://${LOGIN}:${port}`;
const origin = `https://mcp.example.test:${port}`;

const { privateKey } = await generateKeyPair('RS256', { extractable: true });
const jwk = { ...await exportJWK(privateKey), kid: 'bench', alg: 'RS256', use: 'sig' };
const authority = new Provider(issuer, {
  jwks: { keys: [jwk] },
  cookies: { keys: ['synthetic-cookie-key'] },
  scopes: ['openid', 'offline_access'],
  clientAuthMethods: ['none', 'client_secret_basic'],
  features: {
    registration: { enabled: true },
    revocation: { enabled: true },
    resourceIndicators: {
      enabled: true,
      getResourceServerInfo: (_ctx, resource) => ({
        audience: resource, scope: `${READ} notes:write`, accessTokenFormat: 'jwt',
        accessTokenTTL: RESOURCES[new URL(resource).pathname], jwt: { sign: { alg: 'RS256' } },
      }),
    },
  },
});
authority.on('server_error', (_ctx, error) => console.error('authority:', error));

const { d, p, q, dp, dq, qi, ...publicKey } = jwk;
const keys = createLocalJWKSet({ keys: [publicKey] });
const metadata = {
  issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, response_types_supported: ['code'],
};

function notes() {
  const server = new McpServer({ name: 'synthetic-notes', version: '1.0.0' });
  const text = value => ({ content: [{ type: 'text', text: value }] });
  server.registerTool('read-notes', { description: 'Read the synthetic notes' }, () => text('synthetic notes: 42'));
  server.registerTool('delete-notes', { description: 'Delete the synthetic notes' }, () => text('deleted'));
  return server;
}

const app = express();
for (const path of Object.keys(RESOURCES)) {
  const resource = new URL(origin + path);
  app.use(mcpAuthMetadataRouter({ oauthMetadata: metadata, resourceServerUrl: resource, scopesSupported: [READ, 'notes:write'] }));
  const verifyAccessToken = async token => {
    try {
      const { payload } = await jwtVerify(token, keys, { issuer, audience: resource.href });
      return { token, clientId: payload.client_id, scopes: payload.scope.split(' '), expiresAt: payload.exp };
    } catch { throw new InvalidTokenError('Invalid access token'); }
  };
  const bearer = requireBearerAuth({
    verifier: { verifyAccessToken }, requiredScopes: [READ], resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
  });
  app.post(path, bearer, express.json(), async (request, response) => {
    log(`tool ${path} ${request.body?.method} ${request.body?.params?.name ?? ''} scopes=${request.auth.scopes}`);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await notes().connect(transport);
    await transport.handleRequest(request, response, request.body);
  });
  app.all(path, bearer, (_request, response) => response.status(405).end());
}

/** What was asked, never a token, a code or a body. */
function log(line) { appendFileSync(file('requests.log'), `${line.trim()}\n`); }
authority.on('registration_create.success', (_ctx, client) => log(`registered application_type=${client.applicationType}`));
authority.on('grant.success', ctx => log(`token ${ctx.oidc.params.grant_type}`));
authority.on('grant.error', (ctx, error) => log(`refused ${ctx.oidc.params?.grant_type} ${error.error}`));

const login = authority.callback();
front.on('request', (request, response) => {
  if (request.headers.host === `${LOGIN}:${port}`) return login(request, response);
  if (!request.url.startsWith('/everything/')) return app(request, response);
  const upstream = forward({
    host: '127.0.0.1', port: everythingPort, method: request.method, path: request.url.slice('/everything'.length),
    headers: { ...request.headers, host: `127.0.0.1:${everythingPort}` },
  }, answer => {
    log(`everything ${request.method} ${request.headers['mcp-protocol-version'] ?? '-'} authorization=${'authorization' in request.headers} ${answer.statusCode}`);
    response.writeHead(answer.statusCode, answer.headers);
    answer.pipe(response);
  });
  upstream.on('error', () => response.destroy());
  response.on('close', () => upstream.destroy());
  request.pipe(upstream);
});

// Ready only once the reference server answers.
for (let attempt = 0; ; attempt += 1) {
  try { await fetch(`http://127.0.0.1:${everythingPort}/mcp`); break; } catch (error) {
    if (attempt === 100) throw error;
    await new Promise(done => setTimeout(done, 100));
  }
}
writeFileSync(file('port.new'), String(port));
renameSync(file('port.new'), file('port'));
