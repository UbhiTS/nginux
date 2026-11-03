import { Icon } from "../icons.tsx";
import { updateLabel, useUpdate } from "../update.tsx";
import { UpdateReadiness, fmtDate, timeAgo } from "./UpdateModal.tsx";

/** Settings > Updates: installed vs latest, last check + Check now, and whether a
 *  one-click update can run (Docker socket + release signature). Admins only. */
export function UpdatesCard() {
  const { enabled, status, checking, check, open } = useUpdate();
  if (!enabled) return null;
  return (
    <>
      <div className="section-title"><span className="ch-t"><Icon.download /> Updates</span></div>
      <div className="card card-pad update-card" style={{ marginBottom: 20 }}>
        {!status ? (
          <div className="placeholder"><span className="spinner" /> Loading update status…</div>
        ) : (
          <>
            <div className="kv">
              <span className="k">Installed</span>
              <span className="mono">v{status.current}{status.buildSha ? ` · ${status.buildSha.slice(0, 7)}` : ""}</span>
            </div>
            <div className="kv">
              <span className="k">Latest release</span>
              <span>
                {status.available ? (
                  <span className="pill b"><Icon.download /> {updateLabel(status)} available</span>
                ) : status.latestVersion ? (
                  <span className="pill g"><Icon.check /> Up to date</span>
                ) : (
                  <span className="muted">Not checked yet</span>
                )}
                {status.available && status.publishedAt ? <span className="muted"> · {fmtDate(status.publishedAt)}</span> : null}
              </span>
            </div>
            <div className="kv">
              <span className="k">Last checked</span>
              <span>
                {timeAgo(status.checkedAt)}
                {status.checkError ? <span className="muted"> · couldn't reach GitHub</span> : null}
              </span>
            </div>
            <div style={{ marginTop: 12 }}>
              <UpdateReadiness status={status} />
            </div>
          </>
        )}
        <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 14 }}>
          <button className="btn" onClick={() => void check()} disabled={checking}>
            {checking ? <span className="spinner" /> : <Icon.refresh />}Check now
          </button>
          {status?.available && (
            <button className="btn btn-primary" onClick={open}>
              <Icon.download />{status.canSelfUpdate && status.verify !== "failed" ? "Update now" : "How to update"}
            </button>
          )}
        </div>
      </div>
    </>
  );
}
