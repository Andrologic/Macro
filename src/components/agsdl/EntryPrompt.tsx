import { useAgsdlTranslation } from "./useAgsdlTranslation";

export function EntryPrompt({ prompt }: { prompt: string }) {
  const { t } = useAgsdlTranslation();
  return <div className="space-y-1 text-xs">
    <div className="text-muted-foreground">{t("agsdl.launch.entryPrompt")}</div>
    <div className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 p-2">{prompt}</div>
  </div>;
}
