export const classifyMicrophoneError = (error: unknown) => {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
      return { code: 'permission-denied' } as const;
    }
    if (error.name === 'NotFoundError' || error.name === 'DevicesNotFoundError') {
      return { code: 'microphone-missing' } as const;
    }
    if (error.name === 'NotReadableError' || error.name === 'TrackStartError') {
      return { code: 'microphone-unavailable' } as const;
    }
  }
  const detail = error instanceof Error ? error.message : undefined;
  if (detail?.includes('not supported')) return { code: 'recording-unsupported' } as const;
  return { code: 'microphone-unavailable', detail } as const;
};
