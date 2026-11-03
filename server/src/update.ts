import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import http from "node:http";
import { VERSION } from "./version.ts";
import { getSettings } from "./db.ts";
import { logEvent } from "./auth.ts";
import { UPDATE_API, UPDATE_IMAGE, verifyReleaseImage } from "./provenance.ts";

// Where releases are announced. Tests may override the API endpoint (NGINUX_UPDATE_API),
// but image identity remains fixed to the upstream repository and signed release
// workflow: a release tag is selected from GitHub, then provenance.ts verifies its
// signed attestation (no GitHub token needed) and supplies the immutable digest.
export { UPDATE_IMAGE };
const RELEASE_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const COMMIT_RE = /^[0-9a-f]{40}$/i;
// Baked at image build time (release workflow passes the commit SHA). Lets the
// checker detect "same version number, newer build" - without it only version
// bumps are detectable.
export const BUILD_SHA = process.env.NGINUX_BUILD_SHA ?? "";
const DOCKER_SOCK = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
/** Background release check cadence. */
const CHECK_INTERVAL_MS = 3600_000;
/** An admin opening the app refreshes a result older than this (in the background). */
const STALE_MS = 15 * 60_000;
/** "Check now" floor: each check spends 2 of GitHub's 60 anonymous API calls per hour. */
const MANUAL_CHECK_MIN_GAP_MS = 10_000;
const UA = { "User-Agent": `nginux/${VERSION}`, Accept: "application/vnd.github+json" };

/** Docker socket reachability: not mounted, mounted but this user can't open it,
 *  mounted but Docker didn't answer, or usable for a one-click update. */
export type SocketState = "missing" | "denied" | "error" | "ok";
/** Signature check of the offered release image. */
export type VerifyState = "unknown" | "verified" | "failed";

export interface UpdateState {
  current: string;
  buildSha: string;
  latestTag: string | null;
  latestVersion: string | null;
  latestSha: string | null;
  releaseName: string | null;
  notes: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  available: boolean;
  /** true when the running build can replace itself (docker socket mounted + alive) */
  canSelfUpdate: boolean;
  /** why canSelfUpdate is (not) true - drives the one-click readiness checklist */
  socket: SocketState;
  /** token-free Sigstore verification of the offered release image */
  verify: VerifyState;
  verifyError: string | null;
  image: string;
  checkedAt: string | null;
  checkError: string | null;
  /** idle | pulling | handing-off | failed - the apply lifecycle */
  applyState: "idle" | "pulling" | "handing-off" | "failed";
  applyError: string | null;
  simulated: boolean;
}

const state: UpdateState = {
  current: VERSION,
  buildSha: BUILD_SHA,
  latestTag: null,
  latestVersion: null,
  latestSha: null,
  releaseName: null,
  notes: null,
  releaseUrl: null,
  publishedAt: null,
  available: false,
  canSelfUpdate: false,
  socket: "missing",
  verify: "unknown",
  verifyError: null,
  image: UPDATE_IMAGE,
  checkedAt: null,
  checkError: null,
  applyState: "idle",
  applyError: null,
  simulated: false,
};

export function getSocketState(): SocketState {
  return state.socket;
}

/** "1.2.10" vs "1.2.9" - numeric per-segment compare; returns >0 when a > b.
 *  Exported for regression tests (release-detection is the trigger for a self-update). */
export function semverCompare(a: string, b: string): number {
  const pa = a.replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Validate the exact release-tag grammar produced by release.yml. */
export function releaseVersion(tag: string): string | null {
  const match = RELEASE_TAG_RE.exec(tag);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
}

export function releaseImage(tag: string): string {
  if (!releaseVersion(tag)) throw new Error(`Invalid release tag: ${tag}`);
  return `${UPDATE_IMAGE}:${tag}`;
}

async function ghJson(path: string): Promise<Record<string, unknown> | null> {
  const res = await fetch(`${UPDATE_API}${path}`, { headers: UA, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${path}`);
  return (await res.json()) as Record<string, unknown>;
}

// `${tag}@${sha}` of the last release image that passed verification, so the
// check that offers an update and the click that applies it verify only once.
let verifiedKey: string | null = null;

/** Verify the offered release (cached per tag + commit). Returns the digest-pinned
 *  image reference, or null with the reason recorded in state.verifyError. */
async function verifyCandidate(tag: string, sha: string): Promise<string | null> {
  const key = `${tag}@${sha.toLowerCase()}`;
  if (verifiedKey === key && state.verify === "verified") return state.image;
  try {
    const image = await verifyReleaseImage(tag, sha);
    state.image = image;
    state.verify = "verified";
    state.verifyError = null;
    verifiedKey = key;
    return image;
  } catch (e) {
    state.image = UPDATE_IMAGE;
    state.verify = "failed";
    state.verifyError = e instanceof Error ? e.message : String(e);
    verifiedKey = null;
    return null;
  }
}

async function runCheck(): Promise<UpdateState> {
  try {
    const rel = await ghJson("/releases/latest");
    const tag = String(rel?.tag_name ?? "");
    const latest = releaseVersion(tag);
    if (!latest) throw new Error("Release feed tag must be canonical semver (vMAJOR.MINOR.PATCH).");
    const commit = await ghJson(`/commits/${encodeURIComponent(tag)}`);
    const latestSha = String(commit?.sha ?? "");
    if (!COMMIT_RE.test(latestSha)) throw new Error("Release tag did not resolve to a full Git commit SHA.");
    state.latestTag = tag;
    state.latestVersion = latest;
    state.latestSha = latestSha.toLowerCase();
    state.releaseName = String(rel?.name ?? tag);
    state.notes = String(rel?.body ?? "").slice(0, 4000) || null;
    // The UI renders this as a link: only accept the canonical GitHub release URL shape.
    const relUrl = String(rel?.html_url ?? "");
    state.releaseUrl = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/tag\/[A-Za-z0-9_.-]+$/.test(relUrl) ? relUrl : null;
    state.publishedAt = String(rel?.published_at ?? "") || null;

    const cmp = semverCompare(latest, VERSION);
    if (cmp > 0) {
      state.available = true;
    } else if (cmp === 0 && BUILD_SHA) {
      // Same version number - compare the tag's commit to the running build.
      state.available = !!state.latestSha && !state.latestSha.startsWith(BUILD_SHA) && !BUILD_SHA.startsWith(state.latestSha);
    } else {
      state.available = false;
    }
    state.checkError = null;
    state.simulated = false;
  } catch (e) {
    state.checkError = e instanceof Error ? e.message : String(e);
  }
  state.checkedAt = new Date().toISOString();
  await probeSocket();
  if (!state.checkError) {
    if (state.available && state.latestTag && state.latestSha) {
      // Check the signature up front so the UI can show "verified" (or why not)
      // before anyone clicks Update.
      await verifyCandidate(state.latestTag, state.latestSha);
    } else {
      state.verify = "unknown";
      state.verifyError = null;
    }
  }
  return state;
}

let inflight: Promise<UpdateState> | null = null;

/** Refresh release metadata (single-flight: concurrent callers share one check). */
export function checkForUpdate(): Promise<UpdateState> {
  inflight ??= runCheck().finally(() => { inflight = null; });
  return inflight;
}

let lastManualCheck = 0;

/** The UI's "Check now": a fresh check, rate-limited so repeated clicks can't burn
 *  through GitHub's anonymous API quota. */
export async function checkNow(): Promise<UpdateState> {
  if (inflight) return inflight;
  if (Date.now() - lastManualCheck < MANUAL_CHECK_MIN_GAP_MS) return state;
  lastManualCheck = Date.now();
  return checkForUpdate();
}

/** Admin status poll hook: kick off a background check when the last one is stale,
 *  so a new release shows up within minutes of opening the app. */
export function refreshIfStale(): void {
  if (process.env.NGINUX_UPDATE_AUTOCHECK === "0" || inflight || !getSettings().updateCheckEnabled) return;
  const last = state.checkedAt ? Date.parse(state.checkedAt) : 0;
  if (Date.now() - last >= STALE_MS) void checkForUpdate();
}

/** Dev-only: pretend the current build is stale so the UI flow can be exercised
 *  without waiting for a real newer release. Refused in production. */
export async function simulateStaleBuild(): Promise<UpdateState> {
  await checkForUpdate();
  if (!state.available) {
    state.available = true;
    state.latestSha = state.latestSha ?? "0000000simulated";
    state.simulated = true;
  }
  return state;
}

export function updateStatus(): UpdateState {
  return state;
}

export function startUpdateChecker(): void {
  const tick = () => {
    if (!getSettings().updateCheckEnabled) return;
    void checkForUpdate();
  };
  // Report one-click readiness right away, before the first GitHub check.
  void probeSocket();
  setTimeout(tick, 15_000).unref?.();
  setInterval(tick, CHECK_INTERVAL_MS).unref?.();
  // Tidy up any finished updater containers from a previous self-update.
  void sweepUpdaters();
}

// ---------------- Docker Engine API (over the optional socket mount) ----------------

function dockerReq<T = unknown>(method: string, path: string, body?: unknown, timeoutMs = 10_000): Promise<{ status: number; body: T }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      socketPath: DOCKER_SOCK,
      method,
      path,
      headers: { Host: "docker", "Content-Type": "application/json", ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}) },
      timeout: timeoutMs,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: unknown = text;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* keep raw text */ }
        resolve({ status: res.statusCode ?? 0, body: parsed as T });
      });
    });
    req.on("timeout", () => { req.destroy(new Error("Docker API timed out")); });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** Classify the Docker socket: an unreadable mount (EACCES) is reported separately
 *  so the UI can say "mounted, but NginUX can't open it" instead of "not mounted". */
export async function dockerProbe(): Promise<SocketState> {
  if (process.platform !== "linux" || !existsSync(DOCKER_SOCK)) return "missing";
  try {
    const r = await dockerReq("GET", "/_ping", undefined, 2000);
    return r.status === 200 ? "ok" : "error";
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return code === "EACCES" || code === "EPERM" ? "denied" : "error";
  }
}

async function probeSocket(): Promise<SocketState> {
  state.socket = await dockerProbe();
  state.canSelfUpdate = state.socket === "ok";
  return state.socket;
}

async function dockerAlive(): Promise<boolean> {
  return (await dockerProbe()) === "ok";
}

const MANUAL_UPDATE = "docker compose pull && docker compose up -d";

/** Plain-language reason a one-click update can't run, with the manual fallback. */
export function socketHelp(socket: SocketState): string {
  if (socket === "denied") {
    return "The Docker socket is mounted, but NginUX's user can't open it. Restart the container on this version " +
      "so NginUX can join the socket's group (or set PUID=0). For now, update manually: " + MANUAL_UPDATE;
  }
  if (socket === "error") return `The Docker socket is mounted but Docker didn't answer. Update manually: ${MANUAL_UPDATE}`;
  return "The Docker socket isn't mounted, so NginUX can't update itself. Mount /var/run/docker.sock " +
    `into the container (see docker-compose.yml) or update manually: ${MANUAL_UPDATE}`;
}

/** Pull an image, consuming the progress stream until completion. */
export function dockerPullTarget(imageRef: string): { image: string; tag: string } {
  const slash = imageRef.lastIndexOf("/");
  const at = imageRef.lastIndexOf("@");
  const idx = imageRef.lastIndexOf(":");
  if (at > slash) return { image: imageRef.slice(0, at), tag: imageRef.slice(at + 1) };
  if (idx > slash) return { image: imageRef.slice(0, idx), tag: imageRef.slice(idx + 1) };
  throw new Error("Docker pull requires an explicit tag or digest.");
}

function dockerPull(imageRef: string, timeoutMs = 300_000): Promise<void> {
  const { image, tag } = dockerPullTarget(imageRef);
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath: DOCKER_SOCK,
      method: "POST",
      path: `/images/create?fromImage=${encodeURIComponent(image)}&tag=${encodeURIComponent(tag)}`,
      headers: { Host: "docker" },
      timeout: timeoutMs,
    }, (res) => {
      let failed = "";
      res.on("data", (c: Buffer) => {
        // progress stream: one JSON object per line; an "error" line means the pull failed
        for (const line of c.toString("utf8").split("\n")) {
          if (!line.trim()) continue;
          try {
            const j = JSON.parse(line) as { error?: string };
            if (j.error) failed = j.error;
          } catch { /* partial line across chunks - progress only, safe to skip */ }
        }
      });
      res.on("end", () => {
        if (res.statusCode !== 200 || failed) reject(new Error(failed || `Pull failed (HTTP ${res.statusCode})`));
        else resolve();
      });
    });
    req.on("timeout", () => req.destroy(new Error("Image pull timed out")));
    req.on("error", reject);
    req.end();
  });
}

/** The container id we are running inside (docker sets the hostname to the
 *  short id by default; fall back to cgroup/mountinfo parsing). */
async function selfContainerId(): Promise<string | null> {
  const short = hostname();
  if (/^[0-9a-f]{12}$/i.test(short)) {
    try {
      const r = await dockerReq<{ Id?: string }>("GET", `/containers/${short}/json`, undefined, 4000);
      if (r.status === 200 && r.body?.Id) return r.body.Id;
    } catch { /* fall through to mountinfo */ }
  }
  for (const file of ["/proc/self/mountinfo", "/proc/self/cgroup"]) {
    try {
      const m = readFileSync(file, "utf8").match(/containers\/([0-9a-f]{64})/);
      if (m) return m[1];
    } catch { /* not available */ }
  }
  return null;
}

/** Remove exited nginux-updater-* containers left behind by past updates. */
async function sweepUpdaters(): Promise<void> {
  if (!(await dockerAlive())) return;
  try {
    const r = await dockerReq<Array<{ Id: string; Names: string[]; State: string }>>(
      "GET", `/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify({ name: ["nginux-updater-"] }))}`, undefined, 5000);
    if (r.status !== 200 || !Array.isArray(r.body)) return;
    for (const c of r.body) {
      if (c.State !== "running") await dockerReq("DELETE", `/containers/${c.Id}?force=true`, undefined, 5000);
    }
  } catch { /* purely cosmetic cleanup */ }
}

/**
 * One-click self-update: verify and pull the new image by digest, then hand off
 * to a short-lived updater container created from the CURRENT trusted image.
 * It stops this container, recreates it with the same configuration on the
 * verified image, waits for it to become healthy, and rolls back if not.
 */
export async function applyUpdate(actor: string): Promise<{ ok: boolean; message: string }> {
  const socket = await probeSocket();
  if (socket !== "ok") return { ok: false, message: socketHelp(socket) };
  if (state.applyState === "pulling" || state.applyState === "handing-off") {
    return { ok: false, message: "An update is already in progress." };
  }
  const selfId = await selfContainerId();
  if (!selfId) {
    state.applyState = "failed";
    state.applyError = "Couldn't determine this container's id.";
    return { ok: false, message: `Couldn't determine this container's id - update manually: ${MANUAL_UPDATE}` };
  }

  // Refresh release metadata at the security boundary. Never install from stale
  // UI state, and always bind the release tag to its full source commit.
  const checked = await checkForUpdate();
  if (checked.checkError || !checked.latestTag || !checked.latestSha) {
    const message = checked.checkError ?? "Latest release metadata was incomplete.";
    state.applyState = "failed";
    state.applyError = message;
    return { ok: false, message };
  }
  if (!checked.available) return { ok: false, message: "No newer verified release is available." };

  try {
    state.applyState = "pulling";
    state.applyError = null;
    // Token-free Sigstore check (normally already done by the check above).
    const verifiedImage = await verifyCandidate(checked.latestTag, checked.latestSha);
    if (!verifiedImage) throw new Error(state.verifyError ?? "The release image's signature couldn't be verified.");
    logEvent({ type: "system.update_started", severity: "notice", actor, summary: `Self-update to ${state.latestVersion} started`, ip: "", meta: { image: verifiedImage } });
    await dockerPull(verifiedImage);

    // The helper gets the root-equivalent Docker socket, so run the updater code
    // from our current trusted image rather than from the candidate being installed.
    const current = await dockerReq<{ Image?: string; message?: string }>("GET", `/containers/${selfId}/json`, undefined, 5000);
    const trustedImageId = current.body?.Image ?? "";
    if (current.status !== 200 || !/^sha256:[0-9a-f]{64}$/i.test(trustedImageId)) {
      throw new Error(`Couldn't resolve the current trusted image id: ${current.body?.message ?? `HTTP ${current.status}`}`);
    }

    // Override the entrypoint so the trusted image runs only the updater script.
    state.applyState = "handing-off";
    const name = `nginux-updater-${Date.now()}`;
    const create = await dockerReq<{ Id?: string; message?: string }>("POST", `/containers/create?name=${name}`, {
      Image: trustedImageId,
      Entrypoint: ["node"],
      Cmd: ["/app/server/updater.mjs"],
      Env: [`NGINUX_OLD_ID=${selfId}`, `NGINUX_NEW_IMAGE=${verifiedImage}`],
      HostConfig: {
        Binds: [`${DOCKER_SOCK}:/var/run/docker.sock`],
        AutoRemove: false, // keep it around so `docker logs` can tell the story if something goes wrong
        RestartPolicy: { Name: "no" },
      },
    }, 15_000);
    if (create.status !== 201 || !create.body?.Id) {
      throw new Error(`Couldn't create the updater container: ${create.body?.message ?? `HTTP ${create.status}`}`);
    }
    const start = await dockerReq<{ message?: string }>("POST", `/containers/${create.body.Id}/start`, undefined, 15_000);
    if (start.status !== 204) throw new Error(`Couldn't start the updater container: ${start.body?.message ?? `HTTP ${start.status}`}`);

    // From here the updater stops this container; the HTTP response races the
    // shutdown, which is fine - the UI polls /api/health until we're back.
    return { ok: true, message: "New image pulled - restarting onto it now. This page will reconnect automatically." };
  } catch (e) {
    state.applyState = "failed";
    state.applyError = e instanceof Error ? e.message : String(e);
    logEvent({ type: "system.update_failed", severity: "warn", actor, summary: "Self-update failed before handoff", ip: "", meta: { error: state.applyError } });
    return { ok: false, message: state.applyError };
  }
}
