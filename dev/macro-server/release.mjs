#!/usr/bin/env bun
// Offline handoff only. The expected values come from the operator, never from
// the record being checked. See docs/macro-server/distribution.md.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkSources } from './sources.mjs';
import { address, installationDetails, validateRetentionDays, verifyDistribution } from './distribution.mjs';

function origin(option, value, rehearsal) {
  const result = address(option, value);
  const { hostname } = new URL(result);
  const reserved = /(^|\.)(test|example|invalid|localhost|example\.(com|net|org))$/.test(hostname);
  const testHost = reserved || hostname === '127.0.0.1';
  const publicHost = !reserved && !isIP(hostname) && hostname.includes('.') && !/\.(local|internal|lan|home\.arpa)$/.test(hostname);
  if (rehearsal ? !testHost : !publicHost) {
    throw new Error(`${option} needs a ${rehearsal ? 'test' : 'public DNS'} origin.`);
  }
  return result;
}

function recordFor(directory, options, unsigned) {
  const rehearsal = options['test-fingerprint'] !== undefined;
  if (rehearsal === (options['official-fingerprint'] !== undefined)) {
    throw new Error('Select exactly one --test-fingerprint or --official-fingerprint from an independent source.');
  }
  const fingerprint = rehearsal ? options['test-fingerprint'] : options['official-fingerprint'];
  if (rehearsal && (options.sources !== undefined || options['sources-sha256'] !== undefined)) {
    throw new Error('Source evidence is for official releases only.');
  }
  if (!/^[0-9A-F]{40}$/.test(fingerprint)) throw new Error('Invalid fingerprint.');
  const { version, revision } = options;
  if (!/^\d+\.\d+\.\d+(?:~[0-9A-Za-z.]+)?$/.test(version) || !/^[0-9a-f]{40}$/.test(revision)
    || !/^[0-9a-f]{64}$/.test(options['manifest-sha256'])) {
    throw new Error('Provide --version (Debian), --revision (full commit) and --manifest-sha256.');
  }
  const channel = origin('--channel', options.channel, rehearsal);
  const downloads = origin('--downloads', options.downloads, rehearsal);
  const relay = origin('--relay', options.relay, rehearsal);
  if (new URL(channel).hostname === new URL(downloads).hostname) {
    throw new Error('The trust channel needs a different host from the downloads.');
  }
  const from = `${downloads}/${version}`;
  const retentionDays = options['retention-days'];
  if (unsigned) validateRetentionDays(retentionDays);
  const details = unsigned
    ? verifyDistribution({ directory, unsigned })
    : installationDetails({ directory, fingerprint, from, relay, retentionDays });
  if (details.version !== version || details.revision !== revision || details.manifestDigest !== options['manifest-sha256']) {
    throw new Error('Distribution differs from the expected version, revision or manifest.');
  }
  const sources = rehearsal ? undefined : checkSources(options.sources, options['sources-sha256'], details);
  if (unsigned) return details.files;
  const files = details.files.map((file) => ({ ...file, url: `${from}/${file.name}` }));
  return {
    format: 1, purpose: rehearsal ? 'test-only' : 'official-candidate', published: false,
    version, revision, channel, fingerprint, from, relay, retentionDays: Number(retentionDays),
    sources, files, packages: details.packages, command: details.command,
  };
}

try {
  const flags = ['sources', 'sources-sha256', 'record', 'version', 'revision', 'manifest-sha256', 'channel', 'downloads',
    'relay', 'retention-days', 'test-fingerprint', 'official-fingerprint'];
  const { values, positionals, tokens } = parseArgs({
    allowPositionals: true, tokens: true,
    options: Object.fromEntries(flags.map((name) => [name, { type: 'string' }])),
  });
  const [action, path] = positionals;
  if (tokens.filter(({ kind }) => kind === 'option').length !== Object.keys(values).length) {
    throw new Error('Repeated option.');
  }
  const unsigned = action === 'before-signing';
  if (!['before-signing', 'prepare', 'check'].includes(action) || positionals.length !== 2 || (unsigned ? values.record !== undefined : !values.record)) {
    throw new Error('usage: release.mjs before-signing|prepare|check <directory> [--record <external file>] (see docs/macro-server/distribution.md)');
  }
  const directory = realpathSync(path);
  if (unsigned) {
    const files = recordFor(directory, values, true);
    for (const { name, sha256 } of files) console.log(`${sha256}  ${name}`);
    console.log(`${values['test-fingerprint'] ? 'TEST ONLY' : 'Official candidate'}: sign SHA256SUMS and both packages offline. Nothing signed.`);
    process.exit(0);
  }
  const record = resolve(values.record);
  if (realpathSync(dirname(record)) === directory) throw new Error('Keep the record outside the distribution.');
  const expected = JSON.stringify(recordFor(directory, values, false), null, 2) + '\n';
  if (action === 'prepare') {
    writeFileSync(record, expected, { flag: 'wx', mode: 0o600 });
  } else if (!readFileSync(record).equals(Buffer.from(expected))) {
    throw new Error('Release record differs from the signed files or the approved settings.');
  }
  console.log(`${values['test-fingerprint'] ? 'TEST ONLY' : 'Official candidate'} ${values.version}: ${action === 'prepare' ? 'record created' : 'record verified'} offline. Nothing published.`);
} catch (error) {
  console.error(`macro-server release: ${error.message}`);
  process.exitCode = 1;
}
