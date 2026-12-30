import { create } from 'zustand';
import type { ServerDevices } from '../services/macroPilot/serverDevices';
import type { AcceptAccessResult } from '../services/macroPilot/serverSession';

interface ServerDevicesState {
  /** Rights given to other devices, null until the desktop session starts. */
  devices: ServerDevices | null;
  /** Let this computer reach a server that another device already uses. */
  joining: {
    accessCode(): Promise<{ code: string; check: string } | null>;
    acceptAccess(code: string): Promise<AcceptAccessResult>;
  } | null;
}

/** `composition/serverDevices.ts` is its only writer. */
export const useServerDevicesStore = create<ServerDevicesState>(() => ({ devices: null, joining: null }));
