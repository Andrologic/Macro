import { useId, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { keyCheck, readServerCode } from '../../../services/macroPilot/serverAccessCodes';
import type { ServerAssociation } from '../../../services/macroPilot/serverAssociation';
import { useMacroServerStore } from '../../../stores/useMacroServerStore';
import { useServerDevicesStore } from '../../../stores/useServerDevicesStore';
import { Button } from '../../ui/Button';
import { PrivateSecretInput } from '../../ui/PrivateSecretInput';
import { Textarea } from '../../ui/Textarea';
import { ServerCodeField } from './ServerCodeField';

/** Local command of the Macro Server package. */
const RECOVER_ACCESS = 'sudo macro-server-setup recover-access';

function LinkForm() {
  const { t } = useTranslation();
  const session = useMacroServerStore(state => state.session);
  const field = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const input = field.current;
    if (busy || !session || !input) return;
    // The link carries a secret: no state, and nothing left in the field.
    const link = input.value;
    input.value = '';
    setBusy(true);
    setProblem(null);
    try {
      const result = await session.openLink(link);
      if (result !== 'opened') setProblem(result);
    } catch {
      setProblem('unavailable');
    } finally {
      setBusy(false);
    }
  }
  return <form className="space-y-2" onSubmit={event => void submit(event)}>
    <label className="block space-y-1">
      <span>{t('settings.serverDevices.link')}</span>
      <PrivateSecretInput ref={field} dir="ltr" disabled={busy || !session} error={!!problem} aria-invalid={!!problem}
        placeholder="https://" onChange={() => setProblem(null)} />
    </label>
    <p className="text-muted-foreground">{t('settings.serverDevices.linkPrivate')}</p>
    {problem && <p role="alert">{t(`settings.serverDevices.problem.${problem}`)}</p>}
    <Button type="submit" size="sm" disabled={busy || !session}>{t('common.continue')}</Button>
    {problem === 'relay_mismatch' && <Button type="button" size="sm" variant="ghost"
      onClick={() => { setProblem(null); field.current?.focus(); }}>{t('settings.serverDevices.otherLink')}</Button>}
  </form>;
}

/** Two steps: give this computer's code, then bring the answer back. */
function JoinForm({ known = false }: { known?: boolean }) {
  const { t } = useTranslation();
  const joining = useServerDevicesStore(state => state.joining);
  const id = useId();
  const [own, setOwn] = useState<{ code: string; check: string } | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const answer = text.trim() ? readServerCode(text) : null;
  async function run(work: () => Promise<string | null>) {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try { setProblem(await work()); }
    catch { setProblem('unavailable'); }
    finally { setBusy(false); }
  }
  const prepare = () => run(async () => {
    const code = await joining!.accessCode();
    setOwn(code);
    return code ? null : 'signed_out';
  });
  const accept = () => run(async () => {
    const result = await joining!.acceptAccess(text);
    return result === 'accepted' ? null : result;
  });
  if (!own) return <div className="space-y-2">
    <p>{t('settings.serverDevices.joinHelp')}</p>
    {problem && <p role="alert">{t(`settings.serverDevices.problem.${problem}`)}</p>}
    <Button type="button" size="sm" variant="secondary" disabled={busy || !joining} onClick={() => void prepare()}>{t('settings.serverDevices.showCode')}</Button>
  </div>;
  return <div className="space-y-3">
    <ServerCodeField label={t('settings.serverDevices.stepGive')} code={own.code} />
    <p>{t('settings.serverDevices.check')} <code dir="ltr">{own.check}</code></p>
    <div className="space-y-1">
      <p>{t('settings.serverDevices.recoverHelp')}</p>
      <code dir="ltr" className="block select-all break-all">{RECOVER_ACCESS}</code>
      <p>{t('settings.serverDevices.recoverCheck')}</p>
      <details>
        <summary className="cursor-pointer">{t('settings.serverDevices.lost')}</summary>
        <p>{t('settings.serverDevices.revokeOthers')}</p>
        <code dir="ltr" className="block select-all break-all">{RECOVER_ACCESS} --revoke-others</code>
      </details>
    </div>
    {known ? <p>{t('settings.serverDevices.refreshAccess')}</p> : <div className="space-y-2">
      <label htmlFor={id} className="block">{t('settings.serverDevices.stepReceive')}</label>
      <Textarea id={id} rows={3} dir="ltr" value={text} disabled={busy} spellCheck={false} className="break-all font-mono text-xs"
        onChange={event => { setText(event.target.value); setProblem(null); }} />
      {text.trim() && !answer && <p role="alert">{t('settings.serverDevices.problem.invalid_code')}</p>}
      {answer && <p><strong><bdi>{answer.machine.label}</bdi></strong> · {t('settings.serverDevices.check')}{' '}
        <code dir="ltr">{keyCheck(answer.binding.instance_encryption_public_key)}</code></p>}
      {problem && <p role="alert">{t(`settings.serverDevices.problem.${problem}`)}</p>}
      <Button type="button" size="sm" disabled={busy || !answer} onClick={() => void accept()}>{t('settings.serverDevices.connect')}</Button>
    </div>}
  </div>;
}

function RetryLink({ association, onRetry }: { association: ServerAssociation; onRetry: () => void }) {
  const { t } = useTranslation();
  const session = useMacroServerStore(state => state.session);
  const { phase } = useSyncExternalStore(association.subscribe, association.snapshot);
  if (phase === 'denied' || phase === 'restricted') return <details className="space-y-2 text-xs">
    <summary className="cursor-pointer">{t('settings.serverDevices.join')}</summary>
    <JoinForm known />
  </details>;
  if (!session || !['expired', 'invalid', 'unavailable', 'incompatible'].includes(phase)) return null;
  const restart = async () => {
    onRetry();
    session.dismiss();
    // Not a link: the stored server itself was refused, so start over.
    if (useMacroServerStore.getState().association === association) await session.forget().catch(() => undefined);
  };
  return <Button type="button" size="sm" variant="ghost" onClick={() => void restart()}>{t('settings.serverDevices.otherLink')}</Button>;
}

/** Entry points while no personal server is connected. The association section
 * takes over from the moment a link is read. */
export function ServerPairingSection() {
  const { t } = useTranslation();
  const association = useMacroServerStore(state => state.association);
  const session = useMacroServerStore(state => state.session);
  const [open, setOpen] = useState(false);
  // Only the native desktop session can keep a device key.
  if (!session) return null;
  if (association) return <RetryLink association={association} onRetry={() => setOpen(true)} />;
  return <section aria-label={t('settings.serverDevices.title')} className="space-y-3 rounded-lg border border-border bg-card p-4 text-xs">
    <h3 className="text-sm font-medium">{t('settings.serverDevices.title')}</h3>
    {open ? <LinkForm /> : <Button type="button" size="sm" variant="secondary" onClick={() => setOpen(true)}>{t('settings.serverDevices.start')}</Button>}
    <details>
      <summary className="cursor-pointer">{t('settings.serverDevices.join')}</summary>
      <div className="pt-2"><JoinForm /></div>
    </details>
  </section>;
}
