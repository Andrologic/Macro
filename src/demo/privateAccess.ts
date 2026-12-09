export const demoPrivateAccess = {
  sceneId: 'private-access',
  runId: 'demo-run-private-access',
  requestId: 'request-private-access',
  instanceId: 'thread-auditor',
  allow: 'Autoriser',
  decline: 'Refuser',
  request: {
    toolName: 'read_status',
    serverId: 'catalogue-registry',
    destination: 'https://catalogue.example.test/mcp',
    reason: 'Consulter l’état du service de catalogue.',
    argumentsText: '{}',
  },
} as const;
