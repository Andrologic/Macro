import { afterEach, beforeEach, expect, it, mock } from 'bun:test';
import { createInstance } from 'i18next';
import type { ReactElement } from 'react';
import { act } from 'react';
import { I18nextProvider } from 'react-i18next';
import confirmation from '../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-association-confirm.json';
import offer from '../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-association-read.json';
import fr from '../../../i18n/locales/fr.json';
import { keyCheck, writeDeviceCode, writeServerCode, type DeviceCode } from '../../../services/macroPilot/serverAccessCodes';
import type { ServerAssociation } from '../../../services/macroPilot/serverAssociation';
import type { DeviceAccess, DeviceOutcome, DeviceRow, ServerDevices } from '../../../services/macroPilot/serverDevices';
import { useMacroServerStore } from '../../../stores/useMacroServerStore';
import { useServerDevicesStore } from '../../../stores/useServerDevicesStore';
import { byText, click, createHost, fillField } from '../../architect/architectLibrary.testSupport';
import { ServerDevicesSection } from './ServerDevicesSection';
import { ServerPairingSection } from './ServerPairingSection';

const i18n = createInstance();
const text = fr.settings.serverDevices;
let host: ReturnType<typeof createHost>;
const render = (element: ReactElement) => host.render(<I18nextProvider i18n={i18n}>{element}</I18nextProvider>);
const shown = () => host.host.textContent ?? '';

beforeEach(async () => {
  await i18n.init({ lng: 'fr', resources: { fr: { translation: fr } } });
  host = createHost();
});
afterEach(() => {
  host.unmount();
  useMacroServerStore.setState({ association: null, operate: null, session: null });
  useServerDevicesStore.setState({ devices: null, joining: null });
});

function association(phase: string) {
  let state = { phase };
  const listeners = new Set<() => void>();
  return {
    service: { snapshot: () => state, subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); } } as unknown as ServerAssociation,
    set: (next: string) => act(async () => { state = { phase: next }; for (const listener of listeners) listener(); }),
  };
}
const { binding } = confirmation.result.receipt.result;
const { machine_id, label, platform, architecture } = offer.result.offer.machine;
const holder = { relay_origin: 'https://relay.example', account_id: binding.account_id, session_id: 'session-laptop-2', device_id: 'device-laptop-2' };
const device: DeviceCode = { ...holder, label: 'Portable', public_key: Buffer.alloc(32, 5).toString('base64url') };
const answer = writeServerCode({ ...holder, binding, machine: { machine_id, label, platform, architecture } });

it('hands the private link over once and leaves no trace of it on screen', async () => {
  const openLink = mock(async (_: string): Promise<'opened' | 'invalid_link'> => 'invalid_link');
  await render(<ServerPairingSection />);
  expect(shown()).toBe('');
  await act(async () => useMacroServerStore.setState({ session: { openLink, dismiss: () => {}, forget: async () => {} } }));
  await click(byText('button', text.start));
  const field = host.host.querySelector('input')!;
  expect(field.type).toBe('password');
  const link = 'https://relay.example/#secret=synthetic';
  await fillField(field, link);
  await click(byText('button', fr.common.continue));
  expect(openLink).toHaveBeenCalledWith(link);
  expect(field.value).toBe('');
  expect(shown()).toContain(text.problem.invalid_link);
  expect(host.host.innerHTML).not.toContain('synthetic');
});

it('clears a link from another relay and lets the user paste a replacement', async () => {
  const openLink = mock(async (): Promise<'relay_mismatch'> => 'relay_mismatch');
  useMacroServerStore.setState({ session: { openLink, dismiss: () => {}, forget: async () => {} } });
  await render(<ServerPairingSection />);
  await click(byText('button', text.start));
  const field = host.host.querySelector('input')!;
  await fillField(field, 'https://other.example/#secret=synthetic');
  await click(byText('button', fr.common.continue));
  expect(shown()).toContain(text.problem.relay_mismatch);
  expect(field.value).toBe('');
  await click(byText('button', text.otherLink));
  expect(shown()).not.toContain(text.problem.relay_mismatch);
  expect(openLink).toHaveBeenCalledTimes(1);
});

it('offers another link after a refusal, but not while a server is in use', async () => {
  const refused = association('expired');
  const dismiss = mock(() => useMacroServerStore.setState({ association: null }));
  const forget = mock(async () => {});
  useMacroServerStore.setState({ association: refused.service, session: { openLink: async () => 'opened', dismiss, forget } });
  await render(<ServerPairingSection />);
  await click(byText('button', text.otherLink));
  expect(dismiss).toHaveBeenCalledTimes(1);
  expect(forget).not.toHaveBeenCalled();
  expect(host.host.querySelector('input')?.type).toBe('password');
  await act(async () => useMacroServerStore.setState({ association: association('online').service }));
  expect(shown()).toBe('');
});

it('shows this computer’s code, then names the machine before connecting', async () => {
  const acceptAccess = mock(async (_: string) => 'accepted' as const);
  useMacroServerStore.setState({ session: { openLink: async () => 'opened', dismiss: () => {}, forget: async () => {} } });
  useServerDevicesStore.setState({ joining: { accessCode: async () => ({ code: writeDeviceCode(device), check: keyCheck(device.public_key) }), acceptAccess } });
  await render(<ServerPairingSection />);
  await click(byText('button', text.start));
  await click(byText('button', text.showCode));
  const [own, reply] = host.host.querySelectorAll('textarea');
  expect(own.value).toBe(writeDeviceCode(device));
  expect(shown()).toContain(keyCheck(device.public_key));
  // The way back in when no other device is left.
  expect(shown()).toContain(text.recoverHelp);
  expect(shown()).toContain('sudo macro-server-setup recover-access --revoke-others');
  expect(shown()).toContain(text.recoverCheck);
  expect(shown()).toContain(text.revokeOthers);
  await fillField(reply, 'macro-access-1:broken');
  expect(shown()).toContain(text.problem.invalid_code);
  expect(byText<HTMLButtonElement>('button', text.connect)!.disabled).toBe(true);
  await fillField(reply, answer);
  expect(shown()).toContain(label);
  await click(byText('button', text.connect));
  expect(acceptAccess).toHaveBeenCalledWith(answer);
});

it('offers a new authorization for a withdrawn device without replacing its pinned server', async () => {
  const forget = mock(async () => {});
  useMacroServerStore.setState({ association: association('denied').service, session: { openLink: async () => 'opened', dismiss: () => {}, forget } });
  useServerDevicesStore.setState({ joining: { accessCode: async () => ({ code: writeDeviceCode(device), check: keyCheck(device.public_key) }),
    acceptAccess: async () => 'accepted' } });
  await render(<ServerPairingSection />);
  await click(byText('button', text.showCode));
  expect(shown()).toContain(text.refreshAccess);
  expect(shown()).not.toContain(text.stepReceive);
  expect(forget).not.toHaveBeenCalled();
});

function manager(rows: DeviceRow[] = []) {
  let state = { rows: rows as readonly DeviceRow[], ready: true, busy: false };
  const listeners = new Set<() => void>();
  const test = { manages: true, outcome: 'applied' as DeviceOutcome };
  const devices = {
    snapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    permissions: () => ['server.read', 'runs.read'],
    canManage: () => test.manages, levels: () => ['read', 'use', 'full'] as DeviceAccess[], accepts: () => test.manages,
    load: mock(async () => 'applied' as const), serverCode: () => answer,
    grant: mock(async () => test.outcome), revoke: mock(async () => test.outcome),
    check: mock(async () => test.outcome), resend: mock(async () => test.outcome),
  };
  useServerDevicesStore.setState({ devices: devices as unknown as ServerDevices });
  return { devices, test, rows: (next: DeviceRow[]) => act(async () => { state = { ...state, rows: next }; for (const listener of listeners) listener(); }) };
}

it('reviews a device and its access before granting, then gives the reply code', async () => {
  const { devices } = manager();
  useMacroServerStore.setState({ association: association('online').service });
  await render(<ServerDevicesSection />);
  expect(devices.load).toHaveBeenCalledTimes(1);
  expect(shown()).toContain(text.localList);
  await fillField(host.host.querySelector('textarea')!, writeDeviceCode(device));
  expect(shown()).toContain('Portable');
  expect(shown()).toContain(keyCheck(device.public_key));
  expect(host.host.querySelector('select')!.value).toBe('use');
  expect(shown()).toContain('server.read, runs.read');
  expect(devices.grant).not.toHaveBeenCalled();
  await click(byText('button', text.allow));
  expect(devices.grant).toHaveBeenCalledWith(device, 'use');
  expect(host.host.querySelector('textarea')!.value).toBe(answer);
  expect(shown()).toContain(text.outcome.applied);
});

it('confirms a removal and offers a check when its result is unknown', async () => {
  const row: DeviceRow = { key: 'one', label: 'Portable', access: 'full', state: 'granted', revoking: false };
  const { devices, test, rows } = manager([row]);
  useMacroServerStore.setState({ association: association('online').service });
  await render(<ServerDevicesSection />);
  await click(byText('button', text.revoke));
  expect(devices.revoke).not.toHaveBeenCalled();
  expect(shown()).toContain(text.revokeEffect);
  test.outcome = 'unknown';
  await click(byText('button', text.confirmRevoke));
  expect(devices.revoke).toHaveBeenCalledWith('one');
  await rows([{ ...row, access: null, state: 'unknown', revoking: true }]);
  expect(shown()).toContain(text.state.revoking);
  expect(byText('button', text.revoke)).toBeUndefined();
  await click(byText('button', text.checkResult));
  expect(devices.check).toHaveBeenCalledWith('one');
  await rows([{ ...row, access: null, state: 'missing', revoking: true }]);
  await click(byText('button', text.resend));
  expect(devices.resend).toHaveBeenCalledWith('one');
  await rows([{ ...row, access: null, state: 'revoked' }]);
  expect(shown()).toContain(text.none);
});

it('keeps a pasted code while the rights are read again, and hides without them', async () => {
  const { test } = manager();
  const server = association('online');
  useMacroServerStore.setState({ association: server.service });
  await render(<ServerDevicesSection />);
  await fillField(host.host.querySelector('textarea')!, writeDeviceCode(device));
  await server.set('refreshing');
  expect(host.host.querySelector('textarea')!.value).toBe(writeDeviceCode(device));
  expect(byText<HTMLButtonElement>('button', text.allow)!.disabled).toBe(true);
  test.manages = false;
  await server.set('online');
  expect(shown()).toBe('');
});
