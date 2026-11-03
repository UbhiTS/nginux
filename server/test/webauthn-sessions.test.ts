import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { setupTestEnv } from "./helpers.ts";

setupTestEnv();

const { app } = await import("../src/index.ts");
const { db, getSettings, saveSettings } = await import("../src/db.ts");
const {
  SESSION_COOKIE,
  createSession,
  createUser,
  userForSession,
} = await import("../src/auth.ts");
const { createHost, replaceAllHosts } = await import("../src/repo.ts");
const { totp } = await import("../src/totp.ts");
const { createToken } = await import("../src/tokens.ts");
const {
  COSE_ALG_EDDSA,
  COSE_ALG_ES256,
  COSE_ALG_RS256,
  coseKeyToJwk,
  decodeCborExact,
  toBase64Url,
} = await import("../src/webauthn.ts");
const { makeHost } = await import("./helpers.ts");

// ---------- Minimal RFC 8949 CBOR encoder for test authenticators ----------

function cborHead(major: number, n: number): Buffer {
  const m = major << 5;
  if (n < 24) return Buffer.from([m | n]);
  if (n <= 0xff) return Buffer.from([m | 24, n]);
  if (n <= 0xffff) {
    const b = Buffer.alloc(3);
    b[0] = m | 25;
    b.writeUInt16BE(n, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = m | 26;
  b.writeUInt32BE(n, 1);
  return b;
}

function encodeCbor(val: unknown): Buffer {
  if (typeof val === "number" && Number.isInteger(val)) {
    return val >= 0 ? cborHead(0, val) : cborHead(1, -1 - val);
  }
  if (typeof val === "boolean") {
    return Buffer.from([val ? 0xf5 : 0xf4]);
  }
  if (val === null) return Buffer.from([0xf6]);
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    const b = Buffer.from(val);
    return Buffer.concat([cborHead(2, b.length), b]);
  }
  if (typeof val === "string") {
    const b = Buffer.from(val, "utf8");
    return Buffer.concat([cborHead(3, b.length), b]);
  }
  if (Array.isArray(val)) {
    return Buffer.concat([cborHead(4, val.length), ...val.map(encodeCbor)]);
  }
  if (val instanceof Map) {
    const parts: Buffer[] = [cborHead(5, val.size)];
    for (const [k, v] of val.entries()) {
      parts.push(encodeCbor(k), encodeCbor(v));
    }
    return Buffer.concat(parts);
  }
  if (val && typeof val === "object") {
    const entries = Object.entries(val as Record<string, unknown>);
    const parts: Buffer[] = [cborHead(5, entries.length)];
    for (const [k, v] of entries) {
      parts.push(encodeCbor(k), encodeCbor(v));
    }
    return Buffer.concat(parts);
  }
  throw new Error(`Unsupported CBOR test value: ${String(val)}`);
}

// ---------- Software FIDO2 / Passkey Authenticator Fixture ----------

interface SoftAuthenticator {
  alg: number;
  credId: Buffer;
  privateKey: KeyObject;
  cosePublicKey: Buffer;
  signCount: number;
}

function createSoftAuthenticator(alg: -7 | -8 | -257, initialSignCount = 0): SoftAuthenticator {
  const credId = randomBytes(32);
  if (alg === COSE_ALG_ES256) {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    const cose = new Map<number, unknown>([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, Buffer.from(jwk.x!, "base64url")],
      [-3, Buffer.from(jwk.y!, "base64url")],
    ]);
    return { alg, credId, privateKey, cosePublicKey: encodeCbor(cose), signCount: initialSignCount };
  }
  if (alg === COSE_ALG_EDDSA) {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const jwk = publicKey.export({ format: "jwk" });
    const cose = new Map<number, unknown>([
      [1, 1], // kty: OKP
      [3, -8], // alg: EdDSA
      [-1, 6], // crv: Ed25519
      [-2, Buffer.from(jwk.x!, "base64url")],
    ]);
    return { alg, credId, privateKey, cosePublicKey: encodeCbor(cose), signCount: initialSignCount };
  }
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" });
  const cose = new Map<number, unknown>([
    [1, 3], // kty: RSA
    [3, -257], // alg: RS256
    [-1, Buffer.from(jwk.n!, "base64url")],
    [-2, Buffer.from(jwk.e!, "base64url")],
  ]);
  return { alg, credId, privateKey, cosePublicKey: encodeCbor(cose), signCount: initialSignCount };
}

function buildRegistrationPayload(
  auth: SoftAuthenticator,
  opts: {
    challenge: string;
    origin: string;
    rpId: string;
    up?: boolean;
    uv?: boolean;
    be?: boolean;
    bs?: boolean;
    transports?: string[];
  },
) {
  const rpIdHash = createHash("sha256").update(opts.rpId, "utf8").digest();
  let flags = 0x40; // AT (attestedCredentialData included)
  if (opts.up ?? true) flags |= 0x01;
  if (opts.uv ?? true) flags |= 0x04;
  if (opts.be ?? true) flags |= 0x08;
  if (opts.bs ?? true) flags |= 0x10;

  const signCountBuf = Buffer.alloc(4);
  signCountBuf.writeUInt32BE(auth.signCount, 0);
  const aaguid = Buffer.alloc(16, 0);
  const credLen = Buffer.alloc(2);
  credLen.writeUInt16BE(auth.credId.length, 0);

  const authData = Buffer.concat([
    rpIdHash,
    Buffer.from([flags]),
    signCountBuf,
    aaguid,
    credLen,
    auth.credId,
    auth.cosePublicKey,
  ]);

  const attestationObject = encodeCbor({
    fmt: "none",
    attStmt: {},
    authData,
  });

  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: "webauthn.create",
      challenge: opts.challenge,
      origin: opts.origin,
      crossOrigin: false,
    }),
    "utf8",
  );

  const id = toBase64Url(auth.credId);
  return {
    id,
    rawId: id,
    type: "public-key",
    response: {
      clientDataJSON: toBase64Url(clientDataJSON),
      attestationObject: toBase64Url(attestationObject),
      transports: opts.transports ?? ["internal"],
    },
  };
}

function buildAssertionPayload(
  auth: SoftAuthenticator,
  opts: {
    challenge: string;
    origin: string;
    rpId: string;
    up?: boolean;
    uv?: boolean;
    be?: boolean;
    bs?: boolean;
    signCount?: number;
    userHandle?: string | null;
    tamperSig?: boolean;
  },
) {
  const rpIdHash = createHash("sha256").update(opts.rpId, "utf8").digest();
  let flags = 0;
  if (opts.up ?? true) flags |= 0x01;
  if (opts.uv ?? true) flags |= 0x04;
  if (opts.be ?? false) flags |= 0x08;
  if (opts.bs ?? false) flags |= 0x10;

  const sc = opts.signCount ?? auth.signCount;
  const signCountBuf = Buffer.alloc(4);
  signCountBuf.writeUInt32BE(sc, 0);
  const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), signCountBuf]);

  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: "webauthn.get",
      challenge: opts.challenge,
      origin: opts.origin,
      crossOrigin: false,
    }),
    "utf8",
  );
  const clientDataHash = createHash("sha256").update(clientDataJSON).digest();
  const signedData = Buffer.concat([authData, clientDataHash]);

  const signature =
    auth.alg === COSE_ALG_EDDSA
      ? sign(null, signedData, auth.privateKey)
      : sign("sha256", signedData, auth.privateKey);
  if (opts.tamperSig) signature[0] ^= 0xff;

  const id = toBase64Url(auth.credId);
  return {
    id,
    rawId: id,
    type: "public-key",
    response: {
      clientDataJSON: toBase64Url(clientDataJSON),
      authenticatorData: toBase64Url(authData),
      signature: toBase64Url(signature),
      userHandle:
        opts.userHandle === undefined
          ? null
          : opts.userHandle === null
            ? null
            : Buffer.from(opts.userHandle, "utf8").toString("base64url"),
    },
  };
}

function parseSessionCookieHeader(setCookie: string | string[] | undefined): { token: string; raw: string } {
  const raw = Array.isArray(setCookie) ? setCookie[0] : (setCookie ?? "");
  const m = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(raw);
  assert.ok(m, `Expected ${SESSION_COOKIE} in Set-Cookie: ${raw}`);
  return { token: m[1], raw };
}

before(async () => {
  await app.ready();
  db.prepare("UPDATE users SET mustChangePassword = 0 WHERE role = 'admin'").run();
});

// ---------- 1. CBOR & COSE parser hardening ----------

test("CBOR decoder rejects trailing bytes, duplicate map keys, and deep nesting", () => {
  const valid = encodeCbor(new Map<number, unknown>([[1, 2], [3, -7]]));
  assert.equal((decodeCborExact(valid) as Map<unknown, unknown>).get(3), -7);

  // Trailing garbage byte
  assert.throws(() => decodeCborExact(Buffer.concat([valid, Buffer.from([0x00])])), /trailing/i);

  // Duplicate map key: map(2) { 1: 2, 1: 3 }
  const dupMap = Buffer.from([0xa2, 0x01, 0x02, 0x01, 0x03]);
  assert.throws(() => decodeCborExact(dupMap), /duplicate/i);

  // Deeply nested arrays (> MAX_CBOR_DEPTH = 6)
  const deep = Buffer.from([0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x01]);
  assert.throws(() => decodeCborExact(deep), /nesting too deep/i);
});

test("COSE key parser rejects weak RSA (<2048-bit) and unsupported algorithms", () => {
  const badAlg = new Map<number, unknown>([[1, 2], [3, -35], [-1, 1], [-2, Buffer.alloc(32)], [-3, Buffer.alloc(32)]]);
  assert.throws(() => coseKeyToJwk(badAlg), /unsupported cose algorithm/i);

  // 1024-bit RSA modulus (128 bytes) must be rejected
  const shortRsa = new Map<number, unknown>([
    [1, 3],
    [3, -257],
    [-1, Buffer.alloc(128, 0x81)],
    [-2, Buffer.from([0x01, 0x00, 0x01])],
  ]);
  assert.throws(() => coseKeyToJwk(shortRsa), /minimum strength/i);
});

// ---------- 2. RP ID & Origin derivation ----------

test("WebAuthn endpoints bind rpId to exact portal hostname and reject bare IPs or plain non-localhost HTTP", async () => {
  // Bare IPv4 rejected
  const ipRes = await app.inject({
    method: "POST",
    url: "/api/auth/webauthn/login/options",
    headers: { host: "192.168.1.50:6767", origin: "http://192.168.1.50:6767" },
    payload: {},
  });
  assert.equal(ipRes.statusCode, 400);
  assert.match(ipRes.json().error, /domain name.*not a bare IP/i);

  // Plain HTTP on non-localhost domain rejected
  const httpRes = await app.inject({
    method: "POST",
    url: "/api/auth/webauthn/login/options",
    headers: { host: "nginux.example.com", origin: "http://nginux.example.com" },
    payload: {},
  });
  assert.equal(httpRes.statusCode, 400);
  assert.match(httpRes.json().error, /HTTPS/i);

  // http://localhost:6767 allowed with rpId = "localhost"
  const localRes = await app.inject({
    method: "POST",
    url: "/api/auth/webauthn/login/options",
    headers: { host: "localhost:6767", origin: "http://localhost:6767" },
    payload: {},
  });
  assert.equal(localRes.statusCode, 200);
  assert.equal(localRes.json().publicKey.rpId, "localhost");
});

// ---------- 3. Full Passkey & Security Key Ceremonies (ES256, EdDSA, RS256) ----------

test("registers ES256, EdDSA, and RS256 credentials, signs in passwordlessly, and satisfies forward-auth 2FA", async () => {
  const user = await createUser({
    username: "passkey_alice",
    password: "alice-strong-password",
    role: "admin",
    mustChangePassword: false,
  });
  const tok = createSession(user.id, "test", "127.0.0.1");
  const cookie = `${SESSION_COOKIE}=${tok}`;
  const localHeaders = {
    cookie,
    host: "localhost:6767",
    origin: "http://localhost:6767",
  };

  // 1. Register ES256 synced passkey (mints 8 backup codes as first 2FA factor)
  const esAuth = createSoftAuthenticator(COSE_ALG_ES256, 0);
  const regOpts1 = await app.inject({
    method: "POST",
    url: "/api/auth/webauthn/register/options",
    headers: localHeaders,
    payload: { attachment: "platform" },
  });
  assert.equal(regOpts1.statusCode, 200);
  const { challengeId: regCh1, publicKey: pk1 } = regOpts1.json();

  const regVer1 = await app.inject({
    method: "POST",
    url: "/api/auth/webauthn/register/verify",
    headers: localHeaders,
    payload: {
      challengeId: regCh1,
      name: "MacBook Touch ID",
      credential: buildRegistrationPayload(esAuth, {
        challenge: pk1.challenge,
        origin: "http://localhost:6767",
        rpId: "localhost",
        uv: true,
        be: true,
        bs: true,
      }),
    },
  });
  assert.equal(regVer1.statusCode, 200);
  const regBody1 = regVer1.json();
  assert.equal(regBody1.ok, true);
  assert.equal(regBody1.backupCodes.length, 8);
  assert.equal(regBody1.user.twofaEnabled, true);
  assert.equal(regBody1.user.totpEnabled, false);
  assert.equal(regBody1.user.passkeyCount, 1);

  // First-factor enrollment rotated the session; grab the fresh session cookie
  const rotatedCookie = `${SESSION_COOKIE}=${parseSessionCookieHeader(regVer1.headers["set-cookie"]).token}`;

  // 2. Register EdDSA (Ed25519) + RS256 keys (backupCodes stay intact -> null returned)
  for (const [alg, label] of [
    [COSE_ALG_EDDSA, "Ed25519 Key"],
    [COSE_ALG_RS256, "RSA Security Key"],
  ] as const) {
    const kAuth = createSoftAuthenticator(alg, 1);
    const oRes = await app.inject({
      method: "POST",
      url: "/api/auth/webauthn/register/options",
      headers: { ...localHeaders, cookie: rotatedCookie },
      payload: { attachment: "cross-platform" },
    });
    assert.equal(oRes.statusCode, 200);
    const oJson = oRes.json();
    const vRes = await app.inject({
      method: "POST",
      url: "/api/auth/webauthn/register/verify",
      headers: { ...localHeaders, cookie: rotatedCookie },
      payload: {
        challengeId: oJson.challengeId,
        name: label,
        credential: buildRegistrationPayload(kAuth, {
          challenge: oJson.publicKey.challenge,
          origin: "http://localhost:6767",
          rpId: "localhost",
          uv: true,
          be: false,
          bs: false,
          transports: ["usb"],
        }),
      },
    });
    assert.equal(vRes.statusCode, 200);
    assert.equal(vRes.json().backupCodes, null, "existing backup codes should not be overwritten");

    // Verify 1-tap login works with EdDSA and RS256 too
    const lOpts = (
      await app.inject({
        method: "POST",
        url: "/api/auth/webauthn/login/options",
        headers: { host: "localhost:6767", origin: "http://localhost:6767" },
        payload: {},
      })
    ).json();
    const lVer = await app.inject({
      method: "POST",
      url: "/api/auth/webauthn/login/verify",
      headers: { host: "localhost:6767", origin: "http://localhost:6767" },
      payload: {
        challengeId: lOpts.challengeId,
        credential: buildAssertionPayload(kAuth, {
          challenge: lOpts.publicKey.challenge,
          origin: "http://localhost:6767",
          rpId: "localhost",
          uv: true,
          signCount: 2,
          userHandle: user.id,
        }),
      },
    });
    assert.equal(lVer.statusCode, 200, `${label} passwordless sign-in should succeed`);
    assert.equal(lVer.json().user.username, "passkey_alice");
  }

  // 3. Passwordless ES256 passkey login satisfies requireLogin + require2fa on forward-auth
  saveSettings({ ssoForwardSecret: "fwd_secret_webauthn_test", require2faForManagers: true });
  replaceAllHosts([]);
  createHost(makeHost({ domain: "vault.example.com", requireLogin: true, require2fa: true }));

  const loginOpts = (
    await app.inject({
      method: "POST",
      url: "/api/auth/webauthn/login/options",
      headers: { host: "localhost:6767", origin: "http://localhost:6767" },
      payload: {},
    })
  ).json();

  const loginVer = await app.inject({
    method: "POST",
    url: "/api/auth/webauthn/login/verify",
    headers: { host: "localhost:6767", origin: "http://localhost:6767" },
    payload: {
      challengeId: loginOpts.challengeId,
      credential: buildAssertionPayload(esAuth, {
        challenge: loginOpts.publicKey.challenge,
        origin: "http://localhost:6767",
        rpId: "localhost",
        uv: true,
        be: true,
        bs: true,
        signCount: 0,
        userHandle: user.id,
      }),
    },
  });
  assert.equal(loginVer.statusCode, 200);
  assert.equal(loginVer.json().user.mustEnable2fa, false);
  const passkeySession = parseSessionCookieHeader(loginVer.headers["set-cookie"]);
  assert.match(passkeySession.raw, /Max-Age=7776000/);

  const fwd = await app.inject({
    method: "GET",
    url: "/api/auth/forward",
    headers: {
      cookie: `${SESSION_COOKIE}=${passkeySession.token}`,
      "x-nginux-forward-secret": "fwd_secret_webauthn_test",
      "x-original-host": "vault.example.com",
    },
  });
  assert.equal(fwd.statusCode, 200, "Passkey-enrolled user satisfies require2fa forward-auth");

  saveSettings({ require2faForManagers: false });
  replaceAllHosts([]);
});

// ---------- 4. Adversarial WebAuthn Security Checks ----------

test("enforces UV=1 on passwordless passkey login, allows UV=0 hardware key on 2FA login, and detects cloned signCount", async () => {
  const user = await createUser({
    username: "hwkey_bob",
    password: "bob-strong-password",
    role: "editor",
    mustChangePassword: false,
  });
  const sess = `${SESSION_COOKIE}=${createSession(user.id, "test", "127.0.0.1")}`;
  const headers = { cookie: sess, host: "localhost:6767", origin: "http://localhost:6767" };

  // Register a PIN-less hardware security key with initial signCount = 5
  const yubi = createSoftAuthenticator(COSE_ALG_ES256, 5);
  const regOpts = (
    await app.inject({
      method: "POST",
      url: "/api/auth/webauthn/register/options",
      headers,
      payload: { attachment: "cross-platform" },
    })
  ).json();

  const regVer = await app.inject({
    method: "POST",
    url: "/api/auth/webauthn/register/verify",
    headers,
    payload: {
      challengeId: regOpts.challengeId,
      name: "YubiKey 5 Nano",
      credential: buildRegistrationPayload(yubi, {
        challenge: regOpts.publicKey.challenge,
        origin: "http://localhost:6767",
        rpId: "localhost",
        uv: false,
        up: true,
        be: false,
        bs: false,
        transports: ["usb"],
      }),
    },
  });
  assert.equal(regVer.statusCode, 200);

  // A. Stolen PIN-less YubiKey (UV=0) MUST NOT log in passwordlessly!
  const pOpts = (
    await app.inject({
      method: "POST",
      url: "/api/auth/webauthn/login/options",
      headers: { host: "localhost:6767", origin: "http://localhost:6767" },
      payload: {},
    })
  ).json();

  const uvZeroLogin = await app.inject({
    method: "POST",
    url: "/api/auth/webauthn/login/verify",
    headers: { host: "localhost:6767", origin: "http://localhost:6767" },
    payload: {
      challengeId: pOpts.challengeId,
      credential: buildAssertionPayload(yubi, {
        challenge: pOpts.publicKey.challenge,
        origin: "http://localhost:6767",
        rpId: "localhost",
        uv: false,
        up: true,
        signCount: 6,
      }),
    },
  });
  assert.equal(uvZeroLogin.statusCode, 401, "UV=0 must be rejected on passwordless passkey login");

  // Replaying the consumed challengeId must ALSO fail closed (401)
  const replayRes = await app.inject({
    method: "POST",
    url: "/api/auth/webauthn/login/verify",
    headers: { host: "localhost:6767", origin: "http://localhost:6767" },
    payload: {
      challengeId: pOpts.challengeId,
      credential: buildAssertionPayload(yubi, {
        challenge: pOpts.publicKey.challenge,
        origin: "http://localhost:6767",
        rpId: "localhost",
        uv: true,
        up: true,
        signCount: 7,
      }),
    },
  });
  assert.equal(replayRes.statusCode, 401, "Replayed challengeId must be rejected");

  // B. Wrong origin & tampered signature rejected
  const pOpts2 = (
    await app.inject({
      method: "POST",
      url: "/api/auth/webauthn/login/options",
      headers: { host: "localhost:6767", origin: "http://localhost:6767" },
      payload: {},
    })
  ).json();
  const wrongOrigin = await app.inject({
    method: "POST",
    url: "/api/auth/webauthn/login/verify",
    headers: { host: "localhost:6767", origin: "http://localhost:6767" },
    payload: {
      challengeId: pOpts2.challengeId,
      credential: buildAssertionPayload(yubi, {
        challenge: pOpts2.publicKey.challenge,
        origin: "https://evil.example.com",
        rpId: "localhost",
        uv: true,
        signCount: 6,
      }),
    },
  });
  assert.equal(wrongOrigin.statusCode, 401);

  const pOpts3 = (
    await app.inject({
      method: "POST",
      url: "/api/auth/webauthn/login/options",
      headers: { host: "localhost:6767", origin: "http://localhost:6767" },
      payload: {},
    })
  ).json();
  const badSig = await app.inject({
    method: "POST",
    url: "/api/auth/webauthn/login/verify",
    headers: { host: "localhost:6767", origin: "http://localhost:6767" },
    payload: {
      challengeId: pOpts3.challengeId,
      credential: buildAssertionPayload(yubi, {
        challenge: pOpts3.publicKey.challenge,
        origin: "http://localhost:6767",
        rpId: "localhost",
        uv: true,
        signCount: 6,
        tamperSig: true,
      }),
    },
  });
  assert.equal(badSig.statusCode, 401);

  // C. Password + UV=0 hardware security key SUCCEEDS as 2FA (signCount advances 5 -> 6)
  const step1 = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { host: "localhost:6767", origin: "http://localhost:6767" },
    payload: { username: "hwkey_bob", password: "bob-strong-password" },
  });
  assert.equal(step1.statusCode, 200);
  const step1Body = step1.json();
  assert.equal(step1Body.twofaRequired, true);
  assert.equal(step1Body.totpAvailable, false);
  assert.ok(step1Body.webauthn?.challengeId);

  const step2 = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { host: "localhost:6767", origin: "http://localhost:6767" },
    payload: {
      username: "hwkey_bob",
      password: "bob-strong-password",
      challengeId: step1Body.webauthn.challengeId,
      webauthnAssertion: buildAssertionPayload(yubi, {
        challenge: step1Body.webauthn.publicKey.challenge,
        origin: "http://localhost:6767",
        rpId: "localhost",
        uv: false,
        up: true,
        signCount: 6,
      }),
    },
  });
  assert.equal(step2.statusCode, 200, "PIN-less hardware security key (UV=0, UP=1) works as 2FA");
  assert.equal(step2.json().user.username, "hwkey_bob");

  // D. Cloned key presenting stale signCount = 6 (not > stored 6) is REJECTED + logged
  const cloneStep1 = (
    await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { host: "localhost:6767", origin: "http://localhost:6767" },
      payload: { username: "hwkey_bob", password: "bob-strong-password" },
    })
  ).json();

  const cloneStep2 = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { host: "localhost:6767", origin: "http://localhost:6767" },
    payload: {
      username: "hwkey_bob",
      password: "bob-strong-password",
      challengeId: cloneStep1.webauthn.challengeId,
      webauthnAssertion: buildAssertionPayload(yubi, {
        challenge: cloneStep1.webauthn.publicKey.challenge,
        origin: "http://localhost:6767",
        rpId: "localhost",
        uv: false,
        up: true,
        signCount: 6, // stale! stored is already 6
      }),
    },
  });
  assert.equal(cloneStep2.statusCode, 401);
  assert.match(cloneStep2.json().error, /counter did not advance/i);

  const auditRow = db
    .prepare("SELECT type FROM audit_events WHERE type = 'security.webauthn_clone_suspected' AND actor = ? LIMIT 1")
    .get("hwkey_bob") as { type: string } | undefined;
  assert.ok(auditRow, "Expected security.webauthn_clone_suspected audit event");
});

test("blocks managers from deleting their last 2FA passkey while require2faForManagers is active", async () => {
  const mgr = await createUser({
    username: "mgr_carol",
    password: "carol-strong-password",
    role: "editor",
    mustChangePassword: false,
  });
  saveSettings({ require2faForManagers: true });
  const tok = createSession(mgr.id, "test", "127.0.0.1");
  const baseHeaders = { cookie: `${SESSION_COOKIE}=${tok}`, host: "localhost:6767", origin: "http://localhost:6767" };

  // Manager is confined to enrollment, so register/options + register/verify MUST be allowed!
  const key = createSoftAuthenticator(COSE_ALG_ES256, 0);
  const oRes = await app.inject({
    method: "POST",
    url: "/api/auth/webauthn/register/options",
    headers: baseHeaders,
    payload: { password: "carol-strong-password" },
  });
  assert.equal(oRes.statusCode, 200);
  const oJson = oRes.json();

  const vRes = await app.inject({
    method: "POST",
    url: "/api/auth/webauthn/register/verify",
    headers: baseHeaders,
    payload: {
      challengeId: oJson.challengeId,
      name: "Carol Passkey",
      credential: buildRegistrationPayload(key, {
        challenge: oJson.publicKey.challenge,
        origin: "http://localhost:6767",
        rpId: "localhost",
      }),
    },
  });
  assert.equal(vRes.statusCode, 200);
  const credRecordId = vRes.json().credential.id;
  const freshCookie = `${SESSION_COOKIE}=${parseSessionCookieHeader(vRes.headers["set-cookie"]).token}`;

  // Trying to delete her sole 2FA factor while require2faForManagers=true returns 409
  const delBlocked = await app.inject({
    method: "DELETE",
    url: `/api/auth/webauthn/credentials/${credRecordId}`,
    headers: { cookie: freshCookie, host: "localhost:6767", origin: "http://localhost:6767" },
  });
  assert.equal(delBlocked.statusCode, 409);

  // Once require2faForManagers is off, deletion succeeds and clears orphaned backup codes
  saveSettings({ require2faForManagers: false });
  const delOk = await app.inject({
    method: "DELETE",
    url: `/api/auth/webauthn/credentials/${credRecordId}`,
    headers: { cookie: freshCookie, host: "localhost:6767", origin: "http://localhost:6767" },
  });
  assert.equal(delOk.statusCode, 200);
  assert.equal(delOk.json().user.twofaEnabled, false);
  const rawUser = db.prepare("SELECT backupCodes FROM users WHERE id = ?").get(mgr.id) as { backupCodes: string };
  assert.equal(rawUser.backupCodes, "[]");
});

// ---------- 5. Long Sliding Sessions + Unremembered 24h Cap ----------

test("enforces 30d/90d sliding remembered sessions vs 24h unremembered sessions with 1-hour write throttling", async () => {
  saveSettings({ sessionIdleDays: 30, sessionMaxDays: 90 });
  const user = await createUser({
    username: "session_dave",
    password: "dave-strong-password",
    role: "readonly",
    mustChangePassword: false,
  });

  // 1. Default login (remember: true) -> Max-Age = 90d (7776000)
  const remLogin = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { host: "localhost:6767", origin: "http://localhost:6767" },
    payload: { username: "session_dave", password: "dave-strong-password" },
  });
  assert.equal(remLogin.statusCode, 200);
  const remSession = parseSessionCookieHeader(remLogin.headers["set-cookie"]);
  assert.match(remSession.raw, /Max-Age=7776000/);

  const remHash = createHash("sha256").update(remSession.token).digest("hex");
  const row0 = db
    .prepare("SELECT createdAt, expiresAt, maxExpiresAt, lastActiveAt, remember FROM sessions WHERE token = ?")
    .get(remHash) as { createdAt: string; expiresAt: string; maxExpiresAt: string; lastActiveAt: string; remember: number };
  assert.equal(row0.remember, 1);
  const createdMs = Date.parse(row0.createdAt);
  assert.ok(Math.abs(Date.parse(row0.expiresAt) - (createdMs + 30 * 86_400_000)) < 5_000);
  assert.ok(Math.abs(Date.parse(row0.maxExpiresAt) - (createdMs + 90 * 86_400_000)) < 5_000);

  // Within 1 hour: userForSession must NOT rewrite lastActiveAt / expiresAt
  assert.ok(userForSession(remSession.token));
  const rowWithinHour = db
    .prepare("SELECT expiresAt, lastActiveAt FROM sessions WHERE token = ?")
    .get(remHash) as { expiresAt: string; lastActiveAt: string };
  assert.equal(rowWithinHour.lastActiveAt, row0.lastActiveAt, "throttles DB writes within 1 hour");

  // Backdate lastActiveAt by 2 hours and expiresAt to +20 days -> slides back out to ~+30 days
  const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const twentyDaysAhead = new Date(Date.now() + 20 * 86_400_000).toISOString();
  db.prepare("UPDATE sessions SET lastActiveAt = ?, expiresAt = ? WHERE token = ?")
    .run(twoHoursAgo, twentyDaysAhead, remHash);
  assert.ok(userForSession(remSession.token));
  const rowSlid = db
    .prepare("SELECT expiresAt, lastActiveAt FROM sessions WHERE token = ?")
    .get(remHash) as { expiresAt: string; lastActiveAt: string };
  assert.notEqual(rowSlid.lastActiveAt, twoHoursAgo);
  assert.ok(Date.parse(rowSlid.expiresAt) > Date.now() + 29 * 86_400_000, "slides idle window back to 30d");

  // Hard cap: if maxExpiresAt has passed, session is rejected even when expiresAt is in the future
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  db.prepare("UPDATE sessions SET maxExpiresAt = ? WHERE token = ?").run(pastIso, remHash);
  assert.equal(userForSession(remSession.token), null, "enforces 90d hard maxExpiresAt cap");

  // 2. Unremembered login (remember: false) -> Max-Age = 86400 (24h) and preserved across change-password
  const shortLogin = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { host: "localhost:6767", origin: "http://localhost:6767" },
    payload: { username: "session_dave", password: "dave-strong-password", remember: false },
  });
  assert.equal(shortLogin.statusCode, 200);
  const shortSession = parseSessionCookieHeader(shortLogin.headers["set-cookie"]);
  assert.match(shortSession.raw, /Max-Age=86400/);

  const pwRes = await app.inject({
    method: "POST",
    url: "/api/auth/change-password",
    headers: {
      cookie: `${SESSION_COOKIE}=${shortSession.token}`,
      host: "localhost:6767",
      origin: "http://localhost:6767",
    },
    payload: { currentPassword: "dave-strong-password", newPassword: "dave-newer-password" },
  });
  assert.equal(pwRes.statusCode, 200);
  const rotatedShort = parseSessionCookieHeader(pwRes.headers["set-cookie"]);
  assert.match(rotatedShort.raw, /Max-Age=86400/, "remember:false must not upgrade to 90d on password change");
});

// ---------- 6. 15-Minute Step-Up ("Sudo Mode") ----------

test("gates crown-jewel REST & MCP mutations behind 15-min sudo and re-elevates via WebAuthn or password+TOTP", async () => {
  const admin = await createUser({
    username: "sudo_erin",
    password: "erin-strong-password",
    role: "admin",
    mustChangePassword: false,
  });
  const readonlyUser = await createUser({
    username: "sudo_viewer",
    password: "viewer-strong-password",
    role: "readonly",
    mustChangePassword: false,
  });

  const adminTok = createSession(admin.id, "test", "127.0.0.1");
  const adminHash = createHash("sha256").update(adminTok).digest("hex");
  const adminHeaders = {
    cookie: `${SESSION_COOKIE}=${adminTok}`,
    host: "localhost:6767",
    origin: "http://localhost:6767",
  };

  // Enroll TOTP + a security key while freshly elevated
  const setupRes = await app.inject({
    method: "POST",
    url: "/api/auth/2fa/setup",
    headers: adminHeaders,
    payload: { password: "erin-strong-password" },
  });
  assert.equal(setupRes.statusCode, 200);
  const totpSecret = setupRes.json().secret as string;
  const verifyRes = await app.inject({
    method: "POST",
    url: "/api/auth/2fa/verify",
    headers: adminHeaders,
    payload: { token: totp(totpSecret, Date.now() - 30_000) },
  });
  assert.equal(verifyRes.statusCode, 200);
  const tok2 = parseSessionCookieHeader(verifyRes.headers["set-cookie"]).token;
  const tok2Hash = createHash("sha256").update(tok2).digest("hex");
  const h2 = { cookie: `${SESSION_COOKIE}=${tok2}`, host: "localhost:6767", origin: "http://localhost:6767" };
  void adminHash;

  // Register a security key on Erin's account
  const erinKey = createSoftAuthenticator(COSE_ALG_EDDSA, 10);
  const ro = (
    await app.inject({ method: "POST", url: "/api/auth/webauthn/register/options", headers: h2, payload: {} })
  ).json();
  const rv = await app.inject({
    method: "POST",
    url: "/api/auth/webauthn/register/verify",
    headers: h2,
    payload: {
      challengeId: ro.challengeId,
      name: "Erin Key",
      credential: buildRegistrationPayload(erinKey, {
        challenge: ro.publicKey.challenge,
        origin: "http://localhost:6767",
        rpId: "localhost",
      }),
    },
  });
  assert.equal(rv.statusCode, 200);

  // Freshly elevated -> POST /api/tokens succeeds
  const tokOk = await app.inject({
    method: "POST",
    url: "/api/tokens",
    headers: h2,
    payload: { name: "fresh-elevated-tok", scopes: ["read"], trust: "trusted" },
  });
  assert.equal(tokOk.statusCode, 201);

  // Expire Erin's 15-minute elevation window
  db.prepare("UPDATE sessions SET elevatedUntil = ? WHERE token = ?")
    .run(new Date(Date.now() - 60_000).toISOString(), tok2Hash);

  // A. Non-sensitive settings update STILL succeeds without sudo!
  const benignSet = await app.inject({
    method: "PUT",
    url: "/api/settings",
    headers: h2,
    payload: { instanceName: "Erin Homelab" },
  });
  assert.equal(benignSet.statusCode, 200);
  assert.equal(getSettings().instanceName, "Erin Homelab");

  // B. Sensitive settings update, token creation, customNginx host, user creation, and MCP update_settings require sudo!
  const sensSet = await app.inject({
    method: "PUT",
    url: "/api/settings",
    headers: h2,
    payload: { agentAutoApprove: true },
  });
  assert.equal(sensSet.statusCode, 403);
  assert.equal(sensSet.json().sudoRequired, true);

  const tokBlocked = await app.inject({
    method: "POST",
    url: "/api/tokens",
    headers: h2,
    payload: { name: "blocked-tok", scopes: ["read"], trust: "trusted" },
  });
  assert.equal(tokBlocked.statusCode, 403);
  assert.equal(tokBlocked.json().sudoRequired, true);

  const customNginxBlocked = await app.inject({
    method: "POST",
    url: "/api/hosts",
    headers: h2,
    payload: {
      name: "Raw",
      domain: "raw-sudo.example.com",
      forwardHost: "192.168.1.20",
      forwardPort: 8080,
      customNginx: "add_header X-Test 1;",
    },
  });
  assert.equal(customNginxBlocked.statusCode, 403);
  assert.equal(customNginxBlocked.json().sudoRequired, true);

  const mcpCookieBlocked = await app.inject({
    method: "POST",
    url: "/api/mcp",
    headers: h2,
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "update_settings", arguments: { patch: { agentAutoApprove: true } } },
    },
  });
  assert.equal(mcpCookieBlocked.statusCode, 200);
  assert.equal(mcpCookieBlocked.json().result.isError, true);
  assert.match(mcpCookieBlocked.json().result.content[0].text, /step-up|confirm/i);

  // C. RBAC runs BEFORE requireSudo: a readonly user without elevation gets plain 403 WITHOUT sudoRequired!
  const viewerTok = createSession(readonlyUser.id, "test", "127.0.0.1");
  const viewerHash = createHash("sha256").update(viewerTok).digest("hex");
  db.prepare("UPDATE sessions SET elevatedUntil = ? WHERE token = ?")
    .run(new Date(Date.now() - 60_000).toISOString(), viewerHash);
  const viewerRes = await app.inject({
    method: "POST",
    url: "/api/tokens",
    headers: { cookie: `${SESSION_COOKIE}=${viewerTok}`, host: "localhost:6767", origin: "http://localhost:6767" },
    payload: { name: "nope", scopes: ["read"], trust: "trusted" },
  });
  assert.equal(viewerRes.statusCode, 403);
  assert.equal(viewerRes.json().sudoRequired, undefined);

  // D. Bearer API token with security scope is unaffected by browser session sudo
  const { token: bearerRaw } = createToken({ name: "sec-agent", scopes: ["read", "security"], trust: "trusted" });
  const mcpBearer = await app.inject({
    method: "POST",
    url: "/api/mcp",
    headers: { authorization: `Bearer ${bearerRaw}` },
    payload: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "update_settings", arguments: { patch: { instanceName: "NginUX" } } },
    },
  });
  assert.equal(mcpBearer.statusCode, 200);
  assert.notEqual(mcpBearer.json().result.isError, true);

  // E. Step-up via WebAuthn assertion re-elevates Erin's session -> POST /api/tokens succeeds!
  const sudoOpts = (
    await app.inject({ method: "POST", url: "/api/auth/sudo/options", headers: h2, payload: {} })
  ).json();
  assert.equal(sudoOpts.elevated, false);
  assert.equal(sudoOpts.methods.webauthn, true);
  assert.equal(sudoOpts.methods.totpRequired, true);

  const sudoKeyRes = await app.inject({
    method: "POST",
    url: "/api/auth/sudo",
    headers: h2,
    payload: {
      challengeId: sudoOpts.challengeId,
      credential: buildAssertionPayload(erinKey, {
        challenge: sudoOpts.publicKey.challenge,
        origin: "http://localhost:6767",
        rpId: "localhost",
        uv: false,
        up: true,
        signCount: 11,
      }),
    },
  });
  assert.equal(sudoKeyRes.statusCode, 200);
  assert.equal(sudoKeyRes.json().ok, true);

  const tokAfterKeySudo = await app.inject({
    method: "POST",
    url: "/api/tokens",
    headers: h2,
    payload: { name: "after-key-sudo", scopes: ["read"], trust: "trusted" },
  });
  assert.equal(tokAfterKeySudo.statusCode, 201);

  // F. Expire again and step-up via password + TOTP (verifying password alone is rejected when totpEnabled)
  db.prepare("UPDATE sessions SET elevatedUntil = ? WHERE token = ?")
    .run(new Date(Date.now() - 60_000).toISOString(), tok2Hash);

  const pwOnlySudo = await app.inject({
    method: "POST",
    url: "/api/auth/sudo",
    headers: h2,
    payload: { password: "erin-strong-password" },
  });
  assert.equal(pwOnlySudo.statusCode, 403);
  assert.equal(pwOnlySudo.json().totpRequired, true);

  // Wrong TOTP during step-up MUST return 403 (not 401, which would drop the SPA shell to Login)
  const wrongTotpSudo = await app.inject({
    method: "POST",
    url: "/api/auth/sudo",
    headers: h2,
    payload: { password: "erin-strong-password", token: "000000" },
  });
  assert.equal(wrongTotpSudo.statusCode, 403);

  // Enrolling a new passkey when 2FA is ALREADY active cannot bypass sudo with password-only
  const bypassReg = await app.inject({
    method: "POST",
    url: "/api/auth/webauthn/register/options",
    headers: h2,
    payload: { password: "erin-strong-password", attachment: "platform" },
  });
  assert.equal(bypassReg.statusCode, 403);
  assert.equal(bypassReg.json().sudoRequired, true);

  const pwTotpSudo = await app.inject({
    method: "POST",
    url: "/api/auth/sudo",
    headers: h2,
    payload: { password: "erin-strong-password", token: totp(totpSecret, Date.now() + 30_000) },
  });
  assert.equal(pwTotpSudo.statusCode, 200);
  assert.equal(pwTotpSudo.json().ok, true);
});
