// A disposable Ubuntu root for the installation tests. Bubblewrap makes the
// caller appear as root, with no capability and no network. The scripts run
// unchanged with the real apt, dpkg, gpgv, useradd and systemd-creds. Only what
// needs a real root or a running systemd is replaced, see `stubs`.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOST = '/host-usr';
const OWNERS_SOURCE = join(import.meta.dir, '../../src-tauri/crates/macro-server/tests/support/owners.c');
const base = [
  '--unshare-all', '--die-with-parent', '--new-session',
  '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin',
  '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
  '--ro-bind', '/usr', HOST, '--proc', '/proc', '--dev', '/dev',
  '--clearenv', '--setenv', 'PATH', '/usr/sbin:/usr/bin:/sbin:/bin', '--setenv', 'LC_ALL', 'C',
  '--chdir', '/',
];

const stubs: Record<string, string> = {
  // Only UID 0 exists here, so remember the wanted owners by inode.
  chown: `#!/bin/bash
echo "chown $*" >>/run/test/calls
recursive=; [ "$1" = -R ] && { recursive=1; shift; }
[ "$1" = -- ] && shift
owner=$1; shift
for path in "$@"; do
  if [ -n "$recursive" ]; then find "$path" -printf '%i\\n'; else real-stat -c %i "$path"; fi |
    while read -r inode; do echo "$owner" >"/run/test/owners/$inode"; done
done
`,
  stat: `#!/bin/bash
[ "$1 $2 $3" = "-c %F:%u:%g:%a --" ] || exit 99
inode=$(real-stat -c %i -- "$4") || exit 1
owner=$(cat "/run/test/owners/$inode" 2>/dev/null || real-stat -c %u:%g -- "$4")
echo "$(real-stat -c %F -- "$4"):$owner:$(real-stat -c %a -- "$4")"
`,
  // The null key keeps the real format without reading the host's secret.
  'systemd-creds': `#!/bin/bash
echo "systemd-creds $*" >>/run/test/calls
[ -e /run/test/fail-creds ] && exit 1
command=$1; shift
[ "$command" = encrypt ] && set -- --with-key=tpm2-absent "$@"
exec real-systemd-creds "$command" "$@" 2>/dev/null
`,
  systemctl: `#!/bin/bash
echo "systemctl $*" >>/run/test/calls
if [ -d /run/test/live ]; then . /run/test/live.sh; fi
space=$(cat /run/test/start-status)
case "$*" in
  "start macro-server-host.service") exit "$(cat /run/test/host-status 2>/dev/null || echo 0)" ;;
  "is-active --quiet macro-server-host.service") [ -e /run/test/host-running ]; exit ;;
esac
case $1 in
  start) exit "$space" ;;
  is-active) [ ! -e /run/test/stopped ] && [ "$space" = 0 ]; exit ;;
  show) echo "$space" ;;
  list-units) cat /run/test/running 2>/dev/null || true ;;
  enable) mkdir -p /etc/systemd/system/multi-user.target.wants /etc/systemd/system/sockets.target.wants
    for unit in "\${@:2}"; do case $unit in
      *.socket) ln -sf "/usr/lib/systemd/system/$unit" "/etc/systemd/system/sockets.target.wants/$unit" ;;
      *) ln -sf /usr/lib/systemd/system/macro-server@.service "/etc/systemd/system/multi-user.target.wants/$unit" ;;
    esac; done ;;
  disable) for unit in "\${@:2}"; do
      rm -f "/etc/systemd/system/multi-user.target.wants/$unit" "/etc/systemd/system/sockets.target.wants/$unit"
    done ;;
esac
`,
  // The association itself is tested in Rust. `on-associate` replaces its command.
  'systemd-run': `#!/bin/bash
echo "systemd-run $*" >>/run/test/calls
. /run/test/on-associate
`,
  // Only used without its options: no other UID exists here.
  setpriv: `#!/bin/bash
echo "setpriv \${*//$'\\n'/ }" >>/run/test/calls
while [ "$1" != -- ]; do shift; done
exec "\${@:2}"
`,
  logger: '#!/bin/sh\necho "logger $*" >>/run/test/calls\n',
  'aa-enabled': '#!/bin/sh\nexit 0\n',
  apparmor_parser: '#!/bin/sh\necho "apparmor_parser $*" >>/run/test/calls\n[ ! -e /run/test/fail-apparmor ]\n',
};

// A systemd and a host that remember what runs, once `Sandbox.live` was called. Each
// file of `live` is an active unit. As the real one, the host starts every space of
// `hosted` and writes its policy again.
const live = `
cd /run/test/live
policies=/var/lib/macro-server/policy
event() { if [ "$(cat /run/test/kill-at 2>/dev/null)" = "$*" ]; then rm /run/test/kill-at; kill -KILL $PPID; exit 1; fi; }
# The parent is a script of the package, and its own parent is dpkg.
if [ "$(cat /run/test/kill-dpkg-at 2>/dev/null)" = "$1" ] && grep -q /var/lib/dpkg "/proc/$PPID/cmdline"; then
  rm /run/test/kill-dpkg-at; kill -KILL "$(awk '/^PPid/ { print $2 }' "/proc/$PPID/status")"; exit 1
fi
case $1 in
  list-units) for unit in *; do [ ! -e "$unit" ] || echo "$unit loaded $(cat "$unit") x"; done ;;
  is-active) [ -e "$3" ]; exit ;;
  stop) [ "$2" != macro-server-host.socket ] || [ ! -e /run/test/on-host-stop ] || bash /run/test/on-host-stop
    rm -f "\${@:2}"; event "$*" ;;
  start) [ "$2" = macro-server-host.service ] || exit 99
    event "$*"
    [ ! -e /run/test/host-status ] || exit "$(cat /run/test/host-status)"
    echo active >macro-server-host.socket; echo active >macro-server-host.service
    for path in /run/test/hosted/*; do
      id=\${path##*/}
      cp "$path" "$policies/$id.json"; rm -f "$policies/.closed-$id"
      [ -e "/run/test/broken-$id" ] || echo active >"macro-server@$id.service"
    done ;;
  daemon-reload | reset-failed) ;;
  *) exit 99 ;;
esac
exit 0
`;

/** Whether this machine can run the tests at all. */
export function sandboxProblem(): string | null {
  if (process.platform !== 'linux') return 'Linux is required';
  if (!existsSync('/etc/os-release') || !/^ID=ubuntu$/m.test(readFileSync('/etc/os-release', 'utf8')) ||
    !/^VERSION_ID="24\.04"$/m.test(readFileSync('/etc/os-release', 'utf8'))) return 'Ubuntu 24.04 is required';
  for (const tool of ['bwrap', 'gpg', 'gpgv', 'readelf', 'systemd-creds', 'systemd-analyze']) {
    if (!Bun.which(tool)) return `${tool} is required`;
  }
  const probe = spawnSync('bwrap', ['--unshare-all', '--uid', '0', '--gid', '0', '--ro-bind', '/', '/', 'true']);
  return probe.status === 0 ? null : 'Bubblewrap cannot create a user namespace';
}

export class Sandbox {
  readonly path = mkdtempSync(join(tmpdir(), 'macro-server-root-'));

  constructor() {
    chmodSync(this.path, 0o755);
    for (const directory of [
      'etc/alternatives', 'etc/macro-server', 'etc/apt/apt.conf.d', 'etc/apparmor.d', 'run/systemd/system', 'run/test/owners', 'tmp', 'input',
      'usr/bin', 'usr/sbin', 'usr/lib/systemd', 'usr/share', 'var/tmp', 'var/lib/dpkg/info', 'var/lib/dpkg/updates',
      'var/lib/apt/lists/partial', 'var/cache/apt/archives/partial', 'var/log/apt',
    ]) mkdirSync(join(this.path, directory), { recursive: true, mode: 0o755 });

    // The package writes in these directories, so link to the host's entries.
    for (const directory of ['bin', 'sbin', 'lib', 'lib/systemd']) {
      for (const name of readdirSync(join('/usr', directory))) {
        if (directory === 'lib' && name === 'systemd') continue;
        if (directory === 'lib/systemd' && name === 'system') continue;
        if (name.startsWith('macro-server') || name in stubs) continue;
        symlinkSync(join(HOST, directory, name), join(this.path, 'usr', directory, name));
      }
    }
    symlinkSync(join(HOST, 'share/dpkg'), join(this.path, 'usr/share/dpkg'));
    if (existsSync('/usr/lib64')) symlinkSync(join(HOST, 'lib64'), join(this.path, 'usr/lib64'));
    for (const [name, content] of Object.entries(stubs)) this.write(`usr/bin/${name}`, content, 0o755);
    symlinkSync(`${HOST}/bin/stat`, join(this.path, 'usr/bin/real-stat'));
    symlinkSync(`${HOST}/bin/systemd-creds`, join(this.path, 'usr/bin/real-systemd-creds'));

    symlinkSync(`${HOST}/bin/mawk`, join(this.path, 'etc/alternatives/awk'));

    this.write('etc/os-release', 'ID=ubuntu\nVERSION_ID="24.04"\n');
    this.write('etc/macro-server/host.json', '{"v":1,"relayOrigin":"https://relay.example","retentionDays":30}\n');
    this.write('etc/nsswitch.conf', 'passwd: files\ngroup: files\nshadow: files\ngshadow: files\n');
    this.write('etc/passwd', 'root:x:0:0:root:/root:/bin/sh\n');
    this.write('etc/group', 'root:x:0:\n');
    this.write('etc/shadow', 'root:*:1::::::\n', 0o600);
    this.write('etc/gshadow', 'root:*::\n', 0o600);
    this.write('etc/apt/apt.conf', 'APT::Sandbox::User "root";\n');
    this.write('var/lib/dpkg/status', ['libc6 2.39', 'libgcc-s1 14', 'libssl3t64 3.0.13', 'apparmor 4.0.1', 'bubblewrap 0.9.0', 'passwd 4.13', 'systemd 255.4']
      .map((entry) => entry.split(' '))
      .map(([name, version]) => `Package: ${name}\nStatus: install ok installed\nMaintainer: Test\nArchitecture: ${debianArchitecture}\nMulti-Arch: foreign\nVersion: ${version}\nDescription: test\n`)
      .join('\n'));
    this.write('run/test/calls', '');
    this.startStatus(69);
  }

  /** Exit status of the simulated service. */
  startStatus(status: number) {
    this.write('run/test/start-status', `${status}\n`);
  }

  /** Run the host and these spaces, given with their policies. */
  live(spaces: Record<string, string>) {
    for (const name of ['live', 'hosted']) mkdirSync(join(this.path, 'run/test', name), { recursive: true });
    this.write('run/test/live.sh', live);
    for (const [id, policy] of Object.entries(spaces)) this.write(`run/test/hosted/${id}`, policy);
    for (const unit of ['macro-server-host.socket', 'macro-server-host.service', ...Object.keys(spaces).map((id) => `macro-server@${id}.service`)]) {
      this.write(`run/test/live/${unit}`, 'active\n');
    }
  }

  write(path: string, content: string | Uint8Array, mode = 0o644) {
    writeFileSync(join(this.path, path), content);
    chmodSync(join(this.path, path), mode);
  }

  read(path: string) {
    return readFileSync(join(this.path, path), 'utf8');
  }

  exists(path: string) {
    return existsSync(join(this.path, path));
  }

  calls(command = '') {
    return this.read('run/test/calls').split('\n').filter((line) => line.startsWith(command) && line);
  }

  run(command: string[], { uid = 0, env = {} as Record<string, string>, input = '' } = {}) {
    const mounts = ['etc', 'run', 'tmp', 'input', 'usr', 'var'].flatMap((name) => ['--bind', join(this.path, name), `/${name}`]);
    const variables = Object.entries(env).flatMap(([name, value]) => ['--setenv', name, value]);
    const result = spawnSync('bwrap', [...base, ...mounts, ...variables, '--uid', `${uid}`, '--gid', `${uid}`, '--', ...command], { encoding: 'utf8', input });
    if (result.error) throw result.error;
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  }

  /** Files of a space and of root have the same owner here, so a test library
   * reports the owners that `chown` recorded, and records those that the host
   * changes. What setup created without `chown` belongs to root. */
  ownersLibrary(): Record<string, string> {
    const library = join(this.path, 'run/test/owners.so');
    const compiled = spawnSync('cc', ['-shared', '-fPIC', '-o', library, OWNERS_SOURCE], { encoding: 'utf8' });
    if (compiled.status !== 0) throw new Error(`cc: ${compiled.error ?? compiled.stderr}`);
    const state = join(this.path, 'var/lib/macro-server');
    const policies = readdirSync(join(state, 'policy')).map((name) => join('policy', name));
    for (const path of ['.', 'policy', 'spaces', ...policies]) {
      const record = `run/test/owners/${statSync(join(state, path)).ino}`;
      if (!this.exists(record)) this.write(record, '0:0\n');
    }
    return { LD_PRELOAD: '/run/test/owners.so', MACRO_SERVER_TEST_OWNERS: '/run/test/owners' };
  }

  /** Run the real server as the account of a space. */
  runAsSpace(command: string[], uid: number, env: Record<string, string>) {
    return this.run(command, { uid, env: { ...env, ...this.ownersLibrary() } });
  }

  remove() {
    rmSync(this.path, { recursive: true, force: true });
  }
}

export const debianArchitecture = process.arch === 'arm64' ? 'arm64' : 'amd64';
