import React from 'react';
import { useTranslation } from 'react-i18next';
import type { ConversationQuestionnaireState } from '../../types';
import { cn } from '../../utils/cn';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { Input } from '../ui/Input';

interface QuestionnaireFooterProps {
  activeQuestionnaire: ConversationQuestionnaireState;
  modelControls: React.ReactNode;
  draftText: string;
  selectedChoice: string;
  submitValue: string;
  hasPreviousStep: boolean;
  hasNextStep: boolean;
  answerHint?: string;
  choiceSources?: readonly string[];
  freeTextLabel?: string;
  isBusySending: boolean;
  onAnswer: (answer: string) => Promise<void>;
  onSubmit: () => Promise<void>;
  onStepChange: (stepIndex: number) => void;
  onDraftTextChange: (value: string) => void;
  onCancel: () => void;
}

export const QuestionnaireFooter: React.FC<QuestionnaireFooterProps> = ({
  activeQuestionnaire,
  modelControls,
  draftText,
  selectedChoice,
  submitValue,
  hasPreviousStep,
  hasNextStep,
  answerHint,
  choiceSources,
  freeTextLabel,
  isBusySending,
  onAnswer,
  onSubmit,
  onStepChange,
  onDraftTextChange,
  onCancel,
}) => {
  const { t } = useTranslation();
  const freeTextId = React.useId();
  const [prompt, ...contextLines] = activeQuestionnaire.currentStep.prompt.split('\n');

  return (
    <div
      data-testid="questionnaire-footer"
      className="space-y-2.5 rounded-lg border border-border bg-card/80 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-primary/10 ring-1 ring-border/50">
            <Icon name="message-circle-question" size={14} className="text-primary/80" />
          </span>
          <div className="flex h-8 min-w-0 items-center gap-2.5">
            <div className="text-xs font-medium text-muted-foreground">
              {t('chat.questionnaireLabel', 'Question')}
            </div>
            <div
              data-testid="questionnaire-step-counter-shell"
              className="inline-flex items-center gap-0 rounded-full border border-border/60 bg-background/45 px-[2px] py-[2px]"
            >
              {activeQuestionnaire.totalSteps > 1 && (!answerHint || hasPreviousStep) && (
                <button
                  type="button"
                  data-testid="questionnaire-step-nav-prev"
                  onClick={() => onStepChange(activeQuestionnaire.currentStepIndex - 1)}
                  disabled={isBusySending || !hasPreviousStep}
                  title={t('chat.questionnairePreviousStep', 'Question précédente')}
                  aria-label={t('chat.questionnairePreviousStep', 'Question précédente')}
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground/75 transition-colors hover:bg-accent/45 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-25"
                >
                  <Icon name="chevron-left" size={12} />
                </button>
              )}
              <div
                data-testid="questionnaire-step-counter"
                className="px-1 text-center text-[11px] font-medium tabular-nums text-muted-foreground"
              >
                {`${activeQuestionnaire.currentStepIndex + 1}/${activeQuestionnaire.totalSteps}`}
              </div>
              {activeQuestionnaire.totalSteps > 1 && (!answerHint || hasNextStep) && (
                <button
                  type="button"
                  data-testid="questionnaire-step-nav-next"
                  onClick={() => onStepChange(activeQuestionnaire.currentStepIndex + 1)}
                  disabled={isBusySending || !hasNextStep}
                  title={t('chat.questionnairePeekNextStep', 'Question suivante')}
                  aria-label={t('chat.questionnairePeekNextStep', 'Question suivante')}
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground/75 transition-colors hover:bg-accent/45 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-25"
                >
                  <Icon name="chevron-right" size={12} />
                </button>
              )}
            </div>
            <div className="sr-only">
              {t('chat.questionnaireProgress', 'Question {{current}}/{{total}}', {
                current: activeQuestionnaire.currentStepIndex + 1,
                total: activeQuestionnaire.totalSteps,
              })}
            </div>
          </div>
        </div>
      </div>

      <div
        key={`${activeQuestionnaire.assistantMessageId}-${activeQuestionnaire.currentStepIndex}-${activeQuestionnaire.currentStep.id}`}
        data-testid="questionnaire-step-panel"
        className="questionnaire-step-enter space-y-2.5"
      >
        <p className="max-w-prose whitespace-pre-line text-sm font-semibold leading-5 text-foreground">
          {prompt}
        </p>
        {contextLines.length > 0 && <p className="whitespace-pre-line text-sm leading-5 text-muted-foreground">{contextLines.join('\n')}</p>}
        {answerHint && <p className="text-sm text-foreground/85">{answerHint}</p>}

        <div
          data-testid="questionnaire-choice-list"
          className={cn('gap-2', answerHint ? 'grid grid-cols-1 sm:grid-cols-3' : 'flex flex-wrap')}
        >
          {activeQuestionnaire.currentStep.choices.map((choice, index) => {
            const isSelected = selectedChoice === choice;
            return (
              <Button
                key={choice}
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void onAnswer(choice)}
                disabled={isBusySending}
                aria-pressed={isSelected}
                className={cn(
                  'min-h-10 min-w-24 justify-start rounded-md border px-3 py-1.5 text-left text-sm whitespace-normal',
                  choiceSources && 'min-h-14 gap-2 border-border bg-secondary/70 hover:bg-secondary',
                  isBusySending
                    ? 'border-border bg-muted/40 text-muted-foreground'
                    : isSelected
                      ? 'border-primary/50 bg-primary/10 text-foreground'
                      : choiceSources ? 'border-primary/35 text-foreground hover:border-primary' : 'border-border/70 bg-background/45 text-foreground hover:border-primary/40 hover:bg-accent/60'
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="block">{choice}</span>
                  {choiceSources?.[index] && <span className="block text-xs font-normal text-foreground/75">{choiceSources[index]}</span>}
                </span>
                {choiceSources && <Icon name="chevron-right" size={15} className="shrink-0 text-primary" />}
              </Button>
            );
          })}
        </div>

        {freeTextLabel && <label htmlFor={freeTextId} className="block text-xs font-medium text-foreground/85">{freeTextLabel}</label>}
        <div className={cn('flex gap-2', answerHint ? 'flex-wrap items-center' : 'flex-col items-start')}>
          <Input
            id={freeTextLabel ? freeTextId : undefined}
            type="text"
            value={draftText}
            onChange={(event) => onDraftTextChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void onSubmit();
              }
            }}
            placeholder={
              activeQuestionnaire.currentStep.free_text_placeholder ||
              t('chat.questionnaireFreeTextPlaceholder', 'Or type your own answer')
            }
            aria-label={freeTextLabel ? undefined : activeQuestionnaire.currentStep.free_text_placeholder || t('chat.questionnaireFreeTextPlaceholder', 'Or type your own answer')}
            disabled={isBusySending}
            className={cn('h-9 w-full border-border/70 bg-background/60', answerHint && 'min-w-36 flex-1')}
          />
          {answerHint && <Button type="button" size="sm" onClick={() => void onSubmit()}
            disabled={isBusySending || !submitValue.trim()} className="h-9 shrink-0 disabled:border disabled:border-border disabled:bg-muted disabled:text-foreground/75 disabled:opacity-100">Valider la saisie</Button>}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2.5">
        {modelControls}
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {activeQuestionnaire.mode === 'editing_response' && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onCancel}
              className="h-9 shrink-0 rounded-md border border-border/70"
            >
              {t('common.cancel', 'Annuler')}
            </Button>
          )}
          {!answerHint && <Button
            type="button"
            size="sm"
            onClick={() => void onSubmit()}
            disabled={isBusySending || submitValue.trim().length === 0}
            className="h-9 shrink-0 rounded-md disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100"
          >
            {activeQuestionnaire.isLastStep
              ? t('chat.questionnaireSubmit', 'Envoyer')
              : t('chat.questionnaireNext', 'Suivant')}
          </Button>}
        </div>
      </div>
    </div>
  );
};
