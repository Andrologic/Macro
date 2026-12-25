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
    balanced: t('tools.security.balanced', 'Balanced'),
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
      <div
        className={cn(
          'rounded-xl border border-border bg-card p-4',
          className
        )}
      >
        <div className="space-y-1">
          <h4 className="font-medium text-foreground">
            {t('tools.security.title', 'Security & approvals')}
          </h4>
          <p className="text-sm text-muted-foreground">
            {t(
              'tools.security.description',
              'Choose the default level. You can change it in each conversation.'
            )}
          </p>
        </div>

        <div className="mt-4 grid gap-2 md:grid-cols-2">
          {TOOL_RISK_LEVELS.map(level => {
            const riskPresentation = getToolRiskLevelPresentation(
              level,
              (key, fallback) => t(key, fallback)
            );

            return (
              <button
                key={level}
                type="button"
                aria-pressed={toolRiskLevel === level}
                onClick={() => updateToolRiskLevel(level)}
                className={cn(
                  'rounded-xl border px-4 py-3 text-left transition-colors',
                  toolRiskLevel === level
                    ? level === 'yolo'
                      ? 'border-red-500/40 bg-red-500/10 text-foreground'
                      : 'border-primary bg-primary/10 text-foreground'
                    : 'border-border bg-background/45 text-muted-foreground hover:bg-accent'
                )}
              >
                <div className="flex items-center gap-3">
                  <span
                    className={cn(
                      'inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl',
                      riskPresentation.riskIconContainerClassName
                    )}
                    aria-label={riskPresentation.riskIconLabel}
                    title={riskPresentation.riskIconLabel}
                  >
                    <Icon
                      name={riskPresentation.riskIcon}
                      size={16}
                      className={riskPresentation.riskIconClassName}
                    />
                  </span>
                  <div className="min-w-0">
                    <div className="text-sm font-medium">{labels[level]}</div>
                    <div className="mt-1 text-xs">
                      {t(`tools.security.${level}Hint`)}
                    </div>
                  </div>
                </div>
              </button>
            );
          })}
        </div>

        <details className="mt-3">
          <summary className="cursor-pointer text-xs font-medium text-foreground">
            {t('tools.security.compare', 'Compare permissions')}
          </summary>
          <div className="mt-2 overflow-x-auto rounded-xl border border-border/70">
            <div className="grid min-w-[34rem] grid-cols-5 bg-background/50 text-xs font-medium text-muted-foreground">
              <div className="px-3 py-2">{t('tools.security.group', 'Group')}</div>
              {TOOL_RISK_LEVELS.map(level => <div key={level} className="px-3 py-2">{labels[level]}</div>)}
            </div>
            {([
              ['observeGroup', 'allow', 'allow', 'allow', 'allow'],
              ['changeGroup', 'ask', 'allow', 'allow', 'allow'],
              ['escapeGroup', 'deny', 'ask', 'review', 'allow'],
              ['terminalGroup', 'ask', 'ask', 'ask', 'ask'],
            ] as const).map(([group, ...decisions]) => (
              <div
                key={group}
                className="grid min-w-[34rem] grid-cols-5 border-t border-border/70 text-xs text-foreground"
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
        </details>

        <p className="mt-3 text-xs text-muted-foreground">
          {t('tools.security.scope', 'This default applies to the assistant in Chat and Architect. Project policies can restrict it. Blueprint agents have their own permissions and host limits.')}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          {t('tools.security.terminalException')}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          {t('tools.security.sessionOnly')}
        </p>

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
