import { useEffect, useState } from "react";
import { architectLaunch } from "../../../services/ipc/architectLaunch";
import { open } from "../../../services/tauriDialog";

/** Parent folder where each manual launch gets its own subfolder. */
export function useLaunchFolder() {
  const [folder, setFolder] = useState<Awaited<ReturnType<typeof architectLaunch.getAutomaticFolder>>>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    void architectLaunch.getAutomaticFolder().then(
      value => { if (active) setFolder(value); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, []);

  const changeFolder = async (reset: boolean) => {
    setBusy(true);
    try {
      const path = reset ? null : await open({ directory: true });
      if (reset || path) {
        setFolder(await architectLaunch.setAutomaticFolder(path));
        setFailed(false);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return { folder, busy, failed, changeFolder };
}
