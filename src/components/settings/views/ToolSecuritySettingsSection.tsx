import { Dialog } from '../../ui/Dialog';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../ui/Icon';
import { ConfirmPromptModal } from '../../ui/ConfirmPromptModal';
import { cn } from '../../../utils/cn';
import {
  loadPreference,
  PREF_KEYS,
  savePreference,
} from '../../../services/preferences';
import { getToolRiskLevelPresentation } from '../../../services/toolApprovalPresentation';
import { DEFAULT_TOOL_RISK_LEVEL, TOOL_RISK_LEVELS } from '../../../services/toolSecurityPolicy';
import type { ToolRiskLevel } from '../../../types';
import { notify } from '../../ui/toastService';

type ToolSecuritySettingsSectionProps = {
  className?: string;
};

export const ToolSecuritySettingsSection: React.FC<
  ToolSecuritySettingsSectionProps
> = ({ className }) => {
  const { t } = useTranslation();
  const [comparing, setComparing] = useState(false);
  const comparisonTitle = t('tools.security.compare', 'Compare permissions');
  const labels = {
    strict: t('tools.security.strict', 'Strict'),
    automatic: t('tools.security.automatic', 'Automatic'),
    yolo: t('tools.security.yolo', 'YOLO'),
  };
  const [toolRiskLevel, setToolRiskLevel] =
    useState<ToolRiskLevel>(DEFAULT_TOOL_RISK_LEVEL);
  const riskTouchedRef = useRef(false);
  const riskSaveRevisionRef = useRef(0);
  const [isYoloConfirmOpen, setIsYoloConfirmOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;

    void loadPreference<ToolRiskLevel>(PREF_KEYS.TOOL_RISK_LEVEL).then(
      (riskLevel) => {
        if (!cancelled && !riskTouchedRef.current) {
          setToolRiskLevel(riskLevel);
        }
      }
    );

    return () => {
      cancelled = true;
    };
  }, []);

  const persistToolRiskLevel = async (
    level: ToolRiskLevel,
    previousLevel: ToolRiskLevel,
  ) => {
    const revision = ++riskSaveRevisionRef.current;
    riskTouchedRef.current = true;
    setToolRiskLevel(level);
    try {
      await savePreference(PREF_KEYS.TOOL_RISK_LEVEL, level);
    } catch (error) {
      if (riskSaveRevisionRef.current === revision) {
        setToolRiskLevel(previousLevel);
      }
      notify.error(t('settings.configuration.saveFailed', 'Could not save configuration'), {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const updateToolRiskLevel = (level: ToolRiskLevel) => {
    if (level === 'yolo' && toolRiskLevel !== 'yolo') {
      setIsYoloConfirmOpen(true);
      return;
    }

    void persistToolRiskLevel(level, toolRiskLevel);
  };

  return (
    <>
      <div className={cn('py-3', className)}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1 basis-64 space-y-1">
            <h4 className="text-sm font-medium text-foreground">
              {t('tools.security.title', 'Security & approvals')}
            </h4>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(`tools.security.${toolRiskLevel}Hint`)}
            </p>
          </div>
          <div className="settings-segments" role="group" aria-label={t('tools.security.description')}>
            {TOOL_RISK_LEVELS.map(level => {
              const { riskIcon } = getToolRiskLevelPresentation(
                level, (key, fallback) => t(key, fallback)
              );
              return (
                <button
                  key={level}
                  type="button"
                  aria-pressed={toolRiskLevel === level}
                  title={t(`tools.security.${level}Hint`)}
                  onClick={() => updateToolRiskLevel(level)}
                >
                  <Icon name={riskIcon} size={14} />
                  {labels[level]}
                </button>
              );
            })}
          </div>
        </div>
        <button
          type="button"
          className="mt-1 rounded text-xs font-medium text-muted-foreground underline decoration-muted-foreground/40 underline-offset-4 hover:text-foreground"
          aria-haspopup="dialog"
          onClick={() => setComparing(true)}
        >
          {comparisonTitle}
        </button>
        {comparing && (
          <Dialog
            title={comparisonTitle}
            onClose={() => setComparing(false)}
            panelClassName="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-xl border border-border bg-background p-5 shadow-xl"
          >
            <div className="mb-4 flex items-center justify-between">
              <h3 className="text-sm font-semibold">{comparisonTitle}</h3>
              <button type="button" className="rounded-md p-1.5 hover:bg-muted" aria-label={t('common.close', 'Close')} onClick={() => setComparing(false)}>
                <Icon name="x" size={16} />
              </button>
            </div>
            <div className="overflow-x-auto rounded-lg border border-border">
              <table className="w-full min-w-[28rem] text-left text-xs [&_th]:font-medium [&_th]:p-3 [&_td]:p-3">
                <thead className="bg-muted/40">
                  <tr>
                    <th scope="col">{t('tools.security.group', 'Group')}</th>
                    {TOOL_RISK_LEVELS.map(level => (
                      <th scope="col" key={level} aria-current={level === toolRiskLevel} className="aria-[current=true]:bg-primary/10">
                        {labels[level]}
                        {level === toolRiskLevel && <Icon name="check" size={14} className="ml-1 inline" />}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {([
                    ['observeGroup', 'allow', 'allow', 'allow'],
                    ['changeGroup', 'ask', 'allow', 'allow'],
                    ['escapeGroup', 'deny', 'review', 'allow'],
                    ['terminalGroup', 'ask', 'ask', 'ask'],
                  ] as const).map(([group, ...decisions]) => (
                    <tr key={group} className="border-t border-border">
                      <th scope="row">{t(`tools.security.${group}`)}</th>
                      {decisions.map((decision, index) => (
                        <td key={TOOL_RISK_LEVELS[index]} className={TOOL_RISK_LEVELS[index] === toolRiskLevel ? 'bg-primary/10' : 'text-muted-foreground'}>
                          {t(`tools.security.${decision}`)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-4 space-y-2 text-xs leading-relaxed text-muted-foreground">
              <p>{t('tools.security.scope')}</p>
              <p>{t('tools.security.terminalException')}</p>
              <p>{t('tools.security.sessionOnly')}</p>
            </div>
          </Dialog>
        )}

        {toolRiskLevel === 'yolo' && (
          <div className="mt-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-foreground">
            {t(
              'tools.security.yoloWarning',
              'YOLO allows most tools without an extra Macro approval. Terminal commands still require approval.'
            )}
          </div>
        )}
      </div>

      <ConfirmPromptModal
        isOpen={isYoloConfirmOpen}
        title={t('tools.security.yoloConfirmTitle', 'Enable YOLO mode?')}
        description={t(
          'tools.security.yoloConfirmDescription',
          'Macro will allow most tools without an extra approval in Chat and Architect. Each terminal command still requires approval; workspace limits and tool safeguards still apply.'
        )}
        confirmLabel={t('tools.security.yoloConfirmCta', 'Enable YOLO')}
        cancelLabel={t('common.cancel', 'Cancel')}
        onCancel={() => setIsYoloConfirmOpen(false)}
        onConfirm={() => {
          setIsYoloConfirmOpen(false);
          void persistToolRiskLevel('yolo', toolRiskLevel);
        }}
      />
    </>
  );
};
