import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_CONVERSATION_ATTACHMENT_FILES } from '../../services/conversationFileAttachments';
import { Input } from '../ui/Input';

interface Props {
  files: File[];
  existingCount: number;
  onAttach: (files: File[]) => void;
}

export function ContextDirectoryPicker({ files, existingCount, onAttach }: Props) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<File[]>([]);
  const [limit, setLimit] = useState(50);
  const matches = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return term ? files.filter(file => file.webkitRelativePath.toLocaleLowerCase().includes(term)) : files;
  }, [files, query]);
  const remaining = MAX_CONVERSATION_ATTACHMENT_FILES - existingCount;

  return (
    <div className="space-y-2">
      {files.length > 6 && <Input value={query} placeholder={t('common.search', 'Search')} className="h-8"
        onChange={event => { setQuery(event.target.value); setLimit(50); }} />}
      <div className="max-h-48 overflow-auto">
        {matches.slice(0, limit).map(file => {
          const checked = selected.includes(file);
          return (
            <label key={file.webkitRelativePath} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-accent has-[:checked]:bg-primary/10 has-[:disabled]:opacity-50">
              <input type="checkbox" className="size-3.5 shrink-0 accent-primary" checked={checked} disabled={!checked && selected.length >= remaining}
                onChange={() => setSelected(checked ? selected.filter(item => item !== file) : [...selected, file])} />
              <span className="min-w-0" title={file.webkitRelativePath}>
                <span className="block truncate">{file.name}</span>
                <span className="block truncate text-[11px] text-muted-foreground">{file.webkitRelativePath.slice(0, file.webkitRelativePath.lastIndexOf('/'))}</span>
              </span>
            </label>
          );
        })}
        {!matches.length && <p className="text-xs text-muted-foreground">{t('chat.contextToolbox.noFiles', 'No matching files')}</p>}
        {matches.length > limit && <button type="button" className="w-full text-xs text-primary"
          onClick={() => setLimit(limit + 50)}>{t('chat.contextToolbox.moreFiles', 'Show more files')}</button>}
      </div>
      <button type="button" disabled={!selected.length || selected.length > remaining}
        className="w-full rounded-md bg-primary py-1.5 text-xs text-primary-foreground disabled:opacity-50"
        onClick={() => onAttach(selected)}>
        {t('chat.contextToolbox.upload', 'Upload')} ({selected.length})
      </button>
    </div>
  );
}
