import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { keyCheck, readDeviceCode } from '../../../services/macroPilot/serverAccessCodes';
import type { ServerAssociation } from '../../../services/macroPilot/serverAssociation';
import type { DeviceAccess, DeviceOutcome, DeviceRow, ServerDevices } from '../../../services/macroPilot/serverDevices';
import { useMacroServerStore } from '../../../stores/useMacroServerStore';
import { useServerDevicesStore } from '../../../stores/useServerDevicesStore';
import { Button } from '../../ui/Button';
import { Select } from '../../ui/Select';
import { Textarea } from '../../ui/Textarea';
import { ServerCodeField } from './ServerCodeField';

type Run = (work: Promise<DeviceOutcome>) => Promise<DeviceOutcome>;

function Row({ row, devices, disabled, run }: { row: DeviceRow; devices: ServerDevices; disabled: boolean; run: Run }) {
  const { t } = useTranslation();
  const [step, setStep] = useState<'revoke' | 'code' | null>(null);
  const code = step === 'code' ? devices.serverCode(row.key) : null;
  const status = row.state === 'granted' ? row.access && `settings.serverDevices.access.${row.access}`
    : `settings.serverDevices.state.${row.revoking ? 'revoking' : row.state}`;
  return <li className="space-y-2 border-t border-border pt-2">
    <p><strong><bdi>{row.label}</bdi></strong>{status && <> · {t(status)}</>}</p>
    <fieldset disabled={disabled} className="flex flex-wrap gap-2">
      {row.state === 'unknown' && <Button type="button" size="sm" onClick={() => void run(devices.check(row.key))}>{t('settings.serverDevices.checkResult')}</Button>}
      {row.state === 'missing' && <Button type="button" size="sm" onClick={() => void run(devices.resend(row.key))}>{t('settings.serverDevices.resend')}</Button>}
      {row.state === 'granted' && (step === 'revoke' ? <>
        <Button type="button" size="sm" variant="error" onClick={() => { setStep(null); void run(devices.revoke(row.key)); }}>{t('settings.serverDevices.confirmRevoke')}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setStep(null)}>{t('common.cancel')}</Button>
      </> : <>
        <Button type="button" size="sm" variant="secondary" aria-expanded={step === 'code'} onClick={() => setStep(step === 'code' ? null : 'code')}>{t('settings.serverDevices.answer')}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setStep('revoke')}>{t('settings.serverDevices.revoke')}</Button>
      </>)}
    </fieldset>
    {step === 'revoke' && <p>{t('settings.serverDevices.revokeEffect')}</p>}
    {code && <ServerCodeField label={t('settings.serverDevices.answerHelp')} code={code} />}
  </li>;
}

function AddDevice({ devices, disabled, run }: { devices: ServerDevices; disabled: boolean; run: Run }) {
  const { t } = useTranslation();
  const id = useId();
  const [text, setText] = useState('');
  const [choice, setChoice] = useState<DeviceAccess>('use');
  const [answer, setAnswer] = useState<string | null>(null);
  const device = text.trim() ? readDeviceCode(text) : null;
  const accepted = !!device && devices.accepts(device);
  const levels = devices.levels();
  const access = levels.includes(choice) ? choice : levels[0];
  async function allow() {
    if (!device || !access) return;
    const key = JSON.stringify([device.session_id, device.device_id]);
    if (await run(devices.grant(device, access)) !== 'applied') return;
    setText('');
    setAnswer(devices.serverCode(key));
  }
  if (answer) return <div className="space-y-2">
    <ServerCodeField label={t('settings.serverDevices.answerHelp')} code={answer} />
    <Button type="button" size="sm" variant="ghost" onClick={() => setAnswer(null)}>{t('common.done')}</Button>
  </div>;
  return <div className="space-y-2">
    <label htmlFor={id} className="block">{t('settings.serverDevices.pasteCode')}</label>
    <Textarea id={id} rows={3} dir="ltr" value={text} spellCheck={false} className="break-all font-mono text-xs" onChange={event => setText(event.target.value)} />
    {/* While the rights are read again, only the buttons wait. */}
    {text.trim() && !device && <p role="alert">{t('settings.serverDevices.problem.invalid_code')}</p>}
    {device && !accepted && !disabled && <p role="alert">{t('settings.serverDevices.problem.other_account')}</p>}
    {device && <>
      <p><strong><bdi>{device.label}</bdi></strong> · {t('settings.serverDevices.check')} <code dir="ltr">{keyCheck(device.public_key)}</code></p>
      <p>{t('settings.serverDevices.compare')}</p>
      <Select label={t('settings.serverDevices.level')} value={access ?? ''} onChange={event => setChoice(event.target.value as DeviceAccess)}>
        {levels.map(level => <option key={level} value={level}>{t(`settings.serverDevices.access.${level}`)}</option>)}
      </Select>
      {access && <p>{t('settings.serverDevices.permissions')} <code dir="ltr" className="break-words">{devices.permissions(access).join(', ')}</code></p>}
      <Button type="button" size="sm" disabled={disabled || !accepted || !access} onClick={() => void allow()}>{t('settings.serverDevices.allow')}</Button>
    </>}
  </div>;
}

function Devices({ devices, association }: { devices: ServerDevices; association: ServerAssociation }) {
  const { t } = useTranslation();
  const { phase } = useSyncExternalStore(association.subscribe, association.snapshot);
  const { rows, ready, busy } = useSyncExternalStore(devices.subscribe, devices.snapshot);
  const [outcome, setOutcome] = useState<DeviceOutcome | null>(null);
  const online = phase === 'online';
  const manages = online && devices.canManage();
  // Stay mounted while the rights are read again, to keep a pasted code.
  const [shown, setShown] = useState(manages);
  if (online && shown !== manages) setShown(manages);
  useEffect(() => { if (manages) void devices.load(); }, [devices, manages]);
  if (!shown || phase === 'denied' || phase === 'restricted') return null;
  const run: Run = async work => {
    setOutcome(null);
    const result = await work;
    setOutcome(result);
    return result;
  };
  const disabled = !manages || busy;
  const listed = rows.filter(row => row.state !== 'revoked');
  return <section aria-label={t('settings.serverDevices.devices')} className="space-y-3 rounded-lg border border-border bg-card p-4 text-xs">
    <h3 className="text-sm font-medium">{t('settings.serverDevices.devices')}</h3>
    {listed.length ? <ul className="space-y-2">{listed.map(row => <Row key={row.key} row={row} devices={devices} disabled={disabled} run={run} />)}</ul>
      : ready && <p className="text-muted-foreground">{t('settings.serverDevices.none')}</p>}
    <p className="text-muted-foreground">{t('settings.serverDevices.localList')}</p>
    {outcome && <p role={outcome === 'applied' ? 'status' : 'alert'}>{t(`settings.serverDevices.outcome.${outcome}`)}</p>}
    <details>
      <summary className="cursor-pointer">{t('settings.serverDevices.add')}</summary>
      <div className="pt-2"><AddDevice devices={devices} disabled={disabled} run={run} /></div>
    </details>
  </section>;
}

/** Other devices of the owner, once this one may manage them. */
export function ServerDevicesSection() {
  const association = useMacroServerStore(state => state.association);
  const devices = useServerDevicesStore(state => state.devices);
  return association && devices ? <Devices devices={devices} association={association} /> : null;
}
