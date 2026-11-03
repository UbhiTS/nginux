import { useEffect, useRef, useState } from "react";
import { api, type UpdateStatus } from "../api.ts";
import { Icon } from "../icons.tsx";

const MANUAL_UPDATE = "docker compose pull && docker compose up -d";

export function fmtDate(iso: string | null): string {
  return iso ? new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "";
}

/** "just now" / "5 mins ago" / "3 hrs ago" / "2 days ago". */
export function timeAgo(iso: string | null, now = Date.now()): string {
  if (!iso) return "never";
  const secs = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (!Number.isFinite(secs)) return "never";
  if (secs < 60) return "just now";
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} min${mins === 1 ? "" : "s"} ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs} hr${hrs === 1 ? "" : "s"} ago`;
  return `${Math.round(hrs / 24)} days ago`;
}

type Tone = "ok" | "bad" | "off";

function socketRow(status: UpdateStatus): { tone: Tone; title: string; detail: string } {
  const socket = status.socket ?? (status.canSelfUpdate ? "ok" : "missing");
  switch (socket) {
    case "ok":
      return { tone: "ok", title: "Docker socket connected", detail: "NginUX can pull the new image and restart itself onto it." };
    case "denied":
      return {
        tone: "bad",
        title: "Docker socket mounted, but NginUX can't open it",
        detail: "Restart the container on this version so NginUX joins the socket's group, or set PUID=0.",
      };
    case "error":
      return { tone: "bad", title: "Docker socket mounted, but Docker didn't answer", detail: "Check that Docker is running on the host." };
    default:
      return {
        tone: "off",
        title: "Docker socket not mounted",
        detail: "Uncomment the /var/run/docker.sock line in docker-compose.yml to enable one-click updates.",
      };
  }
}

function verifyRow(status: UpdateStatus): { tone: Tone; title: string; detail: string } {
  const verify = status.verify ?? "unknown";
  if (verify === "verified") {
    return {
      tone: "ok",
      title: "Release signature verified",
      detail: "Signed GitHub build provenance: built by NginUX's release workflow from the tagged commit.",
    };
  }
  if (verify === "failed") {
    return { tone: "bad", title: "Release signature check failed", detail: status.verifyError || "The release image couldn't be verified." };
  }
  return {
    tone: "off",
    title: "Release signature",
    detail: status.available ? "Checked before the update installs." : "Checked automatically when a new release is out.",
  };
}

/** One-click update readiness: Docker socket + release signature. */
export function UpdateReadiness({ status }: { status: UpdateStatus }) {
  const rows = [socketRow(status), verifyRow(status)];
  return (
    <ul className="readiness" aria-label="One-click update readiness">
      {rows.map((r) => (
        <li key={r.title} className={r.tone}>
          <span className="readiness-ic" aria-hidden="true">
            {r.tone === "ok" ? <Icon.check /> : r.tone === "bad" ? <Icon.alert /> : <Icon.info />}
          </span>
          <div>
            <div className="t">{r.title}</div>
            <div className="d">{r.detail}</div>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function UpdateModal({
  status,
  checking,
  onCheck,
  onClose,
}: {
  status: UpdateStatus;
  checking: boolean;
  onCheck: () => Promise<void>;
  onClose: () => void;
}) {
  // idle -> applying (pull runs server-side) -> restarting (poll /api/health) -> done | failed
  const [phase, setPhase] = useState<"idle" | "applying" | "restarting" | "failed">("idle");
  const [message, setMessage] = useState("");
  const pollRef = useRef<number | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => () => { if (pollRef.current) clearInterval(pollRef.current); }, []);
  useEffect(() => { dialogRef.current?.focus(); }, []);

  const busy = phase === "applying" || phase === "restarting";
  const canApply = status.available && status.canSelfUpdate && status.verify !== "failed";
  const sameVersion = !status.latestVersion || status.latestVersion === status.current;
  const title = !status.available
    ? "You're up to date"
    : sameVersion ? `A new v${status.current} build is available` : `NginUX v${status.latestVersion} is available`;

  const apply = async () => {
    setPhase("applying");
    setMessage("Verifying and pulling the new image… this can take a minute on a slow connection.");
    try {
      const res = await api.updateApply();
      if (!res.ok) { setPhase("failed"); setMessage(res.message); return; }
      // The updater is now replacing this container - wait through the blip.
      setPhase("restarting");
      setMessage("Image pulled. Restarting onto the new version…");
      let sawDown = false;
      const t0 = Date.now();
      pollRef.current = window.setInterval(async () => {
        try {
          const r = await fetch("/api/health", { signal: AbortSignal.timeout(1500) });
          if (!r.ok) { sawDown = true; return; }
          // Up again after the restart gap (or never visibly down on a fast box).
          if (sawDown || Date.now() - t0 > 12_000) {
            if (pollRef.current) clearInterval(pollRef.current);
            setMessage("Updated! Reloading…");
            setTimeout(() => window.location.reload(), 600);
          }
        } catch { sawDown = true; }
        if (Date.now() - t0 > 4 * 60_000 && pollRef.current) {
          clearInterval(pollRef.current);
          setPhase("failed");
          setMessage("This is taking longer than expected. If the UI doesn't come back, check `docker ps` and `docker logs nginux-updater-…` - a failed update rolls back to the previous version automatically.");
        }
      }, 2000);
    } catch (e) {
      setPhase("failed");
      setMessage(e instanceof Error ? e.message : "Update failed to start.");
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose()}>
      <div
        ref={dialogRef}
        className="card card-pad modal-card update-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="update-modal-title"
        tabIndex={-1}
        style={{ width: 560, maxWidth: "100%" }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => { if (e.key === "Escape" && !busy) onClose(); }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 2 }}>
          {status.available ? <Icon.download className="acct-ic" /> : <Icon.check className="acct-ic" />}
          <div id="update-modal-title" style={{ fontWeight: 650, fontSize: 15 }}>{title}</div>
        </div>
        <p className="muted" style={{ fontSize: 12.5, marginBottom: 12 }}>
          You're on v{status.current}{status.buildSha ? ` (build ${status.buildSha.slice(0, 7)})` : ""}.
          {status.available && status.publishedAt ? ` Released ${fmtDate(status.publishedAt)}.` : ""}
          {!status.available ? ` Last checked ${timeAgo(status.checkedAt)}.` : ""}
          {status.releaseUrl && <> <a href={status.releaseUrl} target="_blank" rel="noreferrer">Release page ↗</a></>}
        </p>

        {status.checkError && !busy && (
          <div className="info-line" role="status" style={{ marginBottom: 12, alignItems: "flex-start" }}>
            <Icon.alert /><span>Couldn't reach GitHub on the last check: {status.checkError}</span>
          </div>
        )}

        {status.available && status.notes && (
          <div className="code" style={{ maxHeight: 220, overflow: "auto", whiteSpace: "pre-wrap", fontSize: 12, lineHeight: 1.6, marginBottom: 14 }}>
            {status.notes}
          </div>
        )}

        {busy || phase === "failed" ? (
          <div className={`test-result ${phase === "failed" ? "bad" : "ok"}`} role="status" style={{ display: "flex", marginBottom: 6 }}>
            {busy ? <span className="spinner" /> : <Icon.x />}
            <div style={{ whiteSpace: "pre-wrap" }}>{message}</div>
          </div>
        ) : status.available ? (
          <>
            <UpdateReadiness status={status} />
            {canApply ? (
              <p className="muted" style={{ fontSize: 12.5, marginTop: 10 }}>
                One click: NginUX pulls the verified image, restarts onto it with the same settings, and rolls back
                automatically if the new version doesn't come up healthy. Expect a few seconds of downtime.
              </p>
            ) : (
              <div style={{ marginTop: 10 }}>
                <p className="muted" style={{ fontSize: 12.5, marginBottom: 8 }}>Update from the machine running NginUX:</p>
                <div className="code" style={{ fontSize: 12.5 }}>{MANUAL_UPDATE}</div>
              </div>
            )}
          </>
        ) : (
          <UpdateReadiness status={status} />
        )}

        <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 16 }}>
          {!status.available && (
            <button className="btn" onClick={() => void onCheck()} disabled={checking}>
              {checking ? <span className="spinner" /> : <Icon.refresh />}Check now
            </button>
          )}
          {canApply && phase !== "restarting" && (
            <button className="btn btn-primary" onClick={apply} disabled={busy}>
              {busy ? <span className="spinner" /> : null}Update now
            </button>
          )}
          <button className="btn btn-ghost" onClick={onClose} disabled={busy}>Close</button>
        </div>
      </div>
    </div>
  );
}
