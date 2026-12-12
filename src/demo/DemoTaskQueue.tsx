import TaskQueue from '../components/tasks/TaskQueue';
import { DEMO_MACRO_LIBRARY_ID } from './macroBlueprintLibrary';
const excludedProjectIds = [DEMO_MACRO_LIBRARY_ID];

export default function DemoTaskQueue(props: React.ComponentProps<typeof TaskQueue>) {
  return <TaskQueue {...props} excludedProjectIds={excludedProjectIds} />;
}
