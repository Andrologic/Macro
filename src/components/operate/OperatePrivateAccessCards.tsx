import { useStore } from 'zustand';
import { sameHumanScope030 } from '../../services/agsdl/humanRequests030';
import { operatePrivateAccess, replyToOperatePrivateAccess } from '../../services/operatePrivateAccess';
import type { HumanScope030 } from '../../types/generated/ipc';
import { PrivateAccessCard } from '../ui/PrivateAccessCard';

export function OperatePrivateAccessCards({ scope, activationIds }: {
  scope: HumanScope030;
  activationIds?: ReadonlySet<string>;
}) {
  const prompts = useStore(operatePrivateAccess);
  return prompts.filter(prompt => sameHumanScope030(prompt, scope) &&
    (!activationIds || activationIds.has(prompt.activationId))).map(prompt =>
    <PrivateAccessCard key={prompt.id} request={{ ...prompt, reason: prompt.step.join(' › ') }}
      onReply={value => replyToOperatePrivateAccess(prompt.id, value)} />);
}
