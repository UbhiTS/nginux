import type {
  ApplyResult,
  ConfigPreview,
  Preset,
  ProxyHost,
  SecurityProfile,
  Settings,
  Topology,
  Traffic,
} from "./types.ts";

export interface AppNotification {
  id: string;
  severity: "critical" | "warning" | "info";
  title: string;
  message: string;
  dismissible: boolean;
  /** Optional in-app action rendered as a toast button ("update" opens the update dialog). */
  action?: "update";
}

export const AUTH_REQUIRED_EVENT = "nginux:auth-required";
export const SUDO_REQUIRED_EVENT = "nginux:sudo-required";

export interface SudoEventDetail {
  message: string;
  resolve: () => void;
  reject: (err: Error) => void;
}

const LOGIN_PATHS = new Set(["/auth/login", "/auth/webauthn/login/options", "/auth/webauthn/login/verify"]);

async function req<T>(path: string, init?: RequestInit, retried = false): Promise<T> {
  const headers = new Headers(init?.headers);
  // Only declare a JSON body when we're actually sending one. Otherwise Fastify
  // rejects bodyless requests (every DELETE, and action POSTs like logout/renew)
  // with 400 "Body cannot be empty when content-type is set to 'application/json'".
  if (init?.body != null && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(`/api${path}`, { ...init, headers });
  if (!res.ok) {
    // If a live session expires (or the container is replaced with a fresh data
    // volume), leave the stale authenticated shell and return to sign-in. Login
    // itself intentionally uses 401 for bad credentials, so don't rebroadcast it.
    if (res.status === 401 && !LOGIN_PATHS.has(path) && typeof window !== "undefined") {
      window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
    }
    let detail = res.statusText;
    let sudoRequired = false;
    try {
      const body = await res.json();
      sudoRequired = body?.sudoRequired === true;
      detail = typeof body.error === "string"
        ? body.error
        : body.error
          ? JSON.stringify(body.error)
          : detail;
    } catch {
      /* ignore */
    }
    // Long-session step-up ("sudo"): when a crown-jewel mutation asks for fresh
    // identity confirmation and SudoModal is mounted (calls preventDefault), wait
    // for confirmation and transparently replay the original request once.
    if (res.status === 403 && !retried && sudoRequired && path !== "/auth/sudo" && typeof window !== "undefined") {
      let resolve!: () => void;
      let reject!: (err: Error) => void;
      const wait = new Promise<void>((resFn, rejFn) => {
        resolve = resFn;
        reject = rejFn;
      });
      const ev = new CustomEvent<SudoEventDetail>(SUDO_REQUIRED_EVENT, {
        cancelable: true,
        detail: { message: detail, resolve, reject },
      });
      if (!window.dispatchEvent(ev)) {
        await wait;
        return req<T>(path, init, true);
      }
    }
    throw new Error(detail);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export const api = {
  health: () => req<{ status: string; version: string }>("/health"),
  listHosts: () => req<ProxyHost[]>("/hosts"),
  getHost: (id: string) => req<ProxyHost>(`/hosts/${id}`),
  createHost: (body: Partial<ProxyHost>) =>
    req<{ host: ProxyHost; apply: ApplyResult }>("/hosts", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateHost: (id: string, body: Partial<ProxyHost>) =>
    req<{ host: ProxyHost; apply: ApplyResult }>(`/hosts/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteHost: (id: string) =>
    req<{ ok: boolean; apply: ApplyResult }>(`/hosts/${id}`, { method: "DELETE" }),
  // Apply one action to many services with a single reload.
  batchHosts: (ids: string[], action: "enable" | "disable" | "maintenance-on" | "maintenance-off" | "delete") =>
    req<{ affected: number; apply: ApplyResult }>("/hosts/batch", { method: "POST", body: JSON.stringify({ ids, action }) }),
  // Security profiles: reusable named bundles of security fields.
  securityProfiles: () => req<SecurityProfile[]>("/security-profiles"),
  createSecurityProfile: (name: string, description: string, fields: Record<string, unknown>) =>
    req<SecurityProfile>("/security-profiles", { method: "POST", body: JSON.stringify({ name, description, fields }) }),
  deleteSecurityProfile: (id: string) => req<{ ok: boolean }>(`/security-profiles/${id}`, { method: "DELETE" }),
  applySecurityProfile: (id: string, ids: string[]) =>
    req<{ affected: number; apply: ApplyResult }>(`/security-profiles/${id}/apply`, { method: "POST", body: JSON.stringify({ ids }) }),
  // Dry-run the nginx-config change a create/update/delete would produce, without
  // writing or reloading. Powers the "see exactly what changes" preview.
  previewConfig: (body: { mode: "create" | "update" | "delete"; id?: string; host?: Partial<ProxyHost> }) =>
    req<ConfigPreview>("/config/preview", { method: "POST", body: JSON.stringify(body) }),
  hostConfig: (id: string) =>
    fetch(`/api/hosts/${id}/config`).then((r) => r.text()),
  testConnection: (host: string, port: number) =>
    req<{ reachable: boolean; message: string }>("/test-connection", {
      method: "POST",
      body: JSON.stringify({ host, port }),
    }),
  notifications: () => req<AppNotification[]>("/notifications"),
  dismissNotifications: (ids: string[]) =>
    req<{ ok: boolean; dismissed: string[] }>("/notifications/dismiss", {
      method: "POST",
      body: JSON.stringify({ ids }),
    }),
  presets: () => req<Preset[]>("/presets"),
  settings: () => req<Settings>("/settings"),
  saveSettings: (patch: Partial<Settings>) =>
    req<Settings>("/settings", { method: "PUT", body: JSON.stringify(patch) }),
  detectPublicIp: () => req<{ ip: string | null; country: string | null }>("/network/detect-ip"),
  searchIcons: (q: string) => req<{ name: string; url: string }[]>(`/icons?q=${encodeURIComponent(q)}`),
  topology: () => req<Topology>("/topology"),
  traffic: (range: string, metric: string = "requests", host?: string) =>
    req<Traffic>(`/traffic?range=${range}&metric=${metric}${host ? `&host=${encodeURIComponent(host)}` : ""}`),

  // ---- auth ----
  me: () => req<AuthUser>("/auth/me"),
  login: (
    username: string,
    password: string,
    token?: string,
    returnUrl?: string,
    opts?: { remember?: boolean; challengeId?: string; webauthnAssertion?: unknown },
  ) =>
    req<LoginResponse>("/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password, token, returnUrl, ...(opts ?? {}) }),
    }),
  logout: () => req<{ ok: boolean }>("/auth/logout", { method: "POST" }),
  changePassword: (currentPassword: string, newPassword: string) =>
    req<{ ok: boolean; user: AuthUser }>("/auth/change-password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
  twofaSetup: (password: string) => req<{ secret: string; otpauth: string }>("/auth/2fa/setup", { method: "POST", body: JSON.stringify({ password }) }),
  twofaVerify: (token: string) =>
    req<{ ok: boolean; backupCodes: string[] }>("/auth/2fa/verify", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),

  // ---- passkeys / security keys (WebAuthn) + step-up sudo ----
  webauthnLoginOptions: () =>
    req<{ challengeId: string; publicKey: Record<string, unknown> }>("/auth/webauthn/login/options", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  webauthnLoginVerify: (body: { challengeId: string; credential: unknown; remember?: boolean; returnUrl?: string }) =>
    req<{ user: AuthUser; redirectTo?: string }>("/auth/webauthn/login/verify", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  webauthnCredentials: () => req<WebauthnCredentialInfo[]>("/auth/webauthn/credentials"),
  webauthnRegisterOptions: (body?: {
    password?: string;
    attachment?: "platform" | "cross-platform" | "any";
    residentKey?: "required" | "preferred" | "discouraged";
  }) =>
    req<{ challengeId: string; publicKey: Record<string, unknown> }>("/auth/webauthn/register/options", {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    }),
  webauthnRegisterVerify: (body: { challengeId: string; name: string; credential: unknown }) =>
    req<{ ok: boolean; credential: WebauthnCredentialInfo; backupCodes: string[] | null; user: AuthUser }>(
      "/auth/webauthn/register/verify",
      { method: "POST", body: JSON.stringify(body) },
    ),
  renameWebauthnCredential: (id: string, name: string) =>
    req<{ ok: boolean; credential: WebauthnCredentialInfo }>(
      `/auth/webauthn/credentials/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify({ name }) },
    ),
  deleteWebauthnCredential: (id: string) =>
    req<{ ok: boolean; user: AuthUser }>(`/auth/webauthn/credentials/${encodeURIComponent(id)}`, { method: "DELETE" }),
  sudoOptions: () =>
    req<SudoOptionsResponse>("/auth/sudo/options", { method: "POST", body: JSON.stringify({}) }),
  sudoVerify: (body: { challengeId?: string; credential?: unknown; password?: string; token?: string }) =>
    req<{ ok: boolean; elevatedUntil: string }>("/auth/sudo", { method: "POST", body: JSON.stringify(body) }),

  // ---- users / security ----
  users: () => req<AuthUser[]>("/users"),
  createUser: (body: { username: string; password: string; role: string; email?: string; scope?: string }) =>
    req<AuthUser>("/users", { method: "POST", body: JSON.stringify(body) }),
  deleteUser: (id: string) => req<{ ok: boolean }>(`/users/${id}`, { method: "DELETE" }),
  updateUserRole: (id: string, role: string, scope?: string) =>
    req<AuthUser>(`/users/${id}/role`, { method: "PATCH", body: JSON.stringify({ role, scope }) }),
  adminSetUserPassword: (id: string, newPassword: string) =>
    req<{ ok: boolean }>(`/users/${id}/password`, { method: "POST", body: JSON.stringify({ newPassword }) }),
  resetUserTwofa: (id: string, currentPassword: string) =>
    req<{ ok: boolean }>(`/users/${id}/2fa/reset`, { method: "POST", body: JSON.stringify({ currentPassword }) }),
  // Profile avatar: `image` is a resized data URL; the server stores the bytes.
  uploadAvatar: (image: string) => req<{ ok: boolean }>("/users/me/avatar", { method: "POST", body: JSON.stringify({ image }) }),
  removeAvatar: () => req<{ ok: boolean }>("/users/me/avatar", { method: "DELETE" }),
  avatarUrl: (id: string, v = 0) => `/api/users/${encodeURIComponent(id)}/avatar${v ? `?v=${v}` : ""}`,
  sessions: () => req<Session[]>("/sessions"),
  revokeSession: (sid: string) => req<{ ok: boolean }>(`/sessions/${sid}`, { method: "DELETE" }),
  audit: (type?: string, limit = 50) =>
    req<AuditEvent[]>(`/audit?${type ? `type=${type}&` : ""}limit=${limit}`),
  securityOverview: () => req<SecurityOverview>("/security/overview"),
  exposure: () => req<Exposure[]>("/security/exposure"),
  blockedAttempts: () => req<BlockedAttempts>("/security/blocked"),
  bans: () => req<Ban[]>("/bans"),
  addBan: (ip: string, reason?: string) => req<Ban>("/bans", { method: "POST", body: JSON.stringify({ ip, reason }) }),
  removeBan: (ip: string) => req<{ ok: boolean }>(`/bans/${encodeURIComponent(ip)}`, { method: "DELETE" }),

  // ---- certificates ----
  certificates: () => req<Certificate[]>("/certificates"),
  // Abortable + surfaces the failure `kind` (rate_limit/timeout/dns/...) so the
  // caller can decide whether a retry is worth attempting.
  issueCert: async (domain: string, method: string, signal?: AbortSignal): Promise<Certificate> => {
    const res = await fetch(`/api/certificates/${encodeURIComponent(domain)}/issue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method }),
      signal,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      // HTTP/2 leaves statusText empty, and a gateway timeout body may not be JSON -
      // fall back to the status code so the caller never gets a blank message.
      const fallback = res.statusText || `request failed (HTTP ${res.status})`;
      const err = new Error(body.error ? String(body.error) : fallback) as Error & { kind?: string };
      err.kind = body.kind ?? "other";
      throw err;
    }
    return res.json() as Promise<Certificate>;
  },
  renewCert: (domain: string) =>
    req<Certificate>(`/certificates/${encodeURIComponent(domain)}/renew`, { method: "POST" }),
  setCertAutoRenew: (domain: string, on: boolean) =>
    req<Certificate>(`/certificates/${encodeURIComponent(domain)}/autorenew`, {
      method: "PUT",
      body: JSON.stringify({ on }),
    }),
  certDetails: (domain: string) => req<CertDetails>(`/certificates/${encodeURIComponent(domain)}/details`),
  deleteCert: (domain: string) => req<{ ok: boolean }>(`/certificates/${encodeURIComponent(domain)}`, { method: "DELETE" }),
  importCerts: (files: { path: string; content: string }[]) =>
    req<CertImportResult>("/certificates/import", { method: "POST", body: JSON.stringify({ files }) }),
  acmeLog: (since: number) => req<AcmeActivity>(`/acme/log?since=${since}`),

  // ---- self-update ----
  updateStatus: () => req<UpdateStatus>("/update/status"),
  updateCheck: () => req<UpdateStatus>("/update/check", { method: "POST" }),
  updateApply: () => req<{ ok: boolean; message: string }>("/update/apply", { method: "POST" }),

  // ---- geoip (country lock) ----
  geoipStatus: () => req<GeoipStatus>("/geoip/status"),
  downloadGeoip: () => req<{ ok: boolean; status: GeoipStatus }>("/geoip/download", { method: "POST" }),
  deleteGeoip: () => req<{ ok: boolean }>("/geoip", { method: "DELETE" }),

  // ---- agents / MCP ----
  agentsOverview: () => req<AgentsOverview>("/agents/overview"),
  tools: () => req<ToolDef[]>("/agents/tools"),
  approvals: (status?: string) => req<Approval[]>(`/agents/approvals${status ? `?status=${status}` : ""}`),
  approve: (id: string) => req<Approval>(`/agents/approvals/${id}/approve`, { method: "POST" }),
  deny: (id: string) => req<Approval>(`/agents/approvals/${id}/deny`, { method: "POST" }),
  tokens: () => req<ApiToken[]>("/tokens"),
  createToken: (name: string, scopes: string[], trust: string) =>
    req<{ token: string; record: ApiToken }>("/tokens", {
      method: "POST",
      body: JSON.stringify({ name, scopes, trust }),
    }),
  revokeToken: (id: string) => req<{ ok: boolean }>(`/tokens/${id}`, { method: "DELETE" }),
  webhooks: () => req<Webhook[]>("/webhooks"),
  createWebhook: (url: string, events: string[]) =>
    req<{ webhook: Webhook; secret: string }>("/webhooks", {
      method: "POST",
      body: JSON.stringify({ url, events }),
    }),
  deleteWebhook: (id: string) => req<{ ok: boolean }>(`/webhooks/${id}`, { method: "DELETE" }),

  // ---- logs / metrics ----
  metricsSummary: (range?: string) => req<MetricsSummary>(`/metrics/summary${range ? `?range=${encodeURIComponent(range)}` : ""}`),
  hostMetrics: (domain: string, range: string) => req<MetricsSummary>(`/metrics/host/${encodeURIComponent(domain)}?range=${encodeURIComponent(range)}`),
  hostTraffic: (range: string, metric: string = "requests") => req<{ key: string; count: number }[]>(`/metrics/hosts?range=${range}&metric=${metric}`),
  hostStats: (range: string) => req<HostStat[]>(`/metrics/host-stats?range=${range}`),
  reachability: () => req<Reachability>("/network/reachability"),
  recentLogs: (filter?: string, limit = 200) =>
    req<LogEntry[]>(`/logs/recent?${filter ? `filter=${encodeURIComponent(filter)}&` : ""}limit=${limit}`),

  // ---- uptime ----
  uptime: (hostId: string) => req<Uptime>(`/hosts/${hostId}/uptime`),

  // ---- mTLS client certs ----
  clientCerts: (hostId: string) => req<ClientCert[]>(`/hosts/${hostId}/client-certs`),
  issueClientCert: (hostId: string, name: string) =>
    req<{ cert: string; key: string; record: ClientCert }>(`/hosts/${hostId}/client-certs`, { method: "POST", body: JSON.stringify({ name }) }),
  revokeClientCert: (hostId: string, certId: string) =>
    req<{ ok: boolean }>(`/hosts/${hostId}/client-certs/${certId}`, { method: "DELETE" }),

  // ---- config versioning / gitops / export ----
  configVersions: () => req<ConfigVersion[]>("/config/versions"),
  snapshotConfig: (label: string) => req<ConfigVersion>("/config/versions", { method: "POST", body: JSON.stringify({ label }) }),
  restoreVersion: (id: string) => req<{ restored: number }>(`/config/versions/${id}/restore`, { method: "POST" }),
  exportConfig: () => req<unknown>("/config/export"),
  importConfig: (conf: string) => req<{ imported: string[]; skipped: string[] }>("/config/import", { method: "POST", body: JSON.stringify({ conf }) }),
  previewImportConfig: (conf: string) =>
    req<{ toImport: { domain: string; forwardHost: string; forwardPort: number; ssl: boolean }[]; skipped: { domain: string; reason: string }[] }>("/config/import/preview", { method: "POST", body: JSON.stringify({ conf }) }),
  // Portable backup bundle: hosts + settings + bans + channels. With a passphrase
  // the whole bundle is AES-256-GCM encrypted and may carry real secrets.
  backupConfig: (passphrase?: string, includeSecrets = false) =>
    req<{ encrypted: boolean; blob?: unknown; bundle?: unknown }>("/config/backup", { method: "POST", body: JSON.stringify({ passphrase: passphrase || undefined, includeSecrets }) }),
  restoreConfig: (payload: { bundle?: unknown; blob?: unknown; passphrase?: string }) =>
    req<{ hosts: number; bans: number; channels: number; settings: number }>("/config/restore", { method: "POST", body: JSON.stringify(payload) }),
  gitLog: () => req<{ hash: string; date: string; message: string }[]>("/gitops/log"),

  // ---- notification channels ----
  channels: () => req<Channel[]>("/channels"),
  createChannel: (type: string, name: string, config: Record<string, string>, minSeverity = "info", events: string[] = ["*"]) =>
    req<Channel>("/channels", { method: "POST", body: JSON.stringify({ type, name, config, events, minSeverity }) }),
  setChannelEnabled: (id: string, enabled: boolean) =>
    req<{ ok: boolean }>(`/channels/${id}/enabled`, { method: "PUT", body: JSON.stringify({ enabled }) }),
  setChannelRouting: (id: string, patch: { events?: string[]; minSeverity?: string }) =>
    req<Channel>(`/channels/${id}/routing`, { method: "PUT", body: JSON.stringify(patch) }),
  deleteChannel: (id: string) => req<{ ok: boolean }>(`/channels/${id}`, { method: "DELETE" }),
  testChannel: (id: string) => req<{ ok: boolean; status: string }>(`/channels/${id}/test`, { method: "POST" }),
};

export interface HostStat {
  key: string;
  requests: number;
  bytesIn: number;
  bytesOut: number;
}

export interface Reachability {
  nginxUp: boolean;
  local80: boolean;
  local443: boolean;
  detectedPublicIp: string | null;
  configuredPublicIp: string;
  ipMismatch: boolean;
  ext80: boolean | null;
  ext443: boolean | null;
}

export interface CertImportResult {
  imported: { domain: string; notAfter: string; staging: boolean }[];
  skipped: { name: string; reason: string }[];
}

export interface UpdateStatus {
  current: string;
  buildSha: string;
  latestTag?: string | null;
  latestVersion: string | null;
  latestSha: string | null;
  releaseName: string | null;
  notes: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  available: boolean;
  canSelfUpdate: boolean;
  /** Docker socket: not mounted, mounted but unreadable by NginUX, not answering, or usable. */
  socket?: "missing" | "denied" | "error" | "ok";
  /** Signature check of the offered release image (GitHub build provenance via Sigstore). */
  verify?: "unknown" | "verified" | "failed";
  verifyError?: string | null;
  image: string;
  checkedAt: string | null;
  checkError: string | null;
  applyState: "idle" | "pulling" | "handing-off" | "failed";
  applyError: string | null;
  simulated: boolean;
}

export interface AcmeLogEntry {
  seq: number;
  ts: string;
  domain: string;
  level: "info" | "warn" | "error" | "debug";
  msg: string;
}
export interface AcmeActivity {
  entries: AcmeLogEntry[];
  lastSeq: number;
  busy: boolean;
}

export interface GeoipStatus {
  present: boolean;
  active: boolean;
  sizeBytes: number;
  updatedAt: string | null;
  countries: string[];
}

export interface CertDetails {
  subject: string;
  issuer: string;
  serialNumber: string;
  fingerprintSha256: string;
  sans: string[];
  notBefore: string;
  notAfter: string;
  signatureAlgorithm: string;
  publicKey: string;
  selfSigned: boolean;
}

export interface ConfigVersion {
  id: string;
  ts: string;
  label: string;
  actor: string;
  hostCount: number;
}

export interface ClientCert {
  id: string;
  hostId: string;
  name: string;
  serial: string;
  fingerprint: string;
  notAfter: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface Uptime {
  hostId: string;
  uptimePct: number;
  avgMs: number;
  lastCheck: string | null;
  bars: number[];
  incidents: { id: string; startedAt: string; endedAt: string | null }[];
}

export interface Channel {
  id: string;
  type: "ntfy" | "gotify" | "pushover" | "discord" | "slack" | "telegram" | "webhook" | "email";
  name: string;
  config: Record<string, string>;
  events: string[];
  minSeverity: "info" | "notice" | "warn" | "danger";
  enabled: boolean;
  lastStatus: string | null;
  createdAt: string;
}

export interface LogEntry {
  ts: string;
  host: string;
  method: string;
  path: string;
  status: number;
  bytes: number;
  ip: string;
  country: string;
  ua: string;
  ms: number;
}

export interface MetricsSummary {
  totalRequests: number;
  totalBytes: number;
  statusClass: { "2xx": number; "3xx": number; "4xx": number; "5xx": number };
  errorRate: number;
  p50: number;
  p95: number;
  topHosts: { key: string; count: number }[];
  topIps: { key: string; count: number; country: string }[];
  topPaths: { key: string; count: number }[];
  topCountries: { key: string; count: number; topIps: { ip: string; count: number }[] }[];
}

export interface AgentsOverview {
  agents: number;
  tools: number;
  pendingApprovals: number;
  webhooks: number;
}
export interface ToolDef {
  name: string;
  title: string;
  description: string;
  scope: string;
  tier: "read" | "low" | "medium" | "high";
  inputSchema: unknown;
}
export interface Approval {
  id: string;
  ts: string;
  agent: string;
  tool: string;
  args: Record<string, unknown>;
  tier: "read" | "low" | "medium" | "high";
  summary: string;
  status: "pending" | "executed" | "denied";
  result: unknown;
  decidedBy: string | null;
  decidedAt: string | null;
}
export interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  trust: "trusted" | "untrusted";
  createdAt: string;
  lastUsedAt: string | null;
  revoked: boolean;
}
export interface Webhook {
  id: string;
  url: string;
  events: string[];
  lastStatus: string | null;
  lastDeliveryAt: string | null;
  createdAt: string;
}

export interface Certificate {
  domain: string;
  status: "valid" | "expiring" | "expired" | "pending" | "error" | "none";
  issuer: string;
  method: "selfsigned" | "http-01" | "dns-01";
  notBefore: string | null;
  notAfter: string | null;
  sans: string[];
  wildcard: boolean;
  autoRenew: boolean;
  lastError: string | null;
  daysRemaining: number | null;
  updatedAt: string;
}

/** The certificate a host actually serves - its chosen `certDomain` (or its own
 *  domain) looked up in the cert store - or null when HTTPS is off / no match.
 *  This is the single source of truth for a host's cert status. Do NOT use
 *  host.certExpiresAt (it isn't kept in sync with the store). */
export function certForHost(
  host: { ssl: boolean; certDomain?: string; domain: string },
  certs: Certificate[],
): Certificate | null {
  if (!host.ssl) return null;
  return certs.find((c) => c.domain === (host.certDomain || host.domain)) ?? null;
}

export interface AuthUser {
  id: string;
  username: string;
  email: string;
  role: "admin" | "editor" | "readonly" | "scoped";
  scope: string;
  twofaEnabled: boolean;
  totpEnabled?: boolean;
  passkeyCount?: number;
  mustChangePassword: boolean;
  /** Computed: this manager must enroll in 2FA before continuing (policy). */
  mustEnable2fa?: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface LoginResponse {
  user?: AuthUser;
  twofaRequired?: boolean;
  totpAvailable?: boolean;
  backupCodesAvailable?: boolean;
  webauthnUnavailableReason?: string;
  webauthn?: { challengeId: string; publicKey: Record<string, unknown> };
  redirectTo?: string;
}

export interface WebauthnCredentialInfo {
  id: string;
  name: string;
  coseAlg: number;
  rpId: string;
  transports: string[];
  backedUp: boolean;
  userVerified: boolean;
  signCount: number;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface SudoOptionsResponse {
  elevated: boolean;
  methods: { webauthn: boolean; password: boolean; totpRequired: boolean; totpAvailable?: boolean };
  challengeId?: string;
  publicKey?: Record<string, unknown>;
  webauthnUnavailableReason?: string;
}

export interface Session {
  /** Non-secret public id used to revoke this session (the raw token is never sent). */
  sid: string;
  /** True for the caller's own session (revoking it signs you out). */
  current: boolean;
  userId: string;
  username: string;
  device: string;
  ip: string;
  lastActive: string;
  expiresAt?: string;
  remember?: boolean;
}

export interface AuditEvent {
  id: number;
  ts: string;
  type: string;
  severity: "info" | "notice" | "warn" | "danger";
  actor: string;
  summary: string;
  ip: string;
  meta: Record<string, unknown>;
}

export interface SecurityOverview {
  score: number;
  rating: string;
  exposed: number;
  unprotected: number;
  failedLogins24h: number;
  activeSessions: number;
  /** Docker socket: not mounted, mounted but unreadable, error, or usable (elevated mode). */
  dockerSocket?: "missing" | "denied" | "error" | "ok";
}

export interface BlockedAttempts {
  total: number;
  byCountry: { country: string; count: number }[];
  topIps: { ip: string; count: number; country: string }[];
  allowedCountries: string[];
}

export interface Ban {
  ip: string;
  reason: string;
  source: "manual" | "auto" | "geoip";
  createdAt: string;
  expiresAt: string | null;
}

export interface Exposure {
  id: string;
  name: string;
  iconUrl: string;
  domain: string;
  protocol: ProxyHost["protocol"];
  httpProtectionSupported: boolean;
  https: boolean;
  transportEncrypted: boolean;
  login: boolean;
  twofa: boolean;
  countryLock: boolean;
  wellProtected: boolean;
}
