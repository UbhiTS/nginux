import { createHash, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual, type webcrypto } from "node:crypto";
type JsonWebKey = webcrypto.JsonWebKey;
import { db, getSettings, pruneAuditLog } from "./db.ts";
import { listHosts } from "./repo.ts";
import { generateSecret } from "./totp.ts";
import { emitEvent } from "./events.ts";
import type { ProxyHost } from "./types.ts";

export type Role = "admin" | "editor" | "readonly" | "scoped";

/** The ONE canonical scope-membership rule: does a scoped user's scope list cover
 *  this host (by id, name, or domain, case-insensitively)? Imported by the REST
 *  layer, the MCP tool dispatch, AND the MCP resource reads so a scoped principal
 *  sees exactly the same hosts on every path - the three enforcement surfaces
 *  cannot silently drift. Non-scoped roles are gated by feature-scope elsewhere. */
export function scopedAllows(user: User, host: Pick<ProxyHost, "id" | "name" | "domain">): boolean {
  const keys = user.scope.split(/[\s,]+/).map((s) => s.toLowerCase()).filter(Boolean);
  return keys.includes(host.id.toLowerCase()) || keys.includes(host.name.toLowerCase()) || keys.includes(host.domain.toLowerCase());
}

export interface User {
  id: string;
  username: string;
  email: string;
  role: Role;
  scope: string;
  twofaEnabled: boolean;
  /** Whether TOTP authenticator codes are active on this account. */
  totpEnabled?: boolean;
  /** Number of registered WebAuthn passkeys / FIDO2 security keys. */
  passkeyCount?: number;
  mustChangePassword: boolean;
  /** Computed (not stored): this manager must enroll in 2FA before continuing,
   *  because the require2faForManagers policy is on and they have no 2FA yet. */
  mustEnable2fa?: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

const SESSION_COOKIE = "nginux_session";
export const SUDO_TTL_MS = 15 * 60_000;
export const UNREMEMBERED_TTL_MS = 24 * 3600_000;
export const SESSION_TOUCH_INTERVAL_MS = 3600_000;
export const MAX_WEBAUTHN_CREDENTIALS = 20;
const IS_PROD = process.env.NODE_ENV === "production";
// ---------- password hashing (scrypt) ----------
// Async scrypt so the (deliberately expensive) KDF runs on libuv's threadpool
// instead of blocking the event loop - keeps the server responsive under a burst
// of logins or password changes.
interface ScryptParams { N: number; r: number; p: number; }
// Current cost - stronger than node's default (N=2^14). Params are embedded in
// the stored hash so they can be raised later without breaking old hashes.
const SCRYPT: ScryptParams = { N: 1 << 15, r: 8, p: 1 };
const SCRYPT_MAXMEM = 128 * 1024 * 1024; // headroom for N=2^15 (~32 MB)
const scryptAsync = (password: string, salt: Buffer, keylen: number, params: ScryptParams): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    scryptCb(password, salt, keylen, { ...params, maxmem: SCRYPT_MAXMEM }, (err, dk) => (err ? reject(err) : resolve(dk as Buffer))));

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 64, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  // Format: scrypt$N$r$p$saltHex$hashHex
  const [tag, n, r, p, saltHex, hashHex] = stored.split("$");
  if (tag !== "scrypt" || !saltHex || !hashHex) return false;
  const params = { N: Number(n), r: Number(r), p: Number(p) };
  // Stored parameters are data, not configuration. Bound them so a corrupt or
  // attacker-supplied database cannot turn one login into an enormous allocation.
  if (!Number.isInteger(params.N) || params.N < 1 << 14 || params.N > 1 << 16
    || (params.N & (params.N - 1)) !== 0
    || !Number.isInteger(params.r) || params.r < 1 || params.r > 16
    || !Number.isInteger(params.p) || params.p < 1 || params.p > 4
    || !/^[0-9a-f]{32}$/i.test(saltHex)
    || !/^[0-9a-f]{128}$/i.test(hashHex)) return false;
  let hash: Buffer;
  try {
    hash = await scryptAsync(password, Buffer.from(saltHex, "hex"), 64, params);
  } catch {
    return false;
  }
  const expected = Buffer.from(hashHex, "hex");
  return hash.length === expected.length && timingSafeEqual(hash, expected);
}

// A fixed bogus hash so an unknown username still costs one scrypt - closes the
// timing oracle that would otherwise reveal which usernames exist. Computed once.
const DUMMY_HASH = hashPassword("nginux-dummy-password-for-constant-time");

/** Change a user's password after verifying the current one; clears the
 *  "must change" flag. Returns false if the current password is wrong. */
export async function changePassword(userId: string, currentPassword: string, newPassword: string): Promise<boolean> {
  const r = db.prepare("SELECT passwordHash FROM users WHERE id = ?").get(userId) as Record<string, unknown> | undefined;
  if (!r) return false;
  if (!(await verifyPassword(currentPassword, String(r.passwordHash)))) return false;
  db.prepare("UPDATE users SET passwordHash = ?, mustChangePassword = 0 WHERE id = ?").run(await hashPassword(newPassword), userId);
  // Invalidate every existing session (a stolen one must not survive a password
  // change). The caller re-issues a fresh session for the current request.
  destroyUserSessions(userId);
  return true;
}

/** Admin reset: set a user's password without their current one, force a change
 *  on their next login, and kill their existing sessions. */
export async function adminSetPassword(userId: string, newPassword: string): Promise<boolean> {
  const exists = db.prepare("SELECT id FROM users WHERE id = ?").get(userId);
  if (!exists) return false;
  db.prepare("UPDATE users SET passwordHash = ?, mustChangePassword = 1 WHERE id = ?").run(await hashPassword(newPassword), userId);
  destroyUserSessions(userId);
  return true;
}

// ---------- user mapping ----------
type Row = Record<string, unknown>;
function toUser(r: Row): User {
  const totpEnabled = !!r.twofaEnabled;
  const passkeyCount = r.passkeyCount !== undefined
    ? Number(r.passkeyCount)
    : countWebauthnCredentials(String(r.id));
  return {
    id: String(r.id),
    username: String(r.username),
    email: String(r.email),
    role: r.role as Role,
    scope: String(r.scope),
    twofaEnabled: totpEnabled || passkeyCount > 0,
    totpEnabled,
    passkeyCount,
    mustChangePassword: !!r.mustChangePassword,
    createdAt: String(r.createdAt),
    lastLoginAt: r.lastLoginAt ? String(r.lastLoginAt) : null,
  };
}

export function listUsers(): User[] {
  return (db.prepare(
    "SELECT u.*, (SELECT COUNT(*) FROM webauthn_credentials w WHERE w.userId = u.id) AS passkeyCount FROM users u ORDER BY u.createdAt",
  ).all() as Row[]).map(toUser);
}

export function getUserById(id: string): User | null {
  const r = db.prepare(
    "SELECT u.*, (SELECT COUNT(*) FROM webauthn_credentials w WHERE w.userId = u.id) AS passkeyCount FROM users u WHERE u.id = ?",
  ).get(id) as Row | undefined;
  return r ? toUser(r) : null;
}

function getRawByUsername(username: string): Row | undefined {
  return db.prepare("SELECT * FROM users WHERE username = ?").get(username) as Row | undefined;
}

export async function createUser(input: {
  username: string;
  email?: string;
  password: string;
  role?: Role;
  scope?: string;
  mustChangePassword?: boolean;
}): Promise<User> {
  const id = randomUUID();
  const passwordHash = await hashPassword(input.password);
  db.prepare(
    `INSERT INTO users (id, username, email, passwordHash, role, scope, twofaEnabled, backupCodes, mustChangePassword, createdAt)
     VALUES (?,?,?,?,?,?,0,'[]',?,?)`,
  ).run(
    id,
    input.username,
    input.email ?? "",
    passwordHash,
    input.role ?? "readonly",
    input.scope ?? "",
    input.mustChangePassword ? 1 : 0,
    new Date().toISOString(),
  );
  return getUserById(id)!;
}

export function deleteUser(id: string): boolean {
  const removed = db.prepare("DELETE FROM users WHERE id = ?").run(id).changes > 0;
  // Don't leave the deleted user's sessions or WebAuthn credentials behind - a
  // live cookie or discoverable passkey would otherwise survive user deletion.
  if (removed) {
    destroyUserSessions(id);
    db.prepare("DELETE FROM webauthn_credentials WHERE userId = ?").run(id);
  }
  return removed;
}

const MAX_DISMISSED_NOTIFICATIONS = 200;
const MAX_NOTIFICATION_ID_LEN = 256;

/** Read the list of notification IDs this user has permanently dismissed. */
export function getDismissedNotifications(userId: string): string[] {
  const r = db.prepare("SELECT dismissedNotifications FROM users WHERE id = ?").get(userId) as Row | undefined;
  if (!r?.dismissedNotifications) return [];
  try {
    const parsed = JSON.parse(String(r.dismissedNotifications));
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Record one or more notification IDs as dismissed for this user (bounded + deduplicated). */
export function dismissNotificationsForUser(userId: string, ids: string[]): string[] {
  const clean = ids
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.length <= MAX_NOTIFICATION_ID_LEN);
  if (!clean.length) return getDismissedNotifications(userId);
  const current = getDismissedNotifications(userId);
  const merged = [...new Set([...current, ...clean])].slice(-MAX_DISMISSED_NOTIFICATIONS);
  db.prepare("UPDATE users SET dismissedNotifications = ? WHERE id = ?")
    .run(JSON.stringify(merged), userId);
  return merged;
}

// ---------- 2FA ----------
export function beginTwofaSetup(userId: string): { secret: string } {
  const secret = generateSecret();
  // Do not replace an active authenticator until the new secret has produced a
  // valid code; abandoning setup must never lock the user out.
  db.prepare("UPDATE users SET twofaPendingSecret = ? WHERE id = ?").run(secret, userId);
  return { secret };
}

export function getTwofaSecret(userId: string): string | null {
  const r = db.prepare("SELECT twofaSecret FROM users WHERE id = ?").get(userId) as Row | undefined;
  return r?.twofaSecret ? String(r.twofaSecret) : null;
}

export function getPendingTwofaSecret(userId: string): string | null {
  const r = db.prepare("SELECT twofaPendingSecret FROM users WHERE id = ?").get(userId) as Row | undefined;
  return r?.twofaPendingSecret ? String(r.twofaPendingSecret) : null;
}

const hashCode = (c: string) => createHash("sha256").update(c).digest("hex");

export function enableTwofa(userId: string): string[] {
  // Show the user strong (80-bit) codes once; store only their hashes at rest.
  const codes = Array.from({ length: 8 }, () => randomBytes(10).toString("hex"));
  db.prepare(
    `UPDATE users
     SET twofaSecret = COALESCE(twofaPendingSecret, twofaSecret),
         twofaPendingSecret = NULL, twofaEnabled = 1, backupCodes = ?,
         twofaLastCounter = -1
     WHERE id = ?`,
  ).run(
    JSON.stringify(codes.map(hashCode)),
    userId,
  );
  return codes;
}

/** Mint 8 one-time 80-bit backup codes if the user doesn't already have any
 *  stored (e.g. when enrolling their very first passkey/security key without TOTP).
 *  Returns plaintext codes once when newly minted, or null if codes already exist. */
export function ensureBackupCodes(userId: string): string[] | null {
  const r = db.prepare("SELECT backupCodes FROM users WHERE id = ?").get(userId) as Row | undefined;
  if (!r) return null;
  const before = String(r.backupCodes ?? "[]");
  try {
    const parsed = JSON.parse(before);
    if (Array.isArray(parsed) && parsed.length > 0) return null;
  } catch { /* fall through to regenerate */ }
  const codes = Array.from({ length: 8 }, () => randomBytes(10).toString("hex"));
  const res = db
    .prepare("UPDATE users SET backupCodes = ? WHERE id = ? AND backupCodes = ?")
    .run(JSON.stringify(codes.map(hashCode)), userId, before);
  return Number(res.changes) > 0 ? codes : null;
}

/** Clear remaining backup codes when the user has removed their last 2FA factor. */
export function clearBackupCodesIfNoFactors(userId: string): void {
  const r = db.prepare("SELECT twofaEnabled FROM users WHERE id = ?").get(userId) as Row | undefined;
  if (!r || r.twofaEnabled) return;
  if (countWebauthnCredentials(userId) > 0) return;
  db.prepare("UPDATE users SET backupCodes = '[]' WHERE id = ?").run(userId);
}

/** Administrative recovery for a user who lost their authenticator and backup
 * codes. Clears active/pending TOTP + WebAuthn factors and revokes every session;
 * a manager is then forced through enrollment again when the policy is enabled. */
export function resetTwofa(userId: string): boolean {
  const uRes = db.prepare(
    `UPDATE users
     SET twofaSecret = NULL, twofaPendingSecret = NULL, twofaEnabled = 0,
         backupCodes = '[]', twofaLastCounter = -1
     WHERE id = ? AND (twofaEnabled = 1 OR twofaSecret IS NOT NULL OR twofaPendingSecret IS NOT NULL OR backupCodes != '[]')`,
  ).run(userId);
  const wRes = db.prepare("DELETE FROM webauthn_credentials WHERE userId = ?").run(userId);
  if (!uRes.changes && !wRes.changes) return false;
  destroyUserSessions(userId);
  return true;
}

/** Consume a one-time backup code (constant-time match); true if it was valid.
 *  The write is a compare-and-swap on the exact JSON we read, so two requests
 *  racing the same code can't both succeed: the loser's UPDATE matches nothing
 *  (the stored value already changed) and is retried/rejected rather than
 *  double-spending. (node:sqlite is synchronous so there's no await between read
 *  and write today, but the CAS keeps this correct if that ever changes.) */
export function useBackupCode(userId: string, code: string): boolean {
  const r = db.prepare("SELECT backupCodes FROM users WHERE id = ?").get(userId) as Row | undefined;
  if (!r?.backupCodes) return false;
  const before = String(r.backupCodes);
  const stored: string[] = JSON.parse(before);
  const target = Buffer.from(hashCode(code.trim()), "hex");
  let matchIdx = -1;
  stored.forEach((h, i) => {
    const buf = Buffer.from(h, "hex");
    if (buf.length === target.length && timingSafeEqual(buf, target)) matchIdx = i;
  });
  if (matchIdx === -1) return false;
  stored.splice(matchIdx, 1);
  const res = db
    .prepare("UPDATE users SET backupCodes = ? WHERE id = ? AND backupCodes = ?")
    .run(JSON.stringify(stored), userId, before);
  return Number(res.changes) > 0;
}

/** Last TOTP time-step this user has already consumed (-1 if none). Used to
 *  reject replay of an already-used code; persisted so it survives a restart. */
export function getLastTotpCounter(userId: string): number {
  const r = db.prepare("SELECT twofaLastCounter FROM users WHERE id = ?").get(userId) as Row | undefined;
  return r ? Number(r.twofaLastCounter ?? -1) : -1;
}

/** Burn a TOTP time-step so it can't be replayed. Monotonic: never moves backward. */
export function setLastTotpCounter(userId: string, counter: number): void {
  db.prepare("UPDATE users SET twofaLastCounter = ? WHERE id = ? AND twofaLastCounter < ?")
    .run(counter, userId, counter);
}

export function userNeeds2fa(username: string): boolean {
  const r = getRawByUsername(username);
  if (!r) return false;
  return !!r.twofaEnabled || countWebauthnCredentials(String(r.id)) > 0;
}

// ---------- WebAuthn credentials (passkeys + FIDO2 security keys) ----------
export interface WebauthnCredentialRecord {
  id: string;
  userId: string;
  credentialId: string;
  name: string;
  publicKeyJwk: JsonWebKey;
  coseAlg: number;
  signCount: number;
  rpId: string;
  transports: string[];
  backedUp: boolean;
  userVerified: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

function toWebauthnRecord(r: Row): WebauthnCredentialRecord {
  let transports: string[] = [];
  try {
    const parsed = JSON.parse(String(r.transports ?? "[]"));
    if (Array.isArray(parsed)) transports = parsed.filter((t): t is string => typeof t === "string");
  } catch { /* ignore */ }
  return {
    id: String(r.id),
    userId: String(r.userId),
    credentialId: String(r.credentialId),
    name: String(r.name),
    publicKeyJwk: JSON.parse(String(r.publicKeyJwk)) as JsonWebKey,
    coseAlg: Number(r.coseAlg),
    signCount: Number(r.signCount ?? 0),
    rpId: String(r.rpId),
    transports,
    backedUp: !!r.backedUp,
    userVerified: !!r.userVerified,
    createdAt: String(r.createdAt),
    lastUsedAt: r.lastUsedAt ? String(r.lastUsedAt) : null,
  };
}

export function countWebauthnCredentials(userId: string): number {
  const r = db.prepare("SELECT COUNT(*) AS n FROM webauthn_credentials WHERE userId = ?").get(userId) as Row | undefined;
  return Number(r?.n ?? 0);
}

export function listWebauthnCredentials(userId: string): WebauthnCredentialRecord[] {
  return (db.prepare("SELECT * FROM webauthn_credentials WHERE userId = ? ORDER BY createdAt ASC").all(userId) as Row[])
    .map(toWebauthnRecord);
}

export function getWebauthnCredentialByCredId(credentialId: string): WebauthnCredentialRecord | null {
  const r = db.prepare("SELECT * FROM webauthn_credentials WHERE credentialId = ?").get(credentialId) as Row | undefined;
  return r ? toWebauthnRecord(r) : null;
}

export function saveWebauthnCredential(input: {
  userId: string;
  credentialId: string;
  name: string;
  publicKeyJwk: JsonWebKey;
  coseAlg: number;
  signCount: number;
  rpId: string;
  transports: string[];
  backedUp: boolean;
  userVerified: boolean;
}): WebauthnCredentialRecord {
  const id = randomUUID();
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO webauthn_credentials
     (id, userId, credentialId, name, publicKeyJwk, coseAlg, signCount, rpId, transports, backedUp, userVerified, createdAt, lastUsedAt)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL)`,
  ).run(
    id,
    input.userId,
    input.credentialId,
    input.name,
    JSON.stringify(input.publicKeyJwk),
    input.coseAlg,
    input.signCount,
    input.rpId,
    JSON.stringify(input.transports),
    input.backedUp ? 1 : 0,
    input.userVerified ? 1 : 0,
    nowIso,
  );
  return toWebauthnRecord(
    db.prepare("SELECT * FROM webauthn_credentials WHERE id = ?").get(id) as Row,
  );
}

export function renameWebauthnCredential(userId: string, id: string, name: string): WebauthnCredentialRecord | null {
  const res = db.prepare("UPDATE webauthn_credentials SET name = ? WHERE id = ? AND userId = ?").run(name, id, userId);
  if (!res.changes) return null;
  const r = db.prepare("SELECT * FROM webauthn_credentials WHERE id = ? AND userId = ?").get(id, userId) as Row | undefined;
  return r ? toWebauthnRecord(r) : null;
}

export function deleteWebauthnCredential(userId: string, id: string): boolean {
  return db.prepare("DELETE FROM webauthn_credentials WHERE id = ? AND userId = ?").run(id, userId).changes > 0;
}

export function touchWebauthnCredential(credentialId: string, newSignCount: number): void {
  const nowIso = new Date().toISOString();
  db.prepare(
    `UPDATE webauthn_credentials
     SET lastUsedAt = ?, signCount = CASE WHEN ? > signCount THEN ? ELSE signCount END
     WHERE credentialId = ?`,
  ).run(nowIso, newSignCount, newSignCount, credentialId);
}

// ---------- credential check ----------
export async function checkCredentials(username: string, password: string): Promise<Row | null> {
  const r = getRawByUsername(username);
  // Always run one scrypt so unknown vs. known usernames take the same time.
  const ok = await verifyPassword(password, r ? String(r.passwordHash) : await DUMMY_HASH);
  return r && ok ? r : null;
}

// ---------- sessions ----------
const sessionTokenHash = (token: string): string => createHash("sha256").update(token).digest("hex");

// One-time in-place migration: older releases stored replayable session tokens
// directly. Hash them just like API tokens so a read-only DB disclosure is not
// immediately an authenticated-session disclosure.
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'sessionTokensHashed'").get()) {
  const rows = db.prepare("SELECT token FROM sessions").all() as Row[];
  db.exec("BEGIN IMMEDIATE");
  try {
    const update = db.prepare("UPDATE sessions SET token = ? WHERE token = ?");
    for (const row of rows) update.run(sessionTokenHash(String(row.token)), String(row.token));
    db.prepare("INSERT INTO settings (key, value) VALUES ('sessionTokensHashed', 'true')").run();
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function createSession(
  userId: string,
  device: string,
  ip: string,
  opts?: { remember?: boolean },
): string {
  const token = randomBytes(32).toString("hex");
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const remember = opts?.remember !== false;
  const s = getSettings();
  const maxMs = remember
    ? Math.max(1, s.sessionMaxDays) * 86400_000
    : UNREMEMBERED_TTL_MS;
  const idleMs = remember
    ? Math.min(maxMs, Math.max(1, s.sessionIdleDays) * 86400_000)
    : UNREMEMBERED_TTL_MS;
  db.prepare(
    `INSERT INTO sessions
     (token, userId, device, ip, createdAt, expiresAt, lastActiveAt, maxExpiresAt, remember, elevatedUntil)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    sessionTokenHash(token),
    userId,
    device,
    ip,
    nowIso,
    new Date(now + idleMs).toISOString(),
    nowIso,
    new Date(now + maxMs).toISOString(),
    remember ? 1 : 0,
    new Date(now + SUDO_TTL_MS).toISOString(),
  );
  db.prepare("UPDATE users SET lastLoginAt = ? WHERE id = ?").run(nowIso, userId);
  return token;
}

export function userForSession(token: string | undefined): User | null {
  if (!token) return null;
  const stored = sessionTokenHash(token);
  const s = db.prepare("SELECT * FROM sessions WHERE token = ?").get(stored) as Row | undefined;
  if (!s) return null;
  const now = Date.now();
  const expMs = Date.parse(String(s.expiresAt));
  const maxMs = s.maxExpiresAt ? Date.parse(String(s.maxExpiresAt)) : NaN;
  const remembered = Number(s.remember ?? 1) !== 0;
  const settings = remembered ? getSettings() : null;
  const createdMs = Date.parse(String(s.createdAt));
  const lastTouch = Date.parse(String(s.lastActiveAt || s.createdAt));
  const policyIdleMs = settings && Number.isFinite(lastTouch)
    ? lastTouch + Math.max(1, settings.sessionIdleDays) * 86400_000
    : Infinity;
  const policyMaxMs = settings && Number.isFinite(createdMs)
    ? createdMs + Math.max(1, settings.sessionMaxDays) * 86400_000
    : Infinity;
  const effectiveExpMs = Math.min(expMs, policyIdleMs);
  const effectiveMaxMs = Number.isFinite(maxMs) ? Math.min(maxMs, policyMaxMs) : policyMaxMs;
  if (!Number.isFinite(effectiveExpMs) || effectiveExpMs <= now || (Number.isFinite(effectiveMaxMs) && effectiveMaxMs <= now)) {
    destroySession(token);
    return null;
  }
  const user = getUserById(String(s.userId));
  if (!user) {
    destroySession(token);
    return null;
  }
  // Sliding idle expiry for remembered sessions, throttled to once per hour so
  // high-frequency nginx auth_request subrequests stay pure reads.
  if (remembered && settings) {
    if (!Number.isFinite(lastTouch) || now - lastTouch >= SESSION_TOUCH_INTERVAL_MS) {
      const idleMs = Math.max(1, settings.sessionIdleDays) * 86400_000;
      const capMs = Number.isFinite(effectiveMaxMs) ? effectiveMaxMs : now + idleMs;
      if (capMs > now) {
        const nextMs = Math.min(capMs, now + idleMs);
        db.prepare(
          `UPDATE sessions
           SET lastActiveAt = ?, expiresAt = ?,
               maxExpiresAt = CASE WHEN maxExpiresAt = '' THEN ? ELSE maxExpiresAt END
           WHERE token = ?`,
        ).run(new Date(now).toISOString(), new Date(nextMs).toISOString(), new Date(capMs).toISOString(), stored);
      }
    }
  }
  return user;
}

/** Whether an existing session was created with "Keep me signed in" enabled.
 *  Used when rotating a session on password/2FA changes so an unremembered 24h
 *  session on a shared machine is never silently upgraded to a 90-day session. */
export function getSessionRemember(token: string | undefined): boolean {
  if (!token) return true;
  const r = db.prepare("SELECT remember FROM sessions WHERE token = ?").get(sessionTokenHash(token)) as Row | undefined;
  if (!r) return true;
  return Number(r.remember ?? 1) !== 0;
}

/** True when this browser session authenticated or stepped up within the last 15 mins. */
export function isSessionElevated(token: string | undefined): boolean {
  if (!token) return false;
  const stored = sessionTokenHash(token);
  const now = Date.now();
  const s = db.prepare("SELECT expiresAt, maxExpiresAt, elevatedUntil FROM sessions WHERE token = ?").get(stored) as Row | undefined;
  if (!s || !s.elevatedUntil) return false;
  const expMs = Date.parse(String(s.expiresAt));
  const maxMs = s.maxExpiresAt ? Date.parse(String(s.maxExpiresAt)) : NaN;
  if (!Number.isFinite(expMs) || expMs <= now || (Number.isFinite(maxMs) && maxMs <= now)) return false;
  const until = Date.parse(String(s.elevatedUntil));
  return Number.isFinite(until) && until > now;
}

/** Extend step-up ("sudo") elevation on an active session. Returns the new ISO timestamp. */
export function elevateSession(token: string | undefined, ttlMs = SUDO_TTL_MS): string | null {
  if (!token) return null;
  const stored = sessionTokenHash(token);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const untilIso = new Date(now + ttlMs).toISOString();
  const res = db.prepare(
    `UPDATE sessions SET elevatedUntil = ?
     WHERE token = ? AND expiresAt > ? AND (maxExpiresAt = '' OR maxExpiresAt > ?)`,
  ).run(untilIso, stored, nowIso, nowIso);
  return Number(res.changes) > 0 ? untilIso : null;
}

export function destroySession(token: string): void {
  db.prepare("DELETE FROM sessions WHERE token = ?").run(sessionTokenHash(token));
}

export function destroyUserSessions(userId: string): void {
  db.prepare("DELETE FROM sessions WHERE userId = ?").run(userId);
}

/** A non-secret, stable public id for a session, so the client can target one for
 *  revocation without ever seeing the (secret) session token. */
export function sessionSid(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

export function listSessions(): Array<{
  token: string;
  sid: string;
  userId: string;
  username: string;
  device: string;
  ip: string;
  lastActive: string;
  expiresAt: string;
  remember: boolean;
}> {
  const nowIso = new Date().toISOString();
  const rows = db
    .prepare(
      `SELECT s.token, s.userId, s.device, s.ip, s.createdAt, s.lastActiveAt, s.expiresAt, s.remember, u.username
       FROM sessions s JOIN users u ON u.id = s.userId
       WHERE s.expiresAt > ? AND (s.maxExpiresAt = '' OR s.maxExpiresAt > ?)
       ORDER BY s.createdAt DESC`,
    )
    .all(nowIso, nowIso) as Row[];
  return rows.map((r) => ({
    token: String(r.token),
    sid: String(r.token).slice(0, 16),
    userId: String(r.userId),
    username: String(r.username),
    device: String(r.device),
    ip: String(r.ip),
    lastActive: String(r.lastActiveAt || r.createdAt),
    expiresAt: String(r.expiresAt),
    remember: Number(r.remember ?? 1) !== 0,
  }));
}

/** Revoke one session by its public sid (see sessionSid). Returns true if a session
 *  matched. O(n) over live sessions, which is fine at homelab scale. */
export function revokeSession(sid: string): boolean {
  const rows = db.prepare("SELECT token FROM sessions").all() as Row[];
  const match = rows.find((r) => String(r.token).slice(0, 16) === sid);
  if (!match) return false;
  db.prepare("DELETE FROM sessions WHERE token = ?").run(String(match.token));
  return true;
}

/** Number of admin accounts — used to refuse demoting/deleting the last admin. */
export function countAdmins(): number {
  const r = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get() as Row;
  return Number(r.n);
}

/** Change a user's role (and scope, relevant only for the "scoped" role). Returns
 *  false if the user doesn't exist. Callers must enforce the last-admin guard. */
export function updateUserRole(id: string, role: Role, scope = ""): boolean {
  return db.prepare("UPDATE users SET role = ?, scope = ? WHERE id = ?").run(role, role === "scoped" ? scope : "", id).changes > 0;
}

// ---------- cookies ----------
export function parseCookie(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (!k) continue;
    // A malformed %-escape in ANY cookie on the domain would otherwise throw and
    // 500 every authenticated request from that browser - fall back to the raw value.
    const raw = v.join("=");
    try { out[k] = decodeURIComponent(raw); } catch { out[k] = raw; }
  }
  return out;
}

/** Every value sent for `name`, in header order. A browser sends ALL cookies whose
 *  Domain/Path match, so a sibling app behind the proxy (or a stale host-only cookie)
 *  can add a second `nginux_session`; callers try each until one resolves to a live
 *  session instead of trusting whichever happened to be last. Bounded so a hostile
 *  header cannot turn one request into many session lookups - but the bound must sit
 *  well ABOVE nginx's 8-pass cookie-strip budget (`COOKIE_STRIP_PASSES`): when a
 *  header carries more duplicates than that, nginx drops the whole Cookie header for
 *  the upstream (fail closed) yet still forwards it unchanged on the auth subrequest,
 *  and a valid session listed after the decoys must keep authenticating. Each extra
 *  candidate costs one hashed, indexed lookup, so 32 is cheap and generous. */
export const MAX_SESSION_COOKIES = 32;
export function parseCookieAll(header: string | undefined, name: string): string[] {
  const out: string[] = [];
  if (!header) return out;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k !== name) continue;
    const raw = v.join("=");
    try { out.push(decodeURIComponent(raw)); } catch { out.push(raw); }
    if (out.length >= MAX_SESSION_COOKIES) break;
  }
  return out;
}

// Whether to mark the session cookie `Secure`. A Secure cookie is dropped by the
// browser on plain-HTTP pages, which would break LAN access over http://host:6767.
// So decide per-request from the actual protocol (HTTPS → Secure), unless an
// explicit override is set via NGINUX_SECURE_COOKIES (1/true to force, 0/false off).
const SECURE_OVERRIDE = process.env.NGINUX_SECURE_COOKIES;
export function cookieSecure(isHttps: boolean): boolean {
  if (SECURE_OVERRIDE === "1" || SECURE_OVERRIDE === "true") return true;
  if (SECURE_OVERRIDE === "0" || SECURE_OVERRIDE === "false") return false;
  return isHttps;
}

// A non-empty `domain` (e.g. ".example.com") makes the session cookie span every
// subdomain, so one NginUX sign-in covers all login-gated services under it.
// Empty keeps the cookie host-only (single host).
const domainAttr = (domain: string) => (domain ? `; Domain=${domain}` : "");

export function sessionCookie(token: string, secure = false, domain = "", remember = true): string {
  const maxAge = remember
    ? Math.max(1, getSettings().sessionMaxDays) * 86400
    : Math.floor(UNREMEMBERED_TTL_MS / 1000);
  return `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${domainAttr(domain)}${secure ? "; Secure" : ""}`;
}
export function clearCookie(secure = false, domain = ""): string {
  return `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${domainAttr(domain)}${secure ? "; Secure" : ""}`;
}
export { SESSION_COOKIE };

// ---------- audit log ----------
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

let auditWritesSincePrune = 0;

export function logEvent(e: Omit<AuditEvent, "id" | "ts"> & { ts?: string }): void {
  db.prepare(
    "INSERT INTO audit_events (ts, type, severity, actor, summary, ip, meta) VALUES (?,?,?,?,?,?,?)",
  ).run(
    e.ts ?? new Date().toISOString(),
    e.type,
    e.severity,
    e.actor,
    e.summary,
    e.ip ?? "",
    JSON.stringify(e.meta ?? {}),
  );
  // Enforce the absolute cap continuously, not only at boot/the daily timer.
  // Otherwise unauthenticated event volume can fill /data long before the next
  // scheduled prune. Amortize the bounded cleanup over batches of writes.
  auditWritesSincePrune++;
  if (auditWritesSincePrune >= 100) {
    auditWritesSincePrune = 0;
    try { pruneAuditLog(); } catch { /* logging must not take the app down */ }
  }
  // Stream to SSE subscribers + webhooks (skip backdated seed events).
  if (!e.ts) emitEvent(e.type, { actor: e.actor, summary: e.summary, severity: e.severity, ip: e.ip, ...e.meta });
}

export function listEvents(opts: { type?: string; limit?: number } = {}): AuditEvent[] {
  const limit = opts.limit ?? 100;
  const rows = opts.type
    ? (db.prepare("SELECT * FROM audit_events WHERE type LIKE ? ORDER BY id DESC LIMIT ?").all(opts.type + "%", limit) as Row[])
    : (db.prepare("SELECT * FROM audit_events ORDER BY id DESC LIMIT ?").all(limit) as Row[]);
  return rows.map((r) => ({
    id: Number(r.id),
    ts: String(r.ts),
    type: String(r.type),
    severity: r.severity as AuditEvent["severity"],
    actor: String(r.actor),
    summary: String(r.summary),
    ip: String(r.ip),
    meta: JSON.parse(String(r.meta)),
  }));
}

// ---------- security posture ----------
export function securityExposure() {
  return listHosts().map((h) => {
    const httpProtectionSupported = h.protocol === "http" || h.protocol === "grpc";
    return {
      id: h.id,
      name: h.name,
      iconUrl: h.iconUrl,
      domain: h.domain,
      protocol: h.protocol,
      httpProtectionSupported,
      https: httpProtectionSupported && h.ssl,
      transportEncrypted: (httpProtectionSupported && h.ssl) || h.protocol === "sni",
      login: httpProtectionSupported && h.requireLogin,
      twofa: httpProtectionSupported && h.require2fa,
      countryLock: httpProtectionSupported && h.countryLock,
      wellProtected: httpProtectionSupported && h.ssl && h.requireLogin,
    };
  });
}

export function securityOverview() {
  const hosts = listHosts();
  const exposed = hosts.length;
  // Plain HTTP and raw L4 passthrough are not "protected" merely because stale
  // booleans say login/SSL; only an L7 config can actually enforce those controls.
  const supports = (h: ProxyHost) => h.protocol === "http" || h.protocol === "grpc";
  const unprotected = hosts.filter((h) => !supports(h) || !h.ssl || !h.requireLogin).length;
  const noCountry = hosts.filter((h) => !supports(h) || !h.countryLock).length;
  // simple posture score: start at 100, subtract for gaps
  let score = 100;
  score -= unprotected * 8;
  score -= noCountry * 2;
  score = Math.max(40, Math.min(100, score));
  const failed24h = (
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM audit_events WHERE type = 'login.failed' AND ts > ?",
      )
      .get(new Date(Date.now() - 86400_000).toISOString()) as Row
  ).n as number;
  return {
    score,
    rating: score >= 90 ? "Strong" : score >= 70 ? "Good" : "Needs work",
    exposed,
    unprotected,
    failedLogins24h: failed24h,
    activeSessions: (() => {
      const nowIso = new Date().toISOString();
      return (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE expiresAt > ? AND (maxExpiresAt = '' OR maxExpiresAt > ?)").get(nowIso, nowIso) as Row).n as number;
    })(),
  };
}

// ---------- seed ----------
export async function seedAuthIfEmpty(): Promise<{ usingDefault: boolean; bootstrapPassword?: string }> {
  const count = (db.prepare("SELECT COUNT(*) AS n FROM users").get() as Row).n as number;
  if (count > 0) return { usingDefault: false };

  // Every network-capable start must avoid a known first-run credential. Source
  // `npm start` historically bound to all interfaces with admin/admin, allowing
  // the first LAN visitor to seize the instance. A known dev password now needs
  // an explicit, loudly named opt-in; otherwise generate and print a one-time one.
  const envPw = process.env.NGINUX_ADMIN_PASSWORD;
  const insecureDevDefault = process.env.NGINUX_INSECURE_DEV_DEFAULTS === "1";
  const bootstrapPassword = !envPw && !insecureDevDefault ? randomBytes(24).toString("base64url") : undefined;
  const adminPassword = envPw || bootstrapPassword || "admin";
  const usingDefault = !envPw && insecureDevDefault;
  const settings = getSettings();

  const admin = await createUser({
    username: "admin",
    email: settings.letsEncryptEmail || "admin@example.com",
    password: adminPassword,
    role: "admin",
  });
  if (!envPw) {
    db.prepare("UPDATE users SET mustChangePassword = 1 WHERE id = ?").run(admin.id);
  }

  // Demo accounts + sample history are for dev/screenshots only - never seed
  // functional extra accounts (with stored TOTP secrets) into a real deployment.
  if (!IS_PROD) {
    const priya = await createUser({ username: "priya", email: "priya@home", password: randomBytes(9).toString("hex"), role: "editor" });
    const media = await createUser({ username: "media", email: "shared device", password: randomBytes(9).toString("hex"), role: "scoped", scope: "plex, ha" });
    await createUser({ username: "guest", email: "temporary access", password: randomBytes(9).toString("hex"), role: "readonly" });
    for (const u of [priya, media]) {
      beginTwofaSetup(u.id);
      enableTwofa(u.id);
    }
    const ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
    logEvent({ type: "login.success", severity: "info", actor: "admin", summary: "Signed in with password", ip: "203.0.113.10", meta: { location: "Home, CA" }, ts: ago(6) });
    logEvent({ type: "login.success", severity: "notice", actor: "priya", summary: "Signed in from a new device", ip: "203.0.113.45", meta: { location: "Pune, IN", newDevice: true }, ts: ago(3) });
    logEvent({ type: "login.failed", severity: "danger", actor: "unknown", summary: "47 failed logins - IP auto-banned", ip: "198.51.100.211", meta: { location: "Russia", count: 47 }, ts: ago(2) });
    logEvent({ type: "host.updated", severity: "notice", actor: "admin", summary: "Disabled login on cloud.ubhi.io", ip: "203.0.113.10", meta: {}, ts: ago(12) });
  }
  logEvent({ type: "system.seed", severity: "info", actor: "system", summary: "Initial admin account created", ip: "", meta: {} });
  return { usingDefault, bootstrapPassword };
}
