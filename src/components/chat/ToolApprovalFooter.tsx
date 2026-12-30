import { isMCPToolId } from '../../services/mcpToolNames';
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PendingToolApproval } from '../../types';
import { getToolApprovalPresentation } from '../../services/toolApprovalPresentation';
import { useSkillsStore } from '../../stores/useSkillsStore';
import { cn } from '../../utils/cn';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { chatInteractionCardClass } from './ChatLayout';
import { Textarea } from '../ui/Textarea';

interface ToolApprovalFooterProps {
  pendingApproval: PendingToolApproval | Omit<PendingToolApproval, 'rememberKey'>;
  remote?: { computer: string; canApprove: boolean; busy: boolean };
  onAllowOnce: () => void;
  onAllowForConversation?: () => void;
  onDeny: (reason?: string) => void;
}

const readStringArg = (
  args: Record<string, unknown> | undefined,
  snakeName: string,
  camelName: string = snakeName,
): string => {
  const snakeValue = args?.[snakeName];
  const camelValue = args?.[camelName];
  return typeof snakeValue === 'string'
    ? snakeValue.trim()
    : typeof camelValue === 'string'
      ? camelValue.trim()
      : '';
};

const readNumberArg = (
  args: Record<string, unknown> | undefined,
  snakeName: string,
  camelName: string = snakeName,
): number | null => {
  const snakeValue = args?.[snakeName];
  const camelValue = args?.[camelName];
  return typeof snakeValue === 'number'
    ? snakeValue
    : typeof camelValue === 'number'
      ? camelValue
      : null;
};

const readBooleanArg = (
  args: Record<string, unknown> | undefined,
  snakeName: string,
  camelName: string = snakeName,
): boolean => args?.[snakeName] === true || args?.[camelName] === true;

const readStringArrayArg = (
  args: Record<string, unknown> | undefined,
  name: string,
): string[] => {
  const value = args?.[name];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
};

export const ToolApprovalFooter: React.FC<ToolApprovalFooterProps> = (props) => (
  <ToolApprovalRequestFooter
    key={JSON.stringify([
      props.pendingApproval.conversationId,
      props.pendingApproval.assistantMessageId,
      props.pendingApproval.toolCallId,
    ])}
    {...props}
  />
);

const ToolApprovalRequestFooter: React.FC<ToolApprovalFooterProps> = ({
  pendingApproval,
  remote,
  onAllowOnce,
  onAllowForConversation,
  onDeny,
}) => {
  const { t } = useTranslation();
  const mcp = isMCPToolId(pendingApproval.toolId);
  const summary = remote && !mcp && /^[a-z_]+$/.test(pendingApproval.toolId)
    ? t(`tools.labels.${pendingApproval.toolId}`, { defaultValue: pendingApproval.summary })
    : pendingApproval.summary;
  const mcpArguments = !remote && mcp
    ? JSON.stringify(pendingApproval.args ?? {}, (key, value) =>
        /password|secret|token|authorization|api[_-]?key|credential/i.test(key)
          ? '[REDACTED]' : value, 2)
    : null;
  const interrupted = pendingApproval.recoveryState === 'interrupted';
  const [isDenying, setIsDenying] = useState(false);
  const [denyReason, setDenyReason] = useState('');
  const skillId = !remote && pendingApproval.toolId === 'skill_run_script'
    ? readStringArg(pendingApproval.args, 'skill_id', 'skillId')
    : '';
  const skill = useSkillsStore((state) => skillId ? state.getSkillById(skillId) : null);
  const approvalPresentation = getToolApprovalPresentation(
    pendingApproval,
    (key, fallback) => t(key, fallback)
  );
  const skillScriptApprovalDetails = !remote && pendingApproval.toolId === 'skill_run_script'
    ? {
        skillName: skill?.name || skillId || t('chat.skillApprovalUnknownSkill', 'Unknown skill'),
        scriptPath: readStringArg(pendingApproval.args, 'script_path', 'scriptPath') ||
          pendingApproval.detail ||
          t('chat.skillApprovalUnknownScript', 'Unknown script'),
        args: readStringArrayArg(pendingApproval.args, 'args'),
        timeoutMs: readNumberArg(pendingApproval.args, 'timeout_ms', 'timeoutMs'),
        allowWorkspace: readBooleanArg(pendingApproval.args, 'allow_workspace', 'allowWorkspace'),
      }
    : null;

  const detailLabel =
    pendingApproval.toolId === 'terminal_run'
      ? t('chat.toolApprovalCommandLabel', 'Requested command')
      : pendingApproval.toolId === 'terminal_create_session' ||
          pendingApproval.toolId === 'terminal_read' ||
          pendingApproval.toolId === 'terminal_kill'
        ? t('chat.toolApprovalSessionLabel', 'Session target')
        : pendingApproval.toolId === 'web_fetch'
          ? t('chat.toolApprovalUrlLabel', 'Requested URL')
          : pendingApproval.toolId === 'read_file' ||
                pendingApproval.toolId === 'read' ||
                pendingApproval.toolId === 'write' ||
                pendingApproval.toolId === 'edit' ||
                pendingApproval.toolId === 'delete' ||
                pendingApproval.toolId === 'list' ||
                pendingApproval.toolId === 'git_add' ||
                pendingApproval.toolId === 'git_checkout' ||
                pendingApproval.toolId === 'git_merge' ||
                pendingApproval.toolId === 'git_reset' ||
                pendingApproval.toolId === 'git_stash'
              ? t('chat.toolApprovalPathLabel', 'Target path')
              : t('chat.toolApprovalDetailsLabel', 'Requested details');

  const actionClass = 'min-h-9 px-3 text-[13px] leading-5';
  return (
    <div data-testid="tool-approval-footer" className={chatInteractionCardClass}>
      <div className="flex max-h-[34vh] min-w-0 flex-col gap-2.5 overflow-y-auto [overflow-wrap:anywhere]">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1 py-1 text-sm font-semibold leading-5" aria-live="polite">
            <span className="sr-only">{t('chat.toolApprovalLabel', 'Tool approval')}</span>
            <p>{interrupted ? t('chat.toolApprovalInterrupted', 'This tool request was interrupted.') : summary}</p>
          </div>
          <div className={cn('flex min-h-7 shrink-0 items-center gap-1.5 text-xs font-medium',
            approvalPresentation.categoryTone === 'danger' ? 'text-destructive'
              : approvalPresentation.categoryTone === 'warning' ? 'text-amber-700 dark:text-amber-300'
              : approvalPresentation.categoryTone === 'info' ? 'text-sky-700 dark:text-sky-300' : 'text-muted-foreground')}>
            <span className={cn('inline-flex size-5 items-center justify-center rounded-lg', approvalPresentation.riskIconContainerClassName)}
              aria-label={approvalPresentation.riskIconLabel} title={approvalPresentation.riskIconLabel}>
              <Icon name={approvalPresentation.riskIcon} size={14} className={approvalPresentation.riskIconClassName} />
            </span>
            {approvalPresentation.categoryLabel}
          </div>
        </div>
        {remote && <p className="text-xs leading-4 text-muted-foreground">
          {remote.canApprove ? t('settings.connectReader.approvalOnce', { computer: remote.computer })
            : t('settings.connectReader.approvalLocal', { computer: remote.computer })}
        </p>}
        {interrupted && <p className="text-xs text-muted-foreground">{t('chat.toolApprovalInterruptedHint', 'Resume starts a new turn that checks the current workspace and requests fresh approval if needed. The original request remains in the history.')}</p>}
        {pendingApproval.detail && (
          <div tabIndex={0} className="max-h-[108px] min-h-9 shrink-0 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border/70 bg-background/55 px-[11px] py-2 font-mono text-[13px] leading-[18px] max-lg:max-h-[90px]">
            <span className="sr-only">{detailLabel}</span>
            {pendingApproval.detail}
          </div>
        )}
        {mcpArguments !== null && (
          <div tabIndex={0} className="min-w-0 rounded-lg border border-border/70 bg-background/55 px-3 py-2 text-xs">
            <span className="sr-only">{t('chat.mcpApprovalArguments', 'MCP operation and arguments')}</span>
            <p className="font-mono">{pendingApproval.mcpIdentity
              ? `${pendingApproval.mcpIdentity.serverId} / ${pendingApproval.mcpIdentity.toolName}`
              : pendingApproval.toolId}</p>
            <p className="my-2 text-muted-foreground">{t('chat.mcpApprovalRedacted', 'Sensitive fields are masked.')}</p>
            <pre className="whitespace-pre-wrap break-all">{mcpArguments.slice(0, 16000)}</pre>
            {mcpArguments.length > 16000 && <p>{t('chat.mcpApprovalTruncated', 'Arguments truncated after 16,000 characters.')}</p>}
          </div>
        )}
        {skillScriptApprovalDetails && (
          <div className="grid gap-1.5 rounded-lg border border-border/70 bg-background/55 px-2.5 py-2 text-xs text-muted-foreground sm:grid-cols-2">
            <div className="min-w-0">
              <span className="block text-[10px] font-medium uppercase tracking-[0.12em] text-muted-foreground/70">
                {t('chat.skillApprovalSkill', 'Skill')}
              </span>
              <span className="block break-all text-foreground/85" title={skillScriptApprovalDetails.skillName}>
                {skillScriptApprovalDetails.skillName}
              </span>
            </div>
            <div className="min-w-0">
              <span className="block text-[10px] font-medium uppercase tracking-[0.12em] text-muted-foreground/70">
                {t('chat.skillApprovalScript', 'Script')}
              </span>
              <span className="block break-all font-mono text-foreground/85" title={skillScriptApprovalDetails.scriptPath}>
                {skillScriptApprovalDetails.scriptPath}
              </span>
            </div>
            <div className="min-w-0">
              <span className="block text-[10px] font-medium uppercase tracking-[0.12em] text-muted-foreground/70">
                {t('chat.skillApprovalArgs', 'Args')}
              </span>
              <span className="block break-all font-mono text-foreground/85" title={skillScriptApprovalDetails.args.join(' ') || 'none'}>
                {skillScriptApprovalDetails.args.length > 0
                  ? skillScriptApprovalDetails.args.join(' ')
                  : t('common.none', 'None')}
              </span>
            </div>
            <div className="min-w-0">
              <span className="block text-[10px] font-medium uppercase tracking-[0.12em] text-muted-foreground/70">
                {t('chat.skillApprovalRuntime', 'Runtime')}
              </span>
              <span className="block break-all text-foreground/85">
                {t('chat.skillApprovalRuntimeValue', '{{timeout}} timeout · workspace {{workspace}}', {
                  timeout: skillScriptApprovalDetails.timeoutMs
                    ? `${Math.round(skillScriptApprovalDetails.timeoutMs / 1000)}s`
                    : '60s',
                  workspace: skillScriptApprovalDetails.allowWorkspace
                    ? t('common.enabled', 'Enabled')
                    : t('common.disabled', 'Disabled'),
                })}
              </span>
            </div>
          </div>
        )}
      </div>
      {isDenying ? (
        <div className="flex flex-wrap items-center gap-2">
          <Textarea data-testid="tool-approval-deny-reason" value={denyReason} disabled={remote?.busy} maxLength={remote ? 500 : undefined}
            onChange={event => setDenyReason(event.target.value)} rows={1}
            aria-label={t('chat.toolApprovalReasonLabel', 'Why? (optional)')}
            placeholder={t('chat.toolApprovalReasonLabel', 'Why? (optional)')}
            className="h-9 min-h-9 min-w-0 flex-[1_1_160px] border-border/70 bg-background/60" />
          <Button type="button" variant="ghost" size="sm" disabled={remote?.busy} onClick={() => { setIsDenying(false); setDenyReason(''); }}
            className={cn(actionClass, 'border border-border/70')}>{t('common.cancel', 'Cancel')}</Button>
          <Button type="button" variant="error" size="sm" isLoading={remote?.busy} onClick={() => onDeny(denyReason.trim() || undefined)}
            className={actionClass}>{t('chat.toolApprovalConfirmDeny', 'Confirm denial')}</Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={remote?.busy} onClick={() => interrupted ? onDeny() : setIsDenying(true)}
            title={t('chat.toolApprovalDenyHint', 'Block this request and optionally explain why.')}
            className={cn(actionClass, 'mr-auto min-w-[84px] border border-border/70')}>
            {interrupted ? t('chat.toolApprovalDismiss', 'Dismiss') : t('chat.toolApprovalDeny', 'Refuse')}
          </Button>
          {onAllowForConversation && !remote && !interrupted && pendingApproval.canApproveForConversation !== false && (
            <Button type="button" variant="secondary" size="sm" onClick={onAllowForConversation}
              title={t('chat.toolApprovalAllowConversationHint', 'Remember this choice for similar requests here.')}
              className={actionClass}>
              {t('chat.toolApprovalAllowConversation', 'Allow similar requests in this conversation')}
            </Button>
          )}
          {(!remote || remote.canApprove) && <Button type="button" size="sm" isLoading={remote?.busy} onClick={onAllowOnce}
            title={interrupted ? t('chat.toolApprovalResume', 'Resume with a new turn') : t('chat.toolApprovalAllowOnceHint', 'Approve only this exact request.')}
            className={actionClass}>
            {interrupted ? t('chat.toolApprovalResume', 'Resume with a new turn') : t('chat.toolApprovalAllowOnce', 'Allow once')}
          </Button>}
        </div>
      )}
    </div>
  );
};
