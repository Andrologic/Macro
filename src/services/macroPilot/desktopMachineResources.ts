import * as ipc from '../tauriIpc';
import type { MachineResourceSource } from './machineResources';

/** Native transport stays outside presentation and portable wire DTOs. */
export function desktopMachineResources(): MachineResourceSource {
  return {
    telemetry: async () => {
      const sample = await ipc.hostTelemetryRead();
      return { sample_id: sample.sampleId, observed_at: sample.observedAt, expires_at: sample.expiresAt,
        availability: sample.availability, reason: sample.reason, cpu_percent: sample.cpuPercent,
        memory_used_bytes: sample.memoryUsedBytes, memory_total_bytes: sample.memoryTotalBytes, reuseForMs: sample.reuseForMs };
    },
    // Code projects are gone, so no icon can be asked for. The contract keeps the field.
    projectKey: () => null,
    icon: async () => null,
  };
}
