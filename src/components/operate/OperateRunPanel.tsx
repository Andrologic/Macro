import { useEffect, useSyncExternalStore } from 'react';
import { operateMachine } from '../../services/operateWorkspace';
import { sameHumanScope030 } from '../../services/agsdl/humanRequests030';
import { retainedRunValue030 } from '../../services/agsdl/runtimeProjection030';
import {
  getWorkflowRunAccess030, subscribeWorkflowRunAccess030, workflowRunAccessSnapshot030,
  type WorkflowRunTarget030,
} from '../../services/workflowAgentTasks';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { WorkflowRunView030 } from '../agsdl/WorkflowRunView030';

export default function OperateRunPanel({ target, details }: { target: WorkflowRunTarget030; details?: boolean }) {
  const { t: runT } = useAgsdlTranslation();
  const registrations = useSyncExternalStore(subscribeWorkflowRunAccess030, workflowRunAccessSnapshot030, workflowRunAccessSnapshot030);
  const owner = target.scope.source.owner;
  const candidates = registrations.filter(({ scope, location }) => operateMachine(location) === target.machineId && scope.owner.projectId === owner.projectId &&
    scope.owner.planId === owner.planId && scope.owner.branch === owner.branch &&
    (target.conversationId === undefined || scope.conversationId === target.conversationId));
  const bundle = candidates.find(({ access }) => {
    const read = access.getSnapshot().runs[target.scope.systemStartId];
    const run = read && retainedRunValue030(read);
    return run && sameHumanScope030(run.capture, target.scope) && sameHumanScope030(run.state.scope, target.scope);
  }) ?? candidates.find(({ scope }) => scope.conversationId === target.conversationId);
  useEffect(() => {
    if (bundle || target.machineId !== undefined) return;
    try {
      getWorkflowRunAccess030({ owner, conversationId: target.conversationId });
    } catch { /* The panel reports unavailable access. */ }
  }, [target, owner, bundle]);

  return bundle
    ? <WorkflowRunView030 bundle={bundle} target={target} initialInstanceId={details ? undefined : target.instanceId}
        surface={details ? 'details' : 'chat'} />
    : <p role="status" className="p-3 text-xs">{runT('agsdl.shell030.unavailable')}</p>;
}
