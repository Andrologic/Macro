import { useStore } from 'zustand';
import { sameHumanScope030 } from '../../services/agsdl/humanRequests030';
import { operatePrivateAccess, replyToOperatePrivateAccess, type OperatePrivateAccessPrompt } from '../../services/operatePrivateAccess';
import type { HumanScope030 } from '../../types/generated/ipc';
import { SecretRequestCard } from '../ui/SecretRequestCard';

export function matchesOperatePrivateAccess(prompt: OperatePrivateAccessPrompt, scope: HumanScope030, activationIds?: ReadonlySet<string>) {
  return sameHumanScope030(prompt, scope) && (!activationIds || activationIds.has(prompt.activationId));
}

export function OperatePrivateAccessCards({ scope, activationIds }: {
  scope: HumanScope030;
  activationIds?: ReadonlySet<string>;
}) {
  const prompts = useStore(operatePrivateAccess);
  return prompts.filter(prompt => matchesOperatePrivateAccess(prompt, scope, activationIds)).map(prompt =>
    <SecretRequestCard key={prompt.id} request={{ ...prompt, reason: prompt.step.join(' › '), reasonSource: 'workflow' }}
      onReply={values => replyToOperatePrivateAccess(prompt.id, values?.TOKEN ?? null)} />);
}
