import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button';
import { Textarea } from '../../ui/Textarea';

/** A public code to carry to another device. Selecting it always works, even
 * when the system refuses access to the clipboard. */
export function ServerCodeField({ label, code }: { label: string; code: string }) {
  const { t } = useTranslation();
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [copied, setCopied] = useState(false);
  async function copy() {
    field.current?.select();
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch { setCopied(false); }
  }
  return <div className="space-y-2">
    <label htmlFor={id} className="block">{label}</label>
    <Textarea id={id} ref={field} readOnly rows={3} dir="ltr" value={code} className="break-all font-mono text-xs" onFocus={event => event.target.select()} />
    <Button type="button" size="sm" variant="secondary" onClick={() => void copy()}>{t('common.copy')}</Button>
    {copied && <span role="status" className="ms-2">{t('settings.serverDevices.copied')}</span>}
  </div>;
}
