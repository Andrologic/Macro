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
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h4 className="text-sm font-medium text-foreground">
            {t('tools.security.title', 'Security & approvals')}
          </h4>
          <div className="flex flex-wrap gap-2" role="group" aria-label={t('tools.security.description')}>
            {TOOL_RISK_LEVELS.map(level => {
              const { riskIcon, riskIconClassName } = getToolRiskLevelPresentation(
                level, (key, fallback) => t(key, fallback)
              );
              return (
                <button
                  key={level}
                  type="button"
                  aria-pressed={toolRiskLevel === level}
                  title={t(`tools.security.${level}Hint`)}
                  onClick={() => updateToolRiskLevel(level)}
                  className={cn(
                    'flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors',
                    toolRiskLevel === level
                      ? level === 'yolo'
                        ? 'border-red-500/40 bg-red-500/10 text-foreground'
                        : 'border-primary/30 bg-primary/15 text-primary'
                      : 'border-border/60 bg-muted/50 text-muted-foreground hover:text-foreground'
                  )}
                >
                  <Icon name={riskIcon} size={14} className={riskIconClassName} />
                  {labels[level]}
                </button>
              );
            })}
          </div>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          {t(`tools.security.${toolRiskLevel}Hint`)}
        </p>

        <details className="mt-3">
          <summary className="cursor-pointer text-xs font-medium text-foreground">
            {t('tools.security.compare', 'Compare permissions')}
          </summary>
          <div className="mt-2 overflow-x-auto rounded-xl border border-border/70">
            <div className="grid min-w-[28rem] grid-cols-4 bg-background/50 text-xs font-medium text-muted-foreground">
              <div className="px-3 py-2">{t('tools.security.group', 'Group')}</div>
              {TOOL_RISK_LEVELS.map(level => <div key={level} className="px-3 py-2">{labels[level]}</div>)}
            </div>
            {([
              ['observeGroup', 'allow', 'allow', 'allow'],
              ['changeGroup', 'ask', 'allow', 'allow'],
              ['escapeGroup', 'deny', 'review', 'allow'],
              ['terminalGroup', 'ask', 'ask', 'ask'],
            ] as const).map(([group, ...decisions]) => (
              <div
                key={group}
                className="grid min-w-[28rem] grid-cols-4 border-t border-border/70 text-xs text-foreground"
              >
                <div className="px-3 py-2 font-medium">{t(`tools.security.${group}`)}</div>
                {decisions.map((decision, index) => (
                  <div key={TOOL_RISK_LEVELS[index]} className="px-3 py-2 text-muted-foreground">
                    {t(`tools.security.${decision}`)}
                  </div>
                ))}
              </div>
            ))}
          </div>
          <div className="mt-3 space-y-2 text-xs text-muted-foreground">
            <p>{t('tools.security.scope')}</p>
            <p>{t('tools.security.terminalException')}</p>
            <p>{t('tools.security.sessionOnly')}</p>
          </div>
        </details>

        {toolRiskLevel === 'yolo' && (
          <div className="mt-3 rounded-xl border border-red-500/25 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-300">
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
