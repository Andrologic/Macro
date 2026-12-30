import { useEffect } from 'react';
import { useMacroServerStore } from '../../stores/useMacroServerStore';
import { openServerItem } from '../../services/operateWorkspace';
import OperateNavigator from './OperateNavigator';

/** Local work, and the personal server when one is connected. */
export default function OperateServerNavigator() {
  const operate = useMacroServerStore(state => state.operate);
  useEffect(() => operate?.watch(), [operate]);
  return <OperateNavigator server={operate ?? undefined} onOpenServer={openServerItem} />;
}
