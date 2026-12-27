import { Plus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { parsePastedMCPEntries, shouldMaskMCPEnvValue, type MCPEntry } from '../../../services/mcp';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';

interface Props {
  headers: boolean;
  entries: MCPEntry[];
  error?: { index: number; message: string };
  onChange: (entries: MCPEntry[]) => void;
}

export function MCPEntries({ headers, entries, error, onChange }: Props) {
  const { t } = useTranslation();
  const keyLabel = headers ? t('tools.mcp.headerName', 'Header name') : t('tools.mcp.variableName', 'Variable name');
  const valueLabel = t('tools.mcp.value', 'Value');
  const addLabel = headers ? t('tools.mcp.addHeader', 'Add header') : t('tools.mcp.addVariable', 'Add variable');
  const removeLabel = headers ? t('tools.mcp.removeHeader', 'Remove header') : t('tools.mcp.removeVariable', 'Remove variable');
  const replace = (index: number, ...rows: MCPEntry[]) =>
    onChange([...entries.slice(0, index), ...rows, ...entries.slice(index + 1)]);

  return (
    <div className="settings-group">
      <div className="settings-row min-h-12">
        <span>{headers ? t('tools.mcp.headers', 'HTTP headers') : t('tools.mcp.environment', 'Environment variables')}</span>
        <Button type="button" variant="ghost" size="sm" aria-label={addLabel} className="px-2 text-xs"
          onClick={() => onChange([...entries, { key: '', value: '' }])}>
          <Plus aria-hidden="true" size={14} />{addLabel}
        </Button>
      </div>
      {entries.length > 0 && (
        <div className="grid gap-2 py-3">
          {entries.map((entry, index) => {
            const masked = entry.stored || shouldMaskMCPEnvValue(entry.key, entry.value);
            const invalid = error?.index === index;
            return (
              <div key={index} className="space-y-1">
                <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_2rem] items-center gap-2">
                  <Input id={`mcp-key-${index}`} className="rounded-lg border-border shadow-none"
                    placeholder={keyLabel} aria-label={`${keyLabel} ${index + 1}`}
                    readOnly={entry.stored} autoFocus={!entry.key} spellCheck={false} autoComplete="off"
                    aria-invalid={invalid} aria-describedby={invalid ? 'mcp-entry-error' : undefined}
                    value={entry.key} onChange={event => replace(index, { ...entry, key: event.target.value })}
                    onPaste={event => {
                      if (entry.key || entry.value) return;
                      const rows = parsePastedMCPEntries(event.clipboardData.getData('text/plain'), headers);
                      if (rows) {
                        event.preventDefault();
                        replace(index, ...rows);
                      }
                    }} />
                  <Input id={`mcp-value-${index}`} className="rounded-lg border-border shadow-none"
                    type={masked ? 'password' : 'text'} autoComplete={masked ? 'new-password' : 'off'}
                    placeholder={entry.stored ? t('tools.mcp.stored', 'Saved ••••') : valueLabel}
                    aria-label={`${valueLabel} · ${entry.key || index + 1}`} spellCheck={false}
                    value={entry.value} onChange={event => replace(index, { ...entry, value: event.target.value })} />
                  <Button type="button" size="sm" variant="ghost" className="h-8 w-8 p-0" title={removeLabel}
                    aria-label={`${removeLabel} · ${entry.key || index + 1}`} onClick={() => replace(index)}>
                    <X aria-hidden="true" size={15} />
                  </Button>
                </div>
                {invalid && <p id="mcp-entry-error" className="text-xs text-destructive">{error.message}</p>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
