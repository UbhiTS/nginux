import type { webcrypto } from "node:crypto";
type JsonWebKey = webcrypto.JsonWebKey;
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { RouteCtx } from "./context.ts";
import { getSettings } from "../db.ts";
import {
  MAX_WEBAUTHN_CREDENTIALS,
  checkCredentials,
  clearBackupCodesIfNoFactors,
  cookieSecure,
  countWebauthnCredentials,
  createSession,
  deleteWebauthnCredential,
  destroyUserSessions,
  elevateSession,
  ensureBackupCodes,
  getSessionRemember,
  getUserById,
  getWebauthnCredentialByCredId,
  isSessionElevated,
  listWebauthnCredentials,
  logEvent,
  renameWebauthnCredential,
  saveWebauthnCredential,
  sessionCookie,
  touchWebauthnCredential,
  type WebauthnCredentialRecord,
} from "../auth.ts";
import {
  SUPPORTED_COSE_ALGS,
  consumeWebauthnChallenge,
  deriveRpContext,
  fromBase64Url,
  issueWebauthnChallenge,
  toBase64Url,
  verifyAssertionResponse,
  verifyRegistrationResponse,
} from "../webauthn.ts";

const LOGIN_IP_MAX = 30;
const WEBAUTHN_VERIFY_IP_MAX = 20;
const LOGIN_GLOBAL_MAX = 300;
const LOGIN_WINDOW_MS = 60_000;

export const assertionResponseSchema = z.object({
  id: z.string().min(1).max(1400),
  rawId: z.string().min(1).max(1400).optional(),
  type: z.string().min(1).max(32),
  response: z.object({
    clientDataJSON: z.string().min(1).max(12_000),
    authenticatorData: z.string().min(1).max(8_192),
    signature: z.string().min(1).max(2_048),
    userHandle: z.string().max(256).nullish(),
  }),
});

const registrationResponseSchema = z.object({
  id: z.string().min(1).max(1400),
  rawId: z.string().min(1).max(1400).optional(),
  type: z.string().min(1).max(32),
  response: z.object({
    clientDataJSON: z.string().min(1).max(12_000),
    attestationObject: z.string().min(1).max(44_000),
    transports: z.array(z.string().max(32)).max(10).optional(),
  }),
});

const credNameSchema = z
  .string()
  .trim()
  .min(1, "Enter a name for this key.")
  .max(64, "Keep the name under 64 characters.")
  .refine((s) => !/[\r\n\0]/.test(s), "Key name may not contain control characters.");

function canonicalCredId(raw: string): string | null {
  try {
    return toBase64Url(fromBase64Url(raw, 1400));
  } catch {
    return null;
  }
}

function toPublicCredential(c: WebauthnCredentialRecord) {
  return {
    id: c.id,
    name: c.name,
    coseAlg: c.coseAlg,
    rpId: c.rpId,
    transports: c.transports,
    backedUp: c.backedUp,
    userVerified: c.userVerified,
    signCount: c.signCount,
    createdAt: c.createdAt,
    lastUsedAt: c.lastUsedAt,
  };
}

export function registerWebauthnRoutes(app: FastifyInstance, ctx: RouteCtx): void {
  const {
    currentUser,
    sessionTokenOf,
    requireSudo,
    clientIp,
    device,
    authCookieDomain,
    withPolicyFlags,
    safeLoginRedirect,
    rateLimited,
    verifyUserTotpOrBackup,
  } = ctx;

  // ---------- 1-tap passwordless passkey sign-in ----------

  app.post("/api/auth/webauthn/login/options", async (req, reply) => {
    const ip = clientIp(req);
    if (rateLimited(`ipall:${ip}`, LOGIN_IP_MAX, LOGIN_WINDOW_MS)) {
      return reply.code(429).send({ error: "Too many attempts. Wait a minute and try again." });
    }
    if (rateLimited("login:global", LOGIN_GLOBAL_MAX, LOGIN_WINDOW_MS)) {
      return reply.code(429).send({ error: "The sign-in service is temporarily busy. Wait a minute and try again." });
    }
    const rp = deriveRpContext(req);
    if (!rp.ok) return reply.code(400).send({ error: rp.error });
    const ch = issueWebauthnChallenge({
      purpose: "login",
      rpId: rp.rpId,
      expectedOrigin: rp.expectedOrigin,
      requireUv: true,
    });
    return {
      challengeId: ch.id,
      publicKey: {
        challenge: ch.challenge,
        rpId: rp.rpId,
        timeout: 60_000,
        userVerification: "required" as const,
        allowCredentials: [],
      },
    };
  });

  app.post("/api/auth/webauthn/login/verify", async (req, reply) => {
    const parsed = z.object({
      challengeId: z.string().min(1).max(128),
      credential: assertionResponseSchema,
      remember: z.boolean().optional(),
      returnUrl: z.string().max(2048).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid passkey sign-in payload." });

    const ip = clientIp(req);
    if (
      rateLimited(`ipall:${ip}`, LOGIN_IP_MAX, LOGIN_WINDOW_MS) ||
      rateLimited(`webauthn:${ip}`, WEBAUTHN_VERIFY_IP_MAX, LOGIN_WINDOW_MS)
    ) {
      return reply.code(429).send({ error: "Too many attempts. Wait a minute and try again." });
    }
    if (rateLimited("login:global", LOGIN_GLOBAL_MAX, LOGIN_WINDOW_MS)) {
      return reply.code(429).send({ error: "The sign-in service is temporarily busy. Wait a minute and try again." });
    }

    const ch = consumeWebauthnChallenge(parsed.data.challengeId, "login");
    if (!ch) {
      return reply.code(401).send({ error: "Sign-in challenge expired or already used. Try again." });
    }

    const cid = canonicalCredId(parsed.data.credential.id);
    const cred = cid ? getWebauthnCredentialByCredId(cid) : null;
    const user = cred ? getUserById(cred.userId) : null;
    if (!cred || !user) {
      logEvent({ type: "login.failed", severity: "warn", actor: "passkey", summary: "Passkey sign-in failed (unknown credential)", ip, meta: {} });
      return reply.code(401).send({ error: "Passkey sign-in failed." });
    }

    const verified = verifyAssertionResponse(
      { ...parsed.data.credential, id: cid! },
      ch,
      {
        credentialId: cred.credentialId,
        userId: cred.userId,
        publicKeyJwk: JSON.stringify(cred.publicKeyJwk),
        coseAlg: cred.coseAlg,
        signCount: cred.signCount,
        rpId: cred.rpId,
      },
    );
    if (!verified.ok) {
      if (verified.cloneSuspected) {
        logEvent({
          type: "security.webauthn_clone_suspected",
          severity: "danger",
          actor: user.username,
          summary: `Rejected passkey "${cred.name}" - signature counter did not advance`,
          ip,
          meta: { credentialId: cred.id },
        });
        return reply.code(401).send({ error: verified.error });
      }
      logEvent({ type: "login.failed", severity: "warn", actor: user.username, summary: "Passkey verification failed", ip, meta: { reason: verified.error } });
      return reply.code(401).send({ error: "Passkey sign-in failed." });
    }

    touchWebauthnCredential(cred.credentialId, verified.newSignCount);
    const remember = parsed.data.remember !== false;
    const sessionToken = createSession(user.id, device(req), ip, { remember });
    logEvent({
      type: "login.success",
      severity: "info",
      actor: user.username,
      summary: `Signed in with passkey "${cred.name}"`,
      ip,
      meta: { method: "passkey", credentialId: cred.id },
    });
    reply.header("set-cookie", sessionCookie(sessionToken, cookieSecure(req.protocol === "https"), authCookieDomain(req), remember));
    const freshUser = getUserById(user.id)!;
    return { user: withPolicyFlags(freshUser), redirectTo: safeLoginRedirect(parsed.data.returnUrl) };
  });

  // ---------- WebAuthn credential enrollment & management ----------

  app.get("/api/auth/webauthn/credentials", async (req, reply) => {
    const u = currentUser(req);
    if (!u) return reply.code(401).send({ error: "Authentication required" });
    return listWebauthnCredentials(u.id).map(toPublicCredential);
  });

  app.post("/api/auth/webauthn/register/options", async (req, reply) => {
    const u = currentUser(req);
    if (!u) return reply.code(401).send({ error: "Authentication required" });

    const parsed = z.object({
      password: z.string().min(1).max(200).optional(),
      attachment: z.enum(["platform", "cross-platform", "any"]).optional(),
      residentKey: z.enum(["required", "preferred", "discouraged"]).optional(),
    }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });

    // Password-only confirmation is permitted strictly for first-factor onboarding
    // (!u.twofaEnabled, e.g. Enable2fa screen). Once any 2FA factor is active, adding
    // another passkey requires recent sudo elevation so a leaked password + hijacked
    // old session cannot bypass the existing second factor to enroll an attacker key.
    if (!u.twofaEnabled && parsed.data.password !== undefined) {
      if (rateLimited(`reauth:${u.id}`, 10, LOGIN_WINDOW_MS)) {
        return reply.code(429).send({ error: "Too many attempts - wait a minute and try again." });
      }
      if (!(await checkCredentials(u.username, parsed.data.password))) {
        return reply.code(403).send({ error: "Confirm your password to add a passkey or security key." });
      }
    } else if (!requireSudo(req, reply)) {
      return;
    }

    const existing = listWebauthnCredentials(u.id);
    if (existing.length >= MAX_WEBAUTHN_CREDENTIALS) {
      return reply.code(400).send({ error: `You can register up to ${MAX_WEBAUTHN_CREDENTIALS} passkeys or security keys.` });
    }

    const rp = deriveRpContext(req);
    if (!rp.ok) return reply.code(400).send({ error: rp.error });

    const attachment = parsed.data.attachment;
    const isCrossPlatformKey = attachment === "cross-platform";
    const residentKey = parsed.data.residentKey ?? (isCrossPlatformKey ? "discouraged" : "preferred");
    const userVerification = isCrossPlatformKey ? "discouraged" : "preferred";

    const ch = issueWebauthnChallenge({
      purpose: "register",
      rpId: rp.rpId,
      expectedOrigin: rp.expectedOrigin,
      userId: u.id,
      requireUv: false,
    });

    const authenticatorSelection: Record<string, string> = {
      residentKey,
      userVerification,
    };
    if (attachment === "platform" || attachment === "cross-platform") {
      authenticatorSelection.authenticatorAttachment = attachment;
    }

    return {
      challengeId: ch.id,
      publicKey: {
        rp: { id: rp.rpId, name: rp.rpName },
        user: {
          id: Buffer.from(u.id, "utf8").toString("base64url"),
          name: u.username,
          displayName: u.username,
        },
        challenge: ch.challenge,
        pubKeyCredParams: SUPPORTED_COSE_ALGS.map((alg) => ({ type: "public-key" as const, alg })),
        timeout: 60_000,
        attestation: "none" as const,
        authenticatorSelection,
        excludeCredentials: existing
          .filter((c) => c.rpId === rp.rpId)
          .map((c) => ({ id: c.credentialId, type: "public-key" as const, transports: c.transports })),
      },
    };
  });

  app.post("/api/auth/webauthn/register/verify", async (req, reply) => {
    const u = currentUser(req);
    if (!u) return reply.code(401).send({ error: "Authentication required" });
    if (rateLimited(`2fa-enroll:${u.id}`, 10, LOGIN_WINDOW_MS)) {
      return reply.code(429).send({ error: "Too many verification attempts - wait a minute and try again." });
    }

    const parsed = z.object({
      challengeId: z.string().min(1).max(128),
      name: credNameSchema,
      credential: registrationResponseSchema,
    }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || "Invalid registration payload." });
    }

    const ch = consumeWebauthnChallenge(parsed.data.challengeId, "register", u.id);
    if (!ch) {
      return reply.code(400).send({ error: "Registration challenge expired or already used. Start setup again." });
    }

    if (countWebauthnCredentials(u.id) >= MAX_WEBAUTHN_CREDENTIALS) {
      return reply.code(400).send({ error: `You can register up to ${MAX_WEBAUTHN_CREDENTIALS} passkeys or security keys.` });
    }

    let verified;
    try {
      verified = verifyRegistrationResponse(parsed.data.credential, ch);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : "Passkey verification failed." });
    }

    if (getWebauthnCredentialByCredId(verified.credentialId)) {
      return reply.code(409).send({ error: "This passkey or security key is already registered." });
    }

    const had2faBefore = u.twofaEnabled;
    const saved = saveWebauthnCredential({
      userId: u.id,
      credentialId: verified.credentialId,
      name: parsed.data.name,
      publicKeyJwk: JSON.parse(verified.publicKeyJwk) as JsonWebKey,
      coseAlg: verified.coseAlg,
      signCount: verified.signCount,
      rpId: verified.rpId,
      transports: verified.transports,
      backedUp: verified.backedUp,
      userVerified: verified.userVerified,
    });

    const backupCodes = ensureBackupCodes(u.id);
    const ip = clientIp(req);
    const currentTok = sessionTokenOf(req);

    // If this was the user's very first 2FA factor, revoke pre-2FA sessions so an
    // earlier password-only session cannot inherit 2FA assurance without proving it.
    if (!had2faBefore) {
      const remember = getSessionRemember(currentTok);
      destroyUserSessions(u.id);
      const fresh = createSession(u.id, device(req), ip, { remember });
      reply.header("set-cookie", sessionCookie(fresh, cookieSecure(req.protocol === "https"), authCookieDomain(req), remember));
    } else if (currentTok) {
      elevateSession(currentTok);
    }

    logEvent({
      type: "security.webauthn_registered",
      severity: "info",
      actor: u.username,
      summary: `Registered ${verified.userVerified ? "passkey" : "security key"} "${saved.name}"`,
      ip,
      meta: { credentialId: saved.id, rpId: saved.rpId, userVerified: saved.userVerified },
    });

    const updatedUser = getUserById(u.id)!;
    return {
      ok: true,
      credential: toPublicCredential(saved),
      backupCodes,
      user: withPolicyFlags(updatedUser),
    };
  });

  app.patch("/api/auth/webauthn/credentials/:id", async (req, reply) => {
    const u = currentUser(req);
    if (!u) return reply.code(401).send({ error: "Authentication required" });
    const { id } = req.params as { id: string };
    const parsed = z.object({ name: credNameSchema }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || "Invalid key name." });
    }
    const updated = renameWebauthnCredential(u.id, id, parsed.data.name);
    if (!updated) return reply.code(404).send({ error: "Passkey or security key not found." });
    return { ok: true, credential: toPublicCredential(updated) };
  });

  app.delete("/api/auth/webauthn/credentials/:id", async (req, reply) => {
    const u = currentUser(req);
    if (!u) return reply.code(401).send({ error: "Authentication required" });
    if (!requireSudo(req, reply)) return;
    const { id } = req.params as { id: string };

    const existing = listWebauthnCredentials(u.id);
    const target = existing.find((c) => c.id === id);
    if (!target) return reply.code(404).send({ error: "Passkey or security key not found." });

    const managerRequires2fa = getSettings().require2faForManagers && (u.role === "admin" || u.role === "editor");
    if (managerRequires2fa && !u.totpEnabled && existing.length <= 1) {
      return reply.code(409).send({
        error: "Your role requires two-factor authentication. Add another passkey or authenticator app before removing your last key.",
      });
    }

    deleteWebauthnCredential(u.id, id);
    clearBackupCodesIfNoFactors(u.id);
    logEvent({
      type: "security.webauthn_deleted",
      severity: "warn",
      actor: u.username,
      summary: `Removed passkey/security key "${target.name}"`,
      ip: clientIp(req),
      meta: { credentialId: id },
    });
    const updatedUser = getUserById(u.id)!;
    return { ok: true, user: withPolicyFlags(updatedUser) };
  });

  // ---------- 15-minute step-up ("sudo") re-authentication ----------

  app.post("/api/auth/sudo/options", async (req, reply) => {
    const u = currentUser(req);
    if (!u) return reply.code(401).send({ error: "Authentication required" });
    const sessTok = sessionTokenOf(req);
    const elevated = isSessionElevated(sessTok);
    const creds = listWebauthnCredentials(u.id);
    const rp = deriveRpContext(req);
    const matching = rp.ok ? creds.filter((c) => c.rpId === rp.rpId) : [];

    if (rp.ok && matching.length > 0) {
      const ch = issueWebauthnChallenge({
        purpose: "sudo",
        rpId: rp.rpId,
        expectedOrigin: rp.expectedOrigin,
        userId: u.id,
        requireUv: false,
      });
      return {
        elevated,
        methods: { webauthn: true, password: true, totpRequired: !!u.twofaEnabled, totpAvailable: !!u.totpEnabled },
        challengeId: ch.id,
        publicKey: {
          challenge: ch.challenge,
          rpId: rp.rpId,
          timeout: 60_000,
          userVerification: "preferred" as const,
          allowCredentials: matching.map((c) => ({
            id: c.credentialId,
            type: "public-key" as const,
            transports: c.transports,
          })),
        },
      };
    }

    return {
      elevated,
      methods: { webauthn: false, password: true, totpRequired: !!u.twofaEnabled, totpAvailable: !!u.totpEnabled },
      webauthnUnavailableReason: !rp.ok ? rp.error : undefined,
    };
  });

  app.post("/api/auth/sudo", async (req, reply) => {
    const u = currentUser(req);
    if (!u) return reply.code(401).send({ error: "Authentication required" });
    const sessTok = sessionTokenOf(req);
    if (!sessTok) return reply.code(401).send({ error: "A browser session is required for step-up confirmation." });

    if (rateLimited(`reauth:${u.id}`, 10, LOGIN_WINDOW_MS)) {
      return reply.code(429).send({ error: "Too many attempts - wait a minute and try again." });
    }

    const ip = clientIp(req);
    const body = (req.body ?? {}) as Record<string, unknown>;

    if (body.credential !== undefined || body.challengeId !== undefined) {
      const parsed = z.object({
        challengeId: z.string().min(1).max(128),
        credential: assertionResponseSchema,
      }).safeParse(body);
      if (!parsed.success) return reply.code(400).send({ error: "Invalid security key response." });

      const ch = consumeWebauthnChallenge(parsed.data.challengeId, "sudo", u.id);
      if (!ch) return reply.code(403).send({ error: "Confirmation challenge expired or already used. Try again." });

      const cid = canonicalCredId(parsed.data.credential.id);
      const cred = cid ? getWebauthnCredentialByCredId(cid) : null;
      if (!cred || cred.userId !== u.id) {
        logEvent({ type: "security.sudo_failed", severity: "warn", actor: u.username, summary: "Step-up failed (unrecognized security key)", ip, meta: {} });
        return reply.code(403).send({ error: "That passkey or security key is not registered to your account." });
      }

      const verified = verifyAssertionResponse(
        { ...parsed.data.credential, id: cid! },
        ch,
        {
          credentialId: cred.credentialId,
          userId: cred.userId,
          publicKeyJwk: JSON.stringify(cred.publicKeyJwk),
          coseAlg: cred.coseAlg,
          signCount: cred.signCount,
          rpId: cred.rpId,
        },
      );
      if (!verified.ok) {
        if (verified.cloneSuspected) {
          logEvent({
            type: "security.webauthn_clone_suspected",
            severity: "danger",
            actor: u.username,
            summary: `Rejected security key "${cred.name}" during sudo - signature counter did not advance`,
            ip,
            meta: { credentialId: cred.id },
          });
          return reply.code(403).send({ error: verified.error });
        }
        logEvent({ type: "security.sudo_failed", severity: "warn", actor: u.username, summary: "Step-up security key verification failed", ip, meta: {} });
        return reply.code(403).send({ error: "Passkey or security key verification failed." });
      }

      touchWebauthnCredential(cred.credentialId, verified.newSignCount);
      const elevatedUntil = elevateSession(sessTok);
      if (!elevatedUntil) return reply.code(401).send({ error: "Session expired." });
      logEvent({ type: "security.sudo_elevated", severity: "info", actor: u.username, summary: `Confirmed identity with "${cred.name}"`, ip, meta: { method: "webauthn" } });
      return { ok: true, elevatedUntil };
    }

    const parsed = z.object({
      password: z.string().min(1).max(200),
      token: z.string().max(64).optional(),
    }).safeParse(body);
    if (!parsed.success) return reply.code(400).send({ error: "Enter your password or use a passkey to confirm." });

    if (!(await checkCredentials(u.username, parsed.data.password))) {
      logEvent({ type: "security.sudo_failed", severity: "warn", actor: u.username, summary: "Step-up failed (wrong password)", ip, meta: {} });
      return reply.code(403).send({ error: "Incorrect password." });
    }

    if (u.twofaEnabled) {
      if (!parsed.data.token) {
        return reply.code(403).send({
          error: u.totpEnabled ? "Enter your 2FA or backup code to confirm." : "Enter a backup code (or use your passkey) to confirm.",
          totpRequired: true,
        });
      }
      const totpRes = verifyUserTotpOrBackup(u.id, u.username, parsed.data.token, ip);
      if (!totpRes.ok) {
        // Return 403 (never 401) for a wrong step-up code on an already-authenticated
        // session so the SPA does not treat a typo as session expiry.
        return reply.code(totpRes.status === 429 ? 429 : 403).send({ error: totpRes.error });
      }
    }

    const elevatedUntil = elevateSession(sessTok);
    if (!elevatedUntil) return reply.code(401).send({ error: "Session expired." });
    logEvent({ type: "security.sudo_elevated", severity: "info", actor: u.username, summary: "Confirmed identity with password", ip, meta: { method: "password" } });
    return { ok: true, elevatedUntil };
  });
}
