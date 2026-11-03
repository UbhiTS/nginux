import { z } from "zod";
import { isHostname } from "./validate.ts";
import type { Settings } from "./types.ts";

// A full http(s) URL safe to interpolate into a generated nginx `return 302 <url>`
// directive: ANCHORED (^…$) and free of the characters that could break out of the
// directive — quotes, semicolons, braces, whitespace, backslash, angle brackets. The
// old `/^https?:\/\/[^\s/]+/i` was front-matched only, so `https://ok" ; return 200; #`
// passed and reached the sink. (Security audit 2026-07-12.)
const SAFE_URL = /^https?:\/\/[a-z0-9.\-]+(:\d+)?(\/[a-zA-Z0-9._~%\-/]*)?$/i;

// Single source of truth for settings-write validation, shared by the REST
// boundary (PUT /api/settings) and the agent tool path (update_settings). Both
// validate through the SAME schema, so the agent path can't be looser than REST -
// and unknown keys are stripped by zod, so it doubles as the write allowlist.
//
// It's `.partial()` because both paths accept partial patches (change one setting
// without resending them all). Every field is length/charset/enum/range bounded;
// URL and cookie-domain fields that reach generated nginx config are guarded.
export const settingsInput = z.object({
  instanceName: z.string().max(120),
  baseDomain: z.string().max(253).refine((s) => s === "" || isHostname(s), "Invalid base domain."),
  theme: z.enum(["dark", "less-dark", "medium", "less-light", "light"]),
  letsEncryptEmail: z.string().max(254),
  homeCountry: z.string().max(2),
  // Comma/space-separated ISO-3166-1 alpha-2 codes; geoip.ts filters to valid
  // 2-letter tokens, so we only bound length + charset here (no injection into
  // the generated nginx map - each code is re-validated against /^[A-Z]{2}$/).
  allowedCountries: z.string().max(512).regex(/^[A-Za-z ,]*$/, "Only letters, spaces and commas."),
  publicIp: z.string().max(64),
  gatewayIp: z.string().max(64),
  dnsProvider: z.enum(["none", "godaddy", "cloudflare"]),
  godaddyApiKey: z.string().max(256),
  godaddySecret: z.string().max(256),
  cloudflareApiToken: z.string().max(256),
  maxmindLicenseKey: z.string().max(256),
  acmeStaging: z.boolean(),
  updateCheckEnabled: z.boolean(),
  agentAutoApprove: z.boolean(),
  require2faForManagers: z.boolean(),
  gitOpsEnabled: z.boolean(),
  ssoLoginUrl: z.string().max(512).refine((s) => s === "" || SAFE_URL.test(s), "Must be a full URL like https://nginux.example.com."),
  ssoCookieDomain: z.string().max(253).refine((s) => s === "" || /^\.?[a-z0-9.-]+$/i.test(s), "Invalid cookie domain."),
  // JSON array of { baseDomain, loginUrl }: each base domain a valid hostname, each
  // login URL a full http(s) URL. Empty = single global realm.
  ssoRealms: z.string().max(4096).refine((s) => {
    if (!s.trim()) return true;
    try {
      const arr = JSON.parse(s);
      return Array.isArray(arr) && arr.every((r) =>
        r && typeof r.baseDomain === "string" && /^[a-z0-9.-]+$/i.test(r.baseDomain) &&
        typeof r.loginUrl === "string" && SAFE_URL.test(r.loginUrl));
    } catch { return false; }
  }, "Realms must be a JSON array of { baseDomain, loginUrl } with valid domains and URLs."),
  // The forward-auth secret is emitted UNescaped into an nginx header value, so it must
  // never carry quotes/;/newlines/braces. It's auto-generated hex, so a strict charset
  // is safe and closes the restore-injection sink. (Security audit 2026-07-12.)
  ssoForwardSecret: z.string().max(256).regex(/^[A-Za-z0-9._-]*$/, "Only letters, digits, dot, underscore, hyphen."),
  sessionIdleDays: z.number().int().min(1).max(365),
  sessionMaxDays: z.number().int().min(1).max(365),
  logMaxMb: z.number().int().min(0).max(100000),
  logKeepFiles: z.number().int().min(0).max(50),
}).partial();

export type SettingsInput = z.infer<typeof settingsInput>;

/** Whether a settings patch weakens auth posture or alters SSO trust boundaries,
 *  requiring recent step-up ("sudo") confirmation for cookie-authenticated sessions. */
export function isSensitiveSettingsPatch(patch: Partial<Settings>, prev: Settings): boolean {
  const secretChanged = (val: string | undefined, old: string): boolean =>
    val !== undefined && !val.includes("••") && val !== old;
  if (secretChanged(patch.ssoForwardSecret, prev.ssoForwardSecret)) return true;
  if (secretChanged(patch.godaddyApiKey, prev.godaddyApiKey)) return true;
  if (secretChanged(patch.godaddySecret, prev.godaddySecret)) return true;
  if (secretChanged(patch.cloudflareApiToken, prev.cloudflareApiToken)) return true;
  if (patch.ssoLoginUrl !== undefined && patch.ssoLoginUrl !== prev.ssoLoginUrl) return true;
  if (patch.ssoCookieDomain !== undefined && patch.ssoCookieDomain !== prev.ssoCookieDomain) return true;
  if (patch.ssoRealms !== undefined && patch.ssoRealms !== prev.ssoRealms) return true;
  if (patch.agentAutoApprove === true && !prev.agentAutoApprove) return true;
  if (patch.gitOpsEnabled === true && !prev.gitOpsEnabled) return true;
  if (patch.require2faForManagers === false && prev.require2faForManagers) return true;
  if (patch.sessionIdleDays !== undefined && patch.sessionIdleDays > prev.sessionIdleDays) return true;
  if (patch.sessionMaxDays !== undefined && patch.sessionMaxDays > prev.sessionMaxDays) return true;
  return false;
}
