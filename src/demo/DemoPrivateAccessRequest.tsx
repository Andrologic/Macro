import { useEffect, useState } from 'react';
import { HumanRequests030 } from '../components/agsdl/HumanRequests030';
import { useAgsdlTranslation } from '../components/agsdl/useAgsdlTranslation';
import { createNativeHumanRequestClient030, readHumanFacts030 } from '../services/agsdl/humanReadAccess030';
import { readExecutionSnapshot030 } from '../services/ipc/agsdlExecution030';
import { useTaskStore } from '../stores/useTaskStore';
import { demoPrivateAccess } from './privateAccess';

async function loadRequest() {
  const { source, systemStartId } = await readExecutionSnapshot030(demoPrivateAccess.runId);
  const scope = { source, systemStartId };
  return {
    requests: await readHumanFacts030(scope),
    client: createNativeHumanRequestClient030(scope, window.sessionStorage),
  };
}

export default function DemoPrivateAccessRequest() {
  const { t } = useAgsdlTranslation();
  const [read, setRead] = useState<Awaited<ReturnType<typeof loadRequest>> | 'failed'>();
  useEffect(() => {
    let active = true;
    void loadRequest().then(
      value => { if (active) setRead(value); },
      () => { if (active) setRead('failed'); },
    );
    return () => { active = false; };
  }, []);

  return <div className="max-h-[45%] shrink-0 overflow-y-auto border-b border-border p-3">
    {read === 'failed' ? <p role="alert" className="text-xs">{t('agsdl.run030.readFailed')}</p>
      : read ? <HumanRequests030 requests={read.requests} client={read.client}
          onRequestUpdated={() => { void useTaskStore.getState().refreshFromPlan({ restoreSelection: false }).catch(() => {}); }} />
        : <p role="status" className="text-xs">{t('agsdl.human030.loading')}</p>}
  </div>;
}
