import React from 'react';
import { useTranslation } from 'react-i18next';
import type { ConversationQuestionnaireDraft, QuestionStep } from '../../types';
import { cn } from '../../utils/cn';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { chatInteractionCardClass } from './ChatLayout';
import { Input } from '../ui/Input';

interface QuestionnaireFooterProps {
  activeQuestionnaire: ConversationQuestionnaireDraft & {
    currentStep: Omit<QuestionStep, 'choices'> & { choices: string[]; freeTextAllowed?: boolean };
    totalSteps: number;
    isLastStep: boolean;
  };
  modelControls?: React.ReactNode;
  answerLimit?: number;
  isBusySending: boolean;
  onAnswer: (answer: string) => Promise<void>;
  onStepChange: (stepIndex: number) => void;
  onDraftTextChange: (value: string) => void;
  onCancel?: () => void;
}

export const QuestionnaireFooter: React.FC<QuestionnaireFooterProps> = ({
  activeQuestionnaire,
  modelControls,
  answerLimit,
  isBusySending,
  onAnswer,
  onStepChange,
  onDraftTextChange,
  onCancel,
}) => {
  const { t } = useTranslation();
  const { currentStep, currentStepIndex, totalSteps, draftTextByStepId, answersByStepId } = activeQuestionnaire;
  const answer = Object.hasOwn(answersByStepId, currentStep.id) ? answersByStepId[currentStep.id]! : '';
  const draftText = Object.hasOwn(draftTextByStepId, currentStep.id)
    ? draftTextByStepId[currentStep.id]!
    : currentStep.choices.includes(answer) ? '' : answer;
  const selectedChoice = draftText.trim() || !currentStep.choices.includes(answer) ? '' : answer;
  const submitValue = draftText.trim() || selectedChoice;
  const tooLong = answerLimit !== undefined && Array.from(submitValue).length > answerLimit;
  const canSubmit = !isBusySending && Boolean(submitValue) && !tooLong;
  const onSubmit = () => { if (canSubmit) void onAnswer(submitValue); };
  const placeholder = currentStep.free_text_placeholder || t('chat.questionnaireFreeTextPlaceholder', 'Or type your own answer');
  const [prompt, ...contextLines] = currentStep.prompt.split('\n');

  const editing = activeQuestionnaire.mode === 'editing_response';
  const canType = currentStep.freeTextAllowed !== false;
  const submit = (
    <Button type="button" size="sm" onClick={onSubmit} disabled={!canSubmit}
      className="min-h-9 min-w-[88px] shrink-0 text-[13px] leading-5 disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100">
      {activeQuestionnaire.isLastStep ? t('chat.questionnaireSubmit', 'Envoyer') : t('chat.questionnaireNext', 'Suivant')}
    </Button>
  );

  return (
    <div data-testid="questionnaire-footer" className={chatInteractionCardClass}>
      <div key={JSON.stringify([activeQuestionnaire.assistantMessageId, currentStep.id])}
        data-testid="questionnaire-step-panel"
        className="questionnaire-step-enter flex max-h-[40vh] flex-col gap-2.5 overflow-y-auto [overflow-wrap:anywhere]">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1 py-1 text-sm leading-5" aria-live="polite">
            <span className="sr-only">{t('chat.questionnaireLabel', 'Question')}</span>
            <p className="text-pretty font-semibold text-foreground">{prompt}</p>
            {contextLines.length > 0 && <p className="mt-1 whitespace-pre-line text-muted-foreground">{contextLines.join('\n')}</p>}
          </div>
          {totalSteps > 1 && (
            <div data-testid="questionnaire-step-counter-shell"
              className="flex w-[88px] shrink-0 items-center justify-between text-muted-foreground">
              <button type="button" data-testid="questionnaire-step-nav-prev"
                onClick={() => onStepChange(currentStepIndex - 1)} disabled={isBusySending || currentStepIndex === 0}
                aria-label={t('chat.questionnairePreviousStep', 'Question précédente')}
                className="flex size-7 items-center justify-center rounded-full enabled:hover:bg-accent disabled:opacity-35">
                <Icon name="chevron-left" size={14} />
              </button>
              <span data-testid="questionnaire-step-counter" className="text-xs tabular-nums"
                aria-label={t('chat.questionnaireProgress', 'Question {{current}}/{{total}}', { current: currentStepIndex + 1, total: totalSteps })}>
                {currentStepIndex + 1}/{totalSteps}
              </span>
              <button type="button" data-testid="questionnaire-step-nav-next"
                onClick={() => onStepChange(currentStepIndex + 1)} disabled={isBusySending || currentStepIndex >= totalSteps - 1}
                aria-label={t('chat.questionnairePeekNextStep', 'Question suivante')}
                className="flex size-7 items-center justify-center rounded-full enabled:hover:bg-accent disabled:opacity-35">
                <Icon name="chevron-right" size={14} />
              </button>
            </div>
          )}
        </div>
        {currentStep.choices.length > 0 && (
          <div data-testid="questionnaire-choice-list" className="flex flex-wrap gap-2">
            {currentStep.choices.map(choice => (
              <Button key={choice} type="button" variant="ghost" size="sm"
                onClick={() => void onAnswer(choice)} disabled={isBusySending} aria-pressed={selectedChoice === choice}
                className={cn('min-h-9 min-w-0 flex-[1_1_140px] whitespace-normal border text-[13px] leading-5',
                  selectedChoice === choice
                    ? 'border-primary/50 bg-primary/10 text-foreground'
                    : 'border-border/70 bg-background/45 text-foreground hover:border-primary/40 hover:bg-accent/60')}>
                {choice}
              </Button>
            ))}
            {!canType && submit}
          </div>
        )}
      </div>
      {(canType || modelControls || editing) && (
        <div className="flex flex-wrap items-center gap-2">
          {modelControls && <div className="min-w-0 max-w-full">{modelControls}</div>}
          {editing && <Button type="button" variant="ghost" size="sm" onClick={onCancel}
            className="min-h-9 border border-border/70 text-[13px]">{t('common.cancel', 'Annuler')}</Button>}
          {canType && <div className="flex min-w-0 flex-[1_1_240px] items-center gap-2">
            <Input type="text" value={draftText} onChange={event => onDraftTextChange(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  onSubmit();
                }
              }}
              placeholder={placeholder} aria-label={placeholder} disabled={isBusySending}
              className="h-9 min-w-0 rounded-lg border-border/70 bg-background/60 focus:ring-inset focus:ring-primary/60" />
            {submit}
          </div>}
        </div>
      )}
      {tooLong && <p role="alert" className="text-xs text-destructive">
        {t('settings.connectReader.limitMessage', { count: answerLimit })}
      </p>}
    </div>
  );
};
