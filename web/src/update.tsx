import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, type UpdateStatus } from "./api.ts";
import { UpdateModal } from "./components/UpdateModal.tsx";

export interface UpdateContextValue {
  /** Latest server-side update status (null until the first poll lands). */
  status: UpdateStatus | null;
  /** True for admins: only they can see or act on updates. */
  enabled: boolean;
  /** A "Check now" request is in flight. */
  checking: boolean;
  /** Open the update dialog (release notes, readiness, Update now). */
  open: () => void;
  /** Ask the server for a fresh GitHub check. */
  check: () => Promise<void>;
}

const UpdateContext = createContext<UpdateContextValue>({
  status: null,
  enabled: false,
  checking: false,
  open: () => {},
  check: async () => {},
});

/** Shared update state for the version badge, the update pill, the notification
 *  toast, and the Settings card - one poll, one dialog. */
export function UpdateProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [isOpen, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const pull = () => api.updateStatus().then((s) => { if (alive) setStatus(s); }).catch(() => {});
    pull();
    // The server re-checks GitHub hourly, and right away when this poll finds the
    // last check stale; pick that background result up shortly after.
    const soon = setTimeout(pull, 20_000);
    const every = setInterval(pull, 5 * 60_000);
    const onVisible = () => { if (document.visibilityState === "visible") pull(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearTimeout(soon);
      clearInterval(every);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled]);

  const check = useCallback(async () => {
    setChecking(true);
    try {
      setStatus(await api.updateCheck());
    } catch {
      /* the dialog/card keep showing the last known status */
    } finally {
      setChecking(false);
    }
  }, []);

  const open = useCallback(() => setOpen(true), []);
  const value = useMemo(() => ({ status, enabled, checking, open, check }), [status, enabled, checking, open, check]);

  return (
    <UpdateContext.Provider value={value}>
      {children}
      {enabled && isOpen && status && (
        <UpdateModal status={status} checking={checking} onCheck={check} onClose={() => setOpen(false)} />
      )}
    </UpdateContext.Provider>
  );
}

export function useUpdate(): UpdateContextValue {
  return useContext(UpdateContext);
}

/** Test seam: provide a fixed update context without polling the API. */
export function UpdateContextForTest({ value, children }: { value: UpdateContextValue; children: ReactNode }) {
  return <UpdateContext.Provider value={value}>{children}</UpdateContext.Provider>;
}

/** Short label for the offered release: "v0.1.26", or "new build" for a recut of the same version. */
export function updateLabel(status: UpdateStatus): string {
  return status.latestVersion && status.latestVersion !== status.current ? `v${status.latestVersion}` : "new build";
}
