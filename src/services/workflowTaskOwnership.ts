/** Engine-owned Tasks are projections, not independent chat/Git jobs. */
export function isWorkflowTaskOwned(task: { id: string; task_source?: string } | undefined, taskId = task?.id): boolean {
  return task?.task_source === 'agsdl' || !!taskId?.startsWith('task:agsdl:v1:');
}

export function assertLegacyTaskOwnership(task: { id: string; task_source?: string } | undefined, taskId = task?.id): void {
  if (isWorkflowTaskOwned(task, taskId)) {
    throw Object.assign(new Error('This Agent is controlled by its workflow.'), { code: 'NATIVE_WORKFLOW_OWNED' });
  }
}
