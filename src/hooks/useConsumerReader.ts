import { useEffect, useState, useSyncExternalStore } from 'react';
import { ConsumerReader, type ConsumerReaderPorts, type ReaderMode, type ReaderSnapshot } from '../services/macroPilot/consumerReader';
const initial: ReaderSnapshot = { phase: 'loading', error: null, choices: [], panels: [] };
const emptySubscribe = () => () => {};
export function useConsumerReader(ports: ConsumerReaderPorts | null, mode: ReaderMode = 'Chat') {
  const [session, setSession] = useState<{ ports: ConsumerReaderPorts; reader: ConsumerReader } | null>(null);
  const reader = session?.ports === ports && session.reader.mode === mode ? session.reader : null;
  const state = useSyncExternalStore(reader?.subscribe ?? emptySubscribe, reader?.getSnapshot ?? (() => initial));
  useEffect(() => {
    if (!ports) { setSession(null); return; }
    const current = new ConsumerReader(ports, mode);
    setSession({ ports, reader: current });
    const available = () => !document.hidden;
    current.setTransportOnline(navigator.onLine !== false); current.start(available());
    const changed = () => { current.setAvailable(available()); current.setTransportOnline(navigator.onLine !== false); };
    const suspend = () => current.setAvailable(false);
    window.addEventListener('pagehide', suspend); window.addEventListener('pageshow', changed);
    document.addEventListener('visibilitychange', changed); window.addEventListener('online', changed); window.addEventListener('offline', changed);
    return () => { window.removeEventListener('pagehide', suspend); window.removeEventListener('pageshow', changed); document.removeEventListener('visibilitychange', changed); window.removeEventListener('online', changed); window.removeEventListener('offline', changed); current.dispose(); };
  }, [ports, mode]);
  return { reader, state };
}
