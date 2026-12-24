import { spawnSync } from 'node:child_process';

/** Self-signed certificate of one day. The key never reaches the disk. */
export function ephemeralCertificate() {
  const { status, stdout, stderr, error } = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=macro-server-test-relay', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-addext', 'basicConstraints=critical,CA:FALSE', '-keyout', '-', '-out', '-',
  ], { encoding: 'utf8' });
  if (status !== 0) throw new Error(`openssl: ${error?.message ?? stderr}`);
  const block = (label: string) => {
    const found = new RegExp(`-----BEGIN ${label}-----[^]+?-----END ${label}-----\n`).exec(stdout);
    if (!found) throw new Error(`openssl: no ${label}`);
    return found[0];
  };
  return { key: block('PRIVATE KEY'), cert: block('CERTIFICATE') };
}
