import { randomUUID } from "node:crypto";
import { db, getSettings, maskSecretSettings, redactSettings, saveSettings, SECRET_SETTING_KEYS } from "./db.ts";
import { listEvents, listUsers, logEvent, scopedAllows, securityExposure, securityOverview, type User } from "./auth.ts";
import { createHost, deleteHost, getHost, getHostByDomain, getTopology, listHosts, updateHost } from "./repo.ts";
import { deleteCert, ensureCert, getCert, getCertDetails, issue, listCerts, setAutoRenew } from "./certs.ts";
import { applyConfig, generateHostConfig, generateSniPassthrough, generateStreamConfig, redactConfig } from "./nginx.ts";
import { deleteGeoipDb, downloadGeoipDb, geoipStatus, writeGeoipConf } from "./geoip.ts";
import { addBan, listBans, removeBan } from "./bans.ts";
import { issueClientCert, listClientCerts, revokeClientCert, writeClientCrl } from "./clientcerts.ts";
import { getUptime } from "./uptime.ts";
import { hostStats, recentLogs, rangeSummary as metricsRangeSummary, summary as metricsSummary, trafficSeries } from "./metrics.ts";
import { PRESETS } from "./presets.ts";
import type { AgentPrincipal, Scope } from "./tokens.ts";
import { isHostname, isIpOrCidr } from "./validate.ts";
import {
  controlPlaneTargetError,
  frontsControlPlane,
  hostInput,
  hostPatchInput,
  isControlPlaneDomain,
  normalizeProtocolFields,
  protocolCapabilityError,
  protocolSupportsHttpControls,
  publishesThisControlPlane,
} from "./hostschema.ts";
import { isSensitiveSettingsPatch, settingsInput } from "./settingsschema.ts";
import type { ProxyHost } from "./types.ts";

// Agents reach updateHost/createHost WITHOUT the REST zod schema, so validate
// here too. Fields an agent may never set via the generic update_service tool:
//  - raw-config / DB-managed (id, domain, customNginx, health, timestamps);
//  - security POSTURE fields. Weakening protection must not be possible through a
//    control-scope, auto-approvable edit. Raising the login gate has its own tool
//    (enable_login); lowering it requires the security scope + approval
//    (disable_login). The rest (mtls, countryLock, header/exploit toggles, IP
//    allow/deny) are admin-only via the REST UI - never via an agent tool.
const FORBIDDEN_TOOL_FIELDS = new Set([
  "id", "domain", "customNginx", "health", "certExpiresAt", "createdAt", "updatedAt",
  "requireLogin", "require2fa", "mtls", "countryLock", "securityHeaders", "hsts",
  "blockExploits", "ipAllow", "ipDeny",
  // Transport + TLS are admin/UI-only: `protocol`/`listenPort` could turn a login-gated
  // HTTP host into an un-gated TCP/UDP/SNI stream passthrough (no auth_request), and
  // `ssl:false` downgrades HTTPS→plaintext; `preset` can disable exploit-path blocking.
  // None may be changed via the low-trust agent path (security audit 2026-07-12).
  "protocol", "listenPort", "ssl", "upstreamTlsVerify", "preset",
  // `certDomain` selects WHICH private key nginx loads for the host (another host's
  // wildcard) - TLS posture, not management. (Security audit 2026-10-01.)
  "certDomain",
]);

/** Admin-level trust for the control-plane rules: an admin user, or a token holding
 *  the top-trust `security` scope. Approval-executed handlers receive NO principal
 *  and are therefore treated as non-admin (the approver's role is not inherited). */
function isAdminPrincipal(p: Principal | undefined): boolean {
  return p?.kind === "user" ? p.user.role === "admin" : !!p?.scopes.includes("security");
}

/** Throw when a proposed host would publish the control plane (static rule for
 *  everyone, live self-probe for non-admins). Mirrors rejectControlPlaneTarget in index.ts. */
async function assertNotControlPlaneTarget(
  h: Parameters<typeof controlPlaneTargetError>[0] & { forwardScheme: "http" | "https" },
  p: Principal | undefined,
  probe: boolean,
): Promise<void> {
  const admin = isAdminPrincipal(p);
  const err = controlPlaneTargetError(h, { admin });
  if (err) throw new Error(err);
  if (!admin && probe && await publishesThisControlPlane(h)) {
    throw new Error("That upstream is this NginUX instance (reached through its LAN address or a remapped port). Only an admin may publish the control plane.");
  }
}

/** The portal / control-plane-fronting host is admin territory on the agent path too. */
function assertMayTouchControlPlaneHost(h: Pick<ProxyHost, "domain" | "forwardHost" | "forwardPort">, p: Principal | undefined): void {
  if (frontsControlPlane(h) && !isAdminPrincipal(p)) {
    throw new Error("Only an admin may change, pause, or remove the service that fronts the NginUX control plane (the sign-in portal).");
  }
}

/** Strip forbidden fields, then validate the rest through the SAME schema the
 *  REST boundary uses (`hostInput`, partial). This is the agent-path security
 *  boundary; routing it through the shared schema means the field rules
 *  (injection sinks, enums, numeric bounds, iconUrl) can no longer drift looser
 *  than REST. Throws on bad input. Exported for regression tests. */
export function sanitizeHostPatch(raw: Record<string, unknown>): Partial<ProxyHost> {
  // 1. Drop fields an agent may never set: DB-managed / raw-config / security
  //    posture. Stripping BEFORE validation matters - these fields exist in the
  //    schema and would otherwise pass as "valid" (e.g. requireLogin:false).
  const candidate: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_TOOL_FIELDS.has(k)) continue;
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue; // never merge prototype keys
    candidate[k] = v;
  }
  // 2. Validate the remainder with the shared schema (partial: only-present fields).
  const parsed = hostPatchInput.safeParse(candidate);
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((i) => i.message).join("; ") || "Invalid host patch.");
  }
  return parsed.data as Partial<ProxyHost>;
}

export type Tier = "read" | "low" | "medium" | "high";
export type Principal = AgentPrincipal | { kind: "user"; name: string; scopes: Scope[]; user: User; elevated?: boolean };

export interface Tool {
  name: string;
  title: string;
  description: string;
  scope: Scope;
  tier: Tier;
  /** Restrict to admin users (and scoped tokens with the scope) - for ops a
   *  non-admin operator can't do in the REST UI either (settings, bans, users). */
  adminOnly?: boolean;
  /** Opt in to accepting arguments NOT declared in inputSchema (e.g. update_service's
   *  open-ended host patch). Such a tool MUST sanitize the extra keys itself
   *  (sanitizeHostPatch). Default (unset): undeclared arguments are REJECTED, so a tool
   *  can never silently receive an un-vetted field like `customNginx`. */
  flexibleArgs?: boolean;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>, principal?: Principal) => Promise<unknown> | unknown;
  summarize: (args: Record<string, unknown>) => string;
}

const obj = (props: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: props,
  required,
});

// ---------- host visibility (scoped users only see hosts in their scope) ----------
// scopedAllows is the shared canonical predicate from auth.ts (imported above) so
// REST, MCP tools, and MCP resources cannot drift.
function canSeeHost(p: Principal | undefined, host: Pick<ProxyHost, "id" | "name" | "domain">): boolean {
  if (p?.kind === "user" && p.user.role === "scoped") return scopedAllows(p.user, host);
  return true; // tokens & non-scoped users: feature-scope already gates the tool
}
function mayReadCustomNginx(p: Principal | undefined): boolean {
  return p?.kind === "user" ? p.user.role === "admin" : !!p?.scopes.includes("security");
}
export function hostForPrincipal(p: Principal | undefined, host: ProxyHost): ProxyHost {
  return mayReadCustomNginx(p) ? host : { ...host, customNginx: "" };
}
export function visibleHosts(p: Principal | undefined): ProxyHost[] {
  const hosts = listHosts();
  const visible = p?.kind === "user" && p.user.role === "scoped" ? hosts.filter((h) => scopedAllows(p.user, h)) : hosts;
  return visible.map((h) => hostForPrincipal(p, h));
}

/** Which feature-scopes a logged-in user's role grants when calling tools via
 *  MCP - mirrors the REST RBAC so the agent path can't be a privilege bypass. */
export function scopesForRole(role: User["role"]): Scope[] {
  switch (role) {
    case "admin":
    case "editor":
      return ["read", "report", "control", "security"];
    default: // readonly + scoped: read-only via MCP (scoped is host-filtered)
      return ["read"];
  }
}

const hostConfigFor = (h: ProxyHost): string =>
  h.protocol === "sni" ? generateSniPassthrough([h])
    : h.protocol === "tcp" || h.protocol === "udp" ? generateStreamConfig(h)
      : generateHostConfig(h);

/** Apply after a host mutation; if nginx REJECTS the config (the whole conf.d is
 *  validated atomically), run `revert` to undo the DB change, re-apply the now
 *  last-good state, and throw. Without this an agent-created bad host stays in the
 *  DB and poisons EVERY future apply (bans, cert renewals, unrelated edits all
 *  regenerate + re-fail `nginx -t`). Mirrors the revert the REST routes do. */
async function applyOrRevert(revert: () => void): Promise<void> {
  const apply = await applyConfig();
  if (!apply.ok && apply.nginxAvailable) {
    revert();
    await applyConfig(); // re-apply the reverted, last-good config
    throw new Error(apply.message || "nginx rejected the change, so it was rolled back.");
  }
}

export const TOOLS: Record<string, Tool> = {
  // ---------------- read: basic (readonly/scoped-visible) ----------------
  list_services: {
    name: "list_services", title: "List services", scope: "read", tier: "read",
    description: "All proxy hosts with status, routes and protection.",
    inputSchema: obj({}), summarize: () => "list services",
    handler: (_a, p) => visibleHosts(p),
  },
  get_service: {
    name: "get_service", title: "Get a service", scope: "read", tier: "read",
    description: "Full detail for one host by id.",
    inputSchema: obj({ id: { type: "string" } }, ["id"]),
    summarize: (a) => `get service ${a.id}`,
    handler: (a, p) => { const h = getHost(String(a.id)); return h && canSeeHost(p, h) ? hostForPrincipal(p, h) : null; },
  },
  get_service_config: {
    name: "get_service_config", title: "View generated nginx config", scope: "read", tier: "read",
    description: "The nginx config NginUX generates for one host.",
    inputSchema: obj({ id: { type: "string" } }, ["id"]),
    summarize: (a) => `config for service ${a.id}`,
    handler: (a, p) => { const h = getHost(String(a.id)); if (!h || !canSeeHost(p, h)) return null; return { domain: h.domain, config: redactConfig(hostConfigFor(hostForPrincipal(p, h))) }; },
  },
  get_service_uptime: {
    name: "get_service_uptime", title: "Service uptime", scope: "read", tier: "read",
    description: "Availability %, recent checks and incidents for a host.",
    inputSchema: obj({ id: { type: "string" } }, ["id"]),
    summarize: (a) => `uptime for service ${a.id}`,
    handler: (a, p) => { const h = getHost(String(a.id)); if (!h || !canSeeHost(p, h)) return null; return getUptime(String(a.id)); },
  },
  list_client_certs: {
    name: "list_client_certs", title: "List mTLS client certs", scope: "read", tier: "read",
    description: "Issued client certificates for a host (metadata only).",
    inputSchema: obj({ id: { type: "string" } }, ["id"]),
    summarize: (a) => `list client certs for ${a.id}`,
    handler: (a, p) => { const h = getHost(String(a.id)); if (!h || !canSeeHost(p, h)) return null; return listClientCerts(String(a.id)); },
  },
  get_topology: {
    name: "get_topology", title: "Network topology", scope: "read", tier: "read",
    description: "Servers, services and the gateway, for the network map.",
    inputSchema: obj({}), summarize: () => "topology",
    handler: (_a, p) => { const s = getSettings(); return getTopology({ publicIp: s.publicIp, gatewayIp: s.gatewayIp }, visibleHosts(p)); },
  },
  list_presets: {
    name: "list_presets", title: "List app presets", scope: "read", tier: "read",
    description: "Built-in app presets (Plex, Home Assistant, …) and their defaults.",
    inputSchema: obj({}), summarize: () => "list presets",
    handler: () => Object.values(PRESETS),
  },
  get_geoip_status: {
    name: "get_geoip_status", title: "GeoIP status", scope: "read", tier: "read",
    description: "Whether the MaxMind GeoIP database is installed and active.",
    inputSchema: obj({}), summarize: () => "geoip status",
    handler: () => geoipStatus(),
  },
  get_settings: {
    name: "get_settings", title: "Get settings", scope: "read", tier: "read",
    description: "Instance settings. Provider credentials are always redacted.",
    inputSchema: obj({}), summarize: () => "get settings",
    handler: () => redactSettings(getSettings()), // never expose real secrets to a caller
  },
  get_health: {
    name: "get_health", title: "Health check", scope: "read", tier: "read",
    description: "NginUX control-plane health.",
    inputSchema: obj({}), summarize: () => "health",
    handler: () => ({ status: "ok", time: new Date().toISOString() }),
  },

  // ---------------- read: sensitive (admin/editor or report-scoped token) ----------------
  list_certificates: {
    name: "list_certificates", title: "List certificates", scope: "report", tier: "read",
    description: "All certificates with expiry, issuer and status.",
    inputSchema: obj({}), summarize: () => "list certificates",
    handler: () => listCerts(),
  },
  get_certificate: {
    name: "get_certificate", title: "Certificate detail", scope: "report", tier: "read",
    description: "Parsed detail for the cert file of a domain (issuer, SANs, key, expiry).",
    inputSchema: obj({ domain: { type: "string" } }, ["domain"]),
    summarize: (a) => `certificate detail ${a.domain}`,
    handler: (a) => { if (!isHostname(String(a.domain))) throw new Error("Invalid domain."); return getCertDetails(String(a.domain)); },
  },
  get_security_audit: {
    name: "get_security_audit", title: "Security audit", scope: "report", tier: "read",
    description: "What's exposed and the overall security posture/score.",
    inputSchema: obj({}), summarize: () => "security audit",
    handler: () => ({ overview: securityOverview(), exposure: securityExposure() }),
  },
  get_metrics: {
    name: "get_metrics", title: "Traffic metrics", scope: "report", tier: "read",
    description: "Request/bandwidth totals, p95, error rate, top IPs/paths/countries. Pass range (live|1h|4h|1d|7d|30d) to scope every panel to that window; omit for the cumulative snapshot.",
    inputSchema: obj({ range: { type: "string", enum: ["live", "1h", "4h", "1d", "7d", "30d"] } }),
    summarize: (a) => (a.range ? `metrics ${a.range}` : "metrics summary"),
    handler: (a) => (a.range ? metricsRangeSummary(String(a.range)) : metricsSummary()),
  },
  get_traffic: {
    name: "get_traffic", title: "Traffic series", scope: "report", tier: "read",
    description: "Time series of traffic for a range (live|1h|4h|1d|7d|30d).",
    inputSchema: obj({ range: { type: "string" } }),
    summarize: (a) => `traffic ${a.range ?? "1d"}`,
    handler: (a) => ({ series: trafficSeries(String(a.range ?? "1d")), hosts: hostStats(String(a.range ?? "live")) }),
  },
  list_bans: {
    name: "list_bans", title: "List IP bans", scope: "report", tier: "read",
    description: "Active IP bans (manual + auto/fail2ban).",
    inputSchema: obj({}), summarize: () => "list bans",
    handler: () => listBans(),
  },
  recent_logs: {
    name: "recent_logs", title: "Recent access logs", scope: "report", tier: "read",
    description: "Recent access-log lines (optionally filtered).",
    inputSchema: obj({ filter: { type: "string" }, limit: { type: "number" } }),
    summarize: (a) => `recent logs${a.filter ? ` (${a.filter})` : ""}`,
    handler: (a) => recentLogs(a.filter ? String(a.filter) : undefined, a.limit ? Math.min(1000, Math.max(1, Number(a.limit))) : 100),
  },
  list_audit_events: {
    name: "list_audit_events", title: "Audit log", scope: "report", tier: "read",
    description: "Recent audit/security events (optionally by type).",
    inputSchema: obj({ type: { type: "string" }, limit: { type: "number" } }),
    summarize: (a) => `audit events${a.type ? ` (${a.type})` : ""}`,
    handler: (a) => listEvents({ type: a.type ? String(a.type) : undefined, limit: a.limit ? Math.min(1000, Math.max(1, Number(a.limit))) : 100 }),
  },
  list_users: {
    name: "list_users", title: "List users", scope: "report", tier: "read", adminOnly: true,
    description: "User accounts (username, role, 2FA, last login) - no secrets.",
    inputSchema: obj({}), summarize: () => "list users",
    handler: () => listUsers(),
  },

  // ---------------- control: services ----------------
  create_service: {
    name: "create_service", title: "Expose a service", scope: "control", tier: "medium",
    description: "Create a proxy host (DNS-ready) and serve it over HTTPS.",
    inputSchema: obj({
      name: { type: "string" }, domain: { type: "string" }, forwardHost: { type: "string" },
      forwardPort: { type: "number" }, forwardScheme: { type: "string", enum: ["http", "https"] },
      preset: { type: "string" }, ssl: { type: "boolean" }, websockets: { type: "boolean" },
      http2: { type: "boolean" }, requireLogin: { type: "boolean" }, require2fa: { type: "boolean" },
    }, ["name", "domain", "forwardHost", "forwardPort"]),
    summarize: (a) => `expose ${a.name} at ${a.domain} → ${a.forwardScheme ?? "http"}://${a.forwardHost}:${a.forwardPort}${a.requireLogin === false ? " (NO login gate)" : ""}`,
    handler: async (a, p) => {
      const candidate = {
        ...a,
        requireLogin: a.requireLogin !== false,
        serverGroup: String(a.forwardHost ?? ""),
        serverIp: String(a.forwardHost ?? ""),
        enabled: true,
      };
      const parsed = hostInput.safeParse(candidate);
      if (!parsed.success) throw new Error(parsed.error.issues.map((i) => i.message).join("; "));
      const capabilityError = protocolCapabilityError(parsed.data);
      if (capabilityError) throw new Error(capabilityError);
      const normalized = normalizeProtocolFields(parsed.data);
      const { domain, forwardHost, forwardPort: port, forwardScheme } = normalized;
      // Mirror the REST guards: clear duplicate-domain error, and don't let an
      // agent repoint NginUX's own portal domain away from the control plane.
      if (getHostByDomain(domain)) throw new Error(`${domain} is already in use.`);
      if (isControlPlaneDomain(domain, forwardHost, port, forwardScheme)) {
        throw new Error("That domain is where NginUX itself runs; forward it to the exact control plane target or pick another.");
      }
      await assertNotControlPlaneTarget(normalized, p, true);
      const host = createHost(normalized);
      if (host.ssl) { try { await ensureCert(host.domain); } catch { /* non-fatal */ } }
      await applyOrRevert(() => deleteHost(host.id));
      return host;
    },
  },
  update_service: {
    name: "update_service", title: "Update a service", scope: "control", tier: "medium",
    description: "Edit a host's routing or options (cannot set raw nginx directives).",
    // Accepts an open-ended host patch beyond the declared `id`; sanitizeHostPatch strips
    // every FORBIDDEN_TOOL_FIELD before the patch is applied, so flexible args are safe here.
    flexibleArgs: true,
    inputSchema: obj({ id: { type: "string" } }, ["id"]),
    // The approver must see WHAT changes, not just which host: list the patch (values
    // are host fields, never secrets; capped so a huge patch can't flood the queue UI).
    summarize: (a) => {
      const { id, ...patch } = a;
      const body = JSON.stringify(patch);
      return `update service ${id}: ${body.length > 200 ? body.slice(0, 200) + "…" : body}`;
    },
    handler: async (a, p) => {
      const { id, ...patch } = a;
      const prev = getHost(String(id));
      if (!prev) throw new Error("Service not found.");
      assertMayTouchControlPlaneHost(prev, p);
      const safePatch = sanitizeHostPatch(patch);
      const merged = { ...prev, ...safePatch };
      const capabilityError = protocolCapabilityError(merged);
      if (capabilityError) throw new Error(capabilityError);
      const normalized = normalizeProtocolFields(merged);
      if (isControlPlaneDomain(merged.domain, merged.forwardHost, merged.forwardPort, merged.forwardScheme)) {
        throw new Error("The public NginUX portal must forward to the exact configured control plane.");
      }
      const targetsChanged = normalized.forwardHost !== prev.forwardHost || normalized.forwardPort !== prev.forwardPort
        || normalized.forwardScheme !== prev.forwardScheme || normalized.upstreams !== prev.upstreams || normalized.pathRules !== prev.pathRules;
      await assertNotControlPlaneTarget(normalized, p, targetsChanged);
      const h = updateHost(String(id), normalized);
      await applyOrRevert(() => updateHost(String(id), prev));
      return h;
    },
  },
  set_service_enabled: {
    name: "set_service_enabled", title: "Enable/pause a service", scope: "control", tier: "low",
    description: "Serve (enabled=true) or pause (enabled=false) a host without deleting it.",
    inputSchema: obj({ id: { type: "string" }, enabled: { type: "boolean" } }, ["id", "enabled"]),
    summarize: (a) => `${a.enabled === false ? "pause" : "serve"} service ${a.id}`,
    handler: async (a, p) => {
      const prev = getHost(String(a.id));
      if (prev) assertMayTouchControlPlaneHost(prev, p);
      const h = updateHost(String(a.id), { enabled: a.enabled !== false });
      await applyOrRevert(() => { if (prev) updateHost(String(a.id), prev); });
      return h;
    },
  },
  enable_login: {
    name: "enable_login", title: "Require login on a host", scope: "control", tier: "low",
    description: "Add the NginUX login gate back to a host (raises protection).",
    inputSchema: obj({ id: { type: "string" }, require2fa: { type: "boolean" } }, ["id"]),
    summarize: (a) => `require login on service ${a.id}`,
    // enable_login must only RAISE protection (its stated contract). Omitting
    // require2fa must NEVER lower an existing require2fa=true — that would let a
    // low-trust, auto-approvable agent strip the second factor. Lowering 2FA is
    // reserved for the security-scope, approval-gated disable_login.
    handler: async (a) => {
      const prev = getHost(String(a.id));
      if (!prev) throw new Error("Service not found.");
      if (!protocolSupportsHttpControls(prev.protocol)) throw new Error("NginUX login cannot protect TCP/UDP/SNI passthrough.");
      const h = updateHost(String(a.id), { requireLogin: true, require2fa: a.require2fa === true || prev.require2fa === true });
      await applyOrRevert(() => updateHost(String(a.id), prev));
      return h;
    },
  },

  // ---------------- control: certificates ----------------
  issue_cert: {
    name: "issue_cert", title: "Issue/renew certificate", scope: "control", tier: "low",
    description: "Issue or renew a certificate (selfsigned | http-01 | dns-01).",
    inputSchema: obj({ domain: { type: "string" }, method: { type: "string", enum: ["selfsigned", "http-01", "dns-01"] } }, ["domain"]),
    summarize: (a) => `issue ${a.method ?? "selfsigned"} cert for ${a.domain}`,
    handler: async (a) => {
      if (!isHostname(String(a.domain))) throw new Error("Invalid domain.");
      const method = a.method ?? "selfsigned";
      if (method !== "selfsigned" && method !== "http-01" && method !== "dns-01") throw new Error("Invalid certificate method.");
      const c = await issue(String(a.domain), method);
      await applyConfig();
      return c;
    },
  },
  renew_cert: {
    name: "renew_cert", title: "Renew certificate", scope: "control", tier: "low",
    description: "Renew an existing certificate using its current method.",
    inputSchema: obj({ domain: { type: "string" } }, ["domain"]),
    summarize: (a) => `renew cert for ${a.domain}`,
    handler: async (a) => { if (!isHostname(String(a.domain))) throw new Error("Invalid domain."); const cur = getCert(String(a.domain)); const c = await issue(String(a.domain), cur?.method ?? "selfsigned"); await applyConfig(); return c; },
  },
  set_cert_autorenew: {
    name: "set_cert_autorenew", title: "Toggle cert auto-renew", scope: "control", tier: "low",
    description: "Enable or disable automatic renewal for a domain's certificate.",
    inputSchema: obj({ domain: { type: "string" }, on: { type: "boolean" } }, ["domain", "on"]),
    summarize: (a) => `${a.on ? "enable" : "disable"} auto-renew for ${a.domain}`,
    handler: (a) => { if (!isHostname(String(a.domain))) throw new Error("Invalid domain."); setAutoRenew(String(a.domain), a.on !== false); return getCert(String(a.domain)); },
  },
  delete_certificate: {
    name: "delete_certificate", title: "Delete certificate", scope: "control", tier: "medium",
    description: "Delete a domain's certificate (it falls back to the bootstrap cert).",
    inputSchema: obj({ domain: { type: "string" } }, ["domain"]),
    summarize: (a) => `delete certificate for ${a.domain}`,
    handler: async (a) => {
      if (!isHostname(String(a.domain))) throw new Error("Invalid domain.");
      const ok = deleteCert(String(a.domain));
      if (!ok) return { ok: false, message: "Certificate not found or name is reserved." };
      const apply = await applyConfig();
      return { ok: true, apply };
    },
  },
  issue_client_cert: {
    name: "issue_client_cert", title: "Issue mTLS client cert", scope: "control", tier: "medium",
    description: "Issue a client certificate for a host's mTLS CA (returns the key once).",
    inputSchema: obj({ id: { type: "string" }, name: { type: "string" } }, ["id", "name"]),
    summarize: (a) => `issue client cert "${a.name}" for ${a.id}`,
    handler: async (a) => {
      const name = String(a.name);
      // eslint-disable-next-line no-control-regex
      if (name.length < 1 || name.length > 64 || /[\r\n\0]/.test(name)) throw new Error("Client certificate name must be 1-64 characters without control characters.");
      const h = getHost(String(a.id));
      if (!h) throw new Error("Service not found.");
      if (!protocolSupportsHttpControls(h.protocol)) throw new Error("mTLS issuance requires HTTP/gRPC TLS termination.");
      return issueClientCert(h.id, h.domain, name);
    },
  },

  // ---------------- control: GeoIP ----------------
  geoip_download: {
    name: "geoip_download", title: "Download GeoIP database", scope: "control", tier: "medium",
    description: "Download the MaxMind GeoLite2-Country DB (needs a license key in settings).",
    inputSchema: obj({}), summarize: () => "download GeoIP database",
    handler: async () => {
      const r = await downloadGeoipDb();
      writeGeoipConf();
      const apply = await applyConfig();
      if (!apply.ok && apply.nginxAvailable) { deleteGeoipDb(); writeGeoipConf(); await applyConfig(); throw new Error(`nginx rejected the geo config: ${apply.message}`); }
      return { ok: true, sizeBytes: r.sizeBytes, status: geoipStatus() };
    },
  },
  geoip_delete: {
    name: "geoip_delete", title: "Remove GeoIP database", scope: "control", tier: "medium",
    description: "Remove the GeoIP database (country lock falls back to allow-all).",
    inputSchema: obj({}), summarize: () => "remove GeoIP database",
    handler: async () => { deleteGeoipDb(); writeGeoipConf(); const apply = await applyConfig(); return { ok: true, apply }; },
  },

  // ---------------- security / destructive ----------------
  disable_login: {
    name: "disable_login", title: "Disable login on a host", scope: "security", tier: "high",
    description: "Remove the NginUX login gate - makes the host publicly reachable.",
    inputSchema: obj({ id: { type: "string" } }, ["id"]),
    summarize: (a) => `disable login on service ${a.id}`,
    handler: async (a) => { const h = updateHost(String(a.id), { requireLogin: false, require2fa: false }); await applyConfig(); return h; },
  },
  delete_service: {
    name: "delete_service", title: "Delete a service", scope: "control", tier: "high",
    description: "Remove a host entirely (takes it offline).",
    inputSchema: obj({ id: { type: "string" } }, ["id"]),
    summarize: (a) => `delete service ${a.id}`,
    handler: async (a, p) => {
      const prev = getHost(String(a.id));
      if (prev) assertMayTouchControlPlaneHost(prev, p);
      const ok = deleteHost(String(a.id));
      await applyConfig();
      return { ok };
    },
  },
  revoke_client_cert: {
    name: "revoke_client_cert", title: "Revoke mTLS client cert", scope: "security", tier: "high",
    description: "Revoke a client certificate (publishes the CRL so nginx refuses it).",
    inputSchema: obj({ id: { type: "string" }, certId: { type: "string" } }, ["id", "certId"]),
    summarize: (a) => `revoke client cert ${a.certId} on ${a.id}`,
    handler: async (a) => {
      const h = getHost(String(a.id)); if (!h) throw new Error("Service not found.");
      if (!listClientCerts(h.id).some((c) => c.id === String(a.certId))) throw new Error("Certificate not found for this service.");
      const ok = revokeClientCert(String(a.certId));
      if (ok) { writeClientCrl(h.domain); await applyConfig(); }
      return { ok };
    },
  },
  add_ban: {
    name: "add_ban", title: "Ban an IP", scope: "security", tier: "low", adminOnly: true,
    description: "Block an IP/CIDR at the proxy.",
    inputSchema: obj({ ip: { type: "string" }, reason: { type: "string" } }, ["ip"]),
    summarize: (a) => `ban ${a.ip}`,
    handler: (a) => { if (!isIpOrCidr(String(a.ip))) throw new Error("Invalid IP or CIDR."); return addBan(String(a.ip), String(a.reason ?? "Banned via API"), "manual"); },
  },
  remove_ban: {
    name: "remove_ban", title: "Unban an IP", scope: "security", tier: "medium", adminOnly: true,
    description: "Remove an IP/CIDR from the ban list.",
    inputSchema: obj({ ip: { type: "string" } }, ["ip"]),
    summarize: (a) => `unban ${a.ip}`,
    handler: (a) => ({ ok: removeBan(String(a.ip)) }),
  },

  // ---------------- admin: settings ----------------
  update_settings: {
    name: "update_settings", title: "Update settings", scope: "security", tier: "high", adminOnly: true,
    description: "Change instance settings (e.g. homeCountry, dnsProvider, letsEncryptEmail). Provider credentials can be set but never read back.",
    inputSchema: obj({ patch: { type: "object" } }, ["patch"]),
    // Keys only - values may be secrets. Approvers must still see e.g. that
    // `ssoForwardSecret` / `agentAutoApprove` is what's being changed.
    summarize: (a) => {
      const keys = a.patch && typeof a.patch === "object" ? Object.keys(a.patch as Record<string, unknown>).slice(0, 20) : [];
      return `update settings: ${keys.join(", ") || "(empty patch)"}`;
    },
    handler: async (a, principal) => {
      const raw = (a.patch as Record<string, unknown>) ?? {};
      const cleaned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) {
        if ((SECRET_SETTING_KEYS as readonly string[]).includes(k) && typeof v === "string" && v.includes("••")) continue;
        cleaned[k] = v;
      }
      // Validate through the SAME schema as REST (settingsschema.ts): unknown keys
      // are stripped, and every accepted field is bounds/charset/enum-checked - so
      // the agent path can safely accept the full settings surface without drift.
      const parsed = settingsInput.safeParse(cleaned);
      if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") || "Invalid settings patch.");
      const prev = getSettings();
      if (principal?.kind === "user" && !principal.elevated && isSensitiveSettingsPatch(parsed.data, prev)) {
        throw new Error("Confirm your identity (sudo) before changing sensitive security settings.");
      }
      saveSettings(parsed.data);
      writeGeoipConf();
      const apply = await applyConfig();
      if (!apply.ok && apply.nginxAvailable) {
        saveSettings(prev);
        writeGeoipConf();
        await applyConfig();
        throw new Error(apply.message || "nginx rejected the generated config.");
      }
      const changedKeys = Object.keys(parsed.data);
      if (changedKeys.length) {
        logEvent({ type: "settings.updated", severity: "notice", actor: "agent", summary: `Updated settings via agent tool: ${changedKeys.join(", ")}`, ip: "", meta: { keys: changedKeys } });
      }
      return maskSecretSettings(getSettings()); // security scope == admin-equivalent: full view, credentials masked
    },
  },
};

export function toolCatalog() {
  return Object.values(TOOLS).map((t) => ({
    name: t.name, title: t.title, description: t.description, scope: t.scope, tier: t.tier, adminOnly: !!t.adminOnly, inputSchema: t.inputSchema,
  }));
}

/** True if this caller is allowed to invoke the tool (scope + adminOnly). */
export function canCallTool(principal: Principal, t: { scope: Scope; adminOnly?: boolean }): boolean {
  if (!principal.scopes.includes(t.scope)) return false;
  if (t.adminOnly) {
    // adminOnly = admin-level trust. A user must be an admin. A token (which has no
    // role) must hold the top-trust `security` scope — otherwise a low-trust report/
    // read token would reach an adminOnly tool (the scope check alone let a report
    // token call list_users and read the whole user roster). Security audit 2026-07-12.
    return principal.kind === "user" ? principal.user.role === "admin" : principal.scopes.includes("security");
  }
  return true;
}

/** The subset of the catalog this caller can actually use. */
export function toolCatalogFor(principal: Principal) {
  return toolCatalog().filter((t) => canCallTool(principal, t));
}

// ---------- approvals ----------
export interface Approval {
  id: string;
  ts: string;
  agent: string;
  tool: string;
  args: Record<string, unknown>;
  tier: Tier;
  summary: string;
  status: "pending" | "executed" | "denied";
  result: unknown;
  decidedBy: string | null;
  decidedAt: string | null;
}

type Row = Record<string, unknown>;
function toApproval(r: Row): Approval {
  return {
    id: String(r.id), ts: String(r.ts), agent: String(r.agent), tool: String(r.tool),
    args: JSON.parse(String(r.args)), tier: r.tier as Tier, summary: String(r.summary),
    status: r.status as Approval["status"], result: r.result ? JSON.parse(String(r.result)) : null,
    decidedBy: r.decidedBy ? String(r.decidedBy) : null, decidedAt: r.decidedAt ? String(r.decidedAt) : null,
  };
}

export function listApprovals(status?: string): Approval[] {
  const rows = status
    ? (db.prepare("SELECT * FROM approvals WHERE status = ? ORDER BY ts DESC").all(status) as Row[])
    : (db.prepare("SELECT * FROM approvals ORDER BY ts DESC LIMIT 100").all() as Row[]);
  return rows.map(toApproval);
}

// ---------- dispatch ----------
export interface ToolResult {
  status: "ok" | "pending_approval" | "error";
  tool: string;
  tier?: Tier;
  result?: unknown;
  approvalId?: string;
  message?: string;
}

export function needsApproval(tier: Tier, principal: Principal): boolean {
  if (tier === "read") return false;
  if (principal.kind === "user") return false; // a human in the UI is the approver
  if (tier === "high") return true; // never auto-approve destructive
  const policy = getSettings().agentAutoApprove;
  if (!policy) return true;
  if (principal.trust !== "trusted") return true; // only trusted agents auto-run
  return false; // low/medium for a trusted agent auto-runs
}

/** Enforce the common JSON-Schema subset used by every tool before an invalid
 * request can be queued for approval or reach a handler. Handlers retain their
 * domain-specific validation. */
function validateToolArgs(tool: Tool, args: Record<string, unknown>): string | null {
  const schema = tool.inputSchema as {
    required?: string[];
    properties?: Record<string, { type?: string; enum?: unknown[] }>;
  };
  for (const key of schema.required ?? []) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) return `Missing required argument: ${key}.`;
  }
  // Reject any argument NOT declared in the schema, so no handler can receive an un-vetted
  // field. Without this, create_service's `{...a}` spread let a control-scope agent smuggle
  // customNginx / ipAllow / blockExploits / protocol past the schema and into the host
  // record. Tools that intentionally take an open-ended patch (update_service) opt in via
  // `flexibleArgs` and MUST sanitize the extras themselves. (Security audit follow-up.)
  if (!tool.flexibleArgs) {
    const declared = schema.properties ?? {};
    for (const key of Object.keys(args)) {
      if (!Object.prototype.hasOwnProperty.call(declared, key)) return `Unexpected argument: ${key}.`;
    }
  }
  for (const [key, rule] of Object.entries(schema.properties ?? {})) {
    const value = args[key];
    if (value === undefined) continue;
    if (rule.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) return `${key} must be a finite number.`;
    if (rule.type === "string" && typeof value !== "string") return `${key} must be a string.`;
    if (rule.type === "boolean" && typeof value !== "boolean") return `${key} must be a boolean.`;
    if (rule.enum && !rule.enum.includes(value)) return `${key} has an unsupported value.`;
  }
  return null;
}

export async function callTool(principal: Principal, name: string, rawArgs: Record<string, unknown>): Promise<ToolResult> {
  // Own-key lookup: `TOOLS["constructor"]` / `"__proto__"` are inherited values, not tools.
  const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
  if (!tool) return { status: "error", tool: name, message: `Unknown tool: ${name}` };
  if (!principal.scopes.includes(tool.scope)) {
    return { status: "error", tool: name, message: `This caller lacks the "${tool.scope}" scope needed for ${name}.` };
  }
  // adminOnly = admin-level trust. A user must be an admin (matches the REST UI); a
  // TOKEN must hold the top-trust `security` scope — otherwise a low-trust report/read
  // token reached an adminOnly tool (list_users leaked the whole roster). This mirrors
  // canCallTool exactly; the two MUST agree. (Security audit 2026-07-12.)
  if (tool.adminOnly && !(principal.kind === "user" ? principal.user.role === "admin" : principal.scopes.includes("security"))) {
    return { status: "error", tool: name, message: `${name} requires admin-level access.` };
  }
  const args = rawArgs ?? {};
  const invalid = validateToolArgs(tool, args);
  if (invalid) return { status: "error", tool: name, message: invalid };

  if (needsApproval(tool.tier, principal)) {
    const serializedArgs = JSON.stringify(args);
    if (Buffer.byteLength(serializedArgs) > 64 * 1024) {
      return { status: "error", tool: name, message: "Approval arguments are too large (64 KiB maximum)." };
    }
    // A compromised/buggy token must not fill SQLite by queuing approvals faster
    // than a human can review them. Bound both one principal and the whole queue.
    const perAgent = Number((db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status='pending' AND agent=?").get(principal.name) as Row).n);
    const global = Number((db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status='pending'").get() as Row).n);
    if (perAgent >= 25 || global >= 200) {
      return { status: "error", tool: name, message: "Approval queue limit reached; review or deny pending requests before adding more." };
    }
    const id = randomUUID();
    const summary = tool.summarize(args);
    db.prepare(
      "INSERT INTO approvals (id, ts, agent, tool, args, tier, summary, status) VALUES (?,?,?,?,?,?,?, 'pending')",
    ).run(id, new Date().toISOString(), principal.name, name, serializedArgs, tool.tier, summary);
    logEvent({ type: "agent.approval_requested", severity: "notice", actor: principal.name, summary: `Wants to ${summary}`, ip: "", meta: { tool: name, tier: tool.tier, approvalId: id } });
    return { status: "pending_approval", tool: name, tier: tool.tier, approvalId: id, message: `Queued for human approval: ${summary}` };
  }

  try {
    const result = await tool.handler(args, principal);
    // Read-tier tools change nothing and are not audited per call: a `read`-scope
    // token could otherwise insert tens of thousands of `agent.tool_called` rows and
    // have pruneAuditLog's hard cap evict the real security trail (audit 2026-10-01).
    if (tool.tier !== "read") {
      logEvent({ type: "agent.tool_called", severity: "info", actor: principal.name, summary: tool.summarize(args), ip: "", meta: { tool: name, tier: tool.tier } });
    }
    return { status: "ok", tool: name, tier: tool.tier, result };
  } catch (err) {
    return { status: "error", tool: name, message: err instanceof Error ? err.message : "Tool failed." };
  }
}

export async function decideApproval(id: string, approve: boolean, decidedBy: string): Promise<Approval | null> {
  const row = db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Row | undefined;
  if (!row) return null;
  const ap = toApproval(row);
  if (ap.status !== "pending") return ap;

  if (!approve) {
    const claimed = db.prepare(
      "UPDATE approvals SET status='denied', decidedBy=?, decidedAt=? WHERE id=? AND status='pending'",
    ).run(decidedBy, new Date().toISOString(), id);
    if (!claimed.changes) return toApproval(db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Row);
    logEvent({ type: "agent.approval_denied", severity: "notice", actor: decidedBy, summary: `Denied: ${ap.summary}`, ip: "", meta: { tool: ap.tool } });
    return toApproval(db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Row);
  }

  // Atomically claim execution before awaiting the handler. Two administrators
  // approving the same request can no longer execute a destructive tool twice.
  const claimed = db.prepare(
    "UPDATE approvals SET status='executed', decidedBy=?, decidedAt=? WHERE id=? AND status='pending'",
  ).run(decidedBy, new Date().toISOString(), id);
  if (!claimed.changes) return toApproval(db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Row);

  const tool = Object.hasOwn(TOOLS, ap.tool) ? TOOLS[ap.tool] : undefined;
  let result: unknown = null;
  try {
    result = tool ? await tool.handler(ap.args) : { error: "tool no longer exists" };
  } catch (err) {
    result = { error: err instanceof Error ? err.message : "execution failed" };
  }
  db.prepare("UPDATE approvals SET result=? WHERE id=?").run(JSON.stringify(result), id);
  logEvent({ type: "agent.approved", severity: "notice", actor: decidedBy, summary: `Approved: ${ap.summary}`, ip: "", meta: { tool: ap.tool } });
  return toApproval(db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Row);
}
