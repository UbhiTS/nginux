import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify, type webcrypto } from "node:crypto";
type JsonWebKey = webcrypto.JsonWebKey;
import { isIP } from "node:net";
import type { FastifyRequest } from "fastify";
import { getSettings } from "./db.ts";

// Zero-dependency WebAuthn (Passkeys + FIDO2 Security Keys) verification engine
// built strictly on node:crypto. Supports ES256 (P-256, -7), EdDSA (Ed25519, -8),
// and RS256 (-257) with bounded RFC 8949 CBOR decoding, strict origin + RP ID
// binding, single-use challenges, UV enforcement, and hardware clone detection.

export const COSE_ALG_ES256 = -7;
export const COSE_ALG_EDDSA = -8;
export const COSE_ALG_RS256 = -257;
export const SUPPORTED_COSE_ALGS = [COSE_ALG_ES256, COSE_ALG_EDDSA, COSE_ALG_RS256] as const;

export const ALLOWED_TRANSPORTS = new Set(["internal", "hybrid", "usb", "nfc", "ble"]);

const MAX_CBOR_INPUT = 32_768;
const MAX_CBOR_DEPTH = 6;
const MAX_CBOR_CONTAINER = 256;
const MAX_CBOR_BYTES = 16_384;
const MAX_CBOR_TEXT = 8_192;

const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_CHALLENGES = 2_000;

export type WebauthnPurpose = "register" | "login" | "2fa" | "sudo";

export interface WebauthnChallenge {
  id: string;
  challenge: string; // base64url (32 bytes)
  purpose: WebauthnPurpose;
  rpId: string;
  expectedOrigin: string;
  userId?: string;
  requireUv: boolean;
  expiresAt: number;
}

const challenges = new Map<string, WebauthnChallenge>();

export function toBase64Url(buf: Uint8Array): string {
  return Buffer.from(buf).toString("base64url");
}

export function fromBase64Url(input: string, maxChars = 65_536): Buffer {
  if (typeof input !== "string" || input.length === 0 || input.length > maxChars) {
    throw new Error("Invalid base64url value.");
  }
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(input)) {
    throw new Error("Malformed base64url characters.");
  }
  return Buffer.from(input, "base64url");
}

// ---------- RP ID & Origin derivation ----------

export type RpContextResult =
  | { ok: true; rpId: string; rpName: string; expectedOrigin: string }
  | { ok: false; error: string };

/** Derive the WebAuthn Relying Party ID and expected browser origin from the
 *  request. Binds rpId to the exact portal hostname (PSL-safe across custom
 *  domains, Tailscale *.ts.net, DuckDNS, QNAP cloud, multi-realm portals, and
 *  localhost) while rejecting bare IP literals and non-localhost plain HTTP. */
export function deriveRpContext(req: FastifyRequest): RpContextResult {
  const rawHostname = String(req.hostname ?? "").trim().toLowerCase();
  const reqHost = rawHostname.replace(/^\[([^\]]+)\](?::\d+)?$/, "$1").replace(/:\d+$/, "").replace(/\.$/, "");
  if (!reqHost || isIP(reqHost) !== 0) {
    return {
      ok: false,
      error: "Passkeys and security keys require a domain name (or localhost), not a bare IP address.",
    };
  }
  const isLocalhost = reqHost === "localhost" || reqHost.endsWith(".localhost");
  const proto = req.protocol === "https" ? "https" : "http";
  if (proto !== "https" && !isLocalhost) {
    return {
      ok: false,
      error: "Passkeys and security keys require HTTPS (or http://localhost).",
    };
  }
  let expectedOrigin: string;
  try {
    const u = new URL(`${proto}://${req.host}`);
    if (u.hostname.toLowerCase().replace(/\.$/, "") !== reqHost) {
      return { ok: false, error: "Mismatched Host header." };
    }
    expectedOrigin = u.origin;
  } catch {
    return { ok: false, error: "Invalid request Host header." };
  }
  const rpName = (getSettings().instanceName || "NginUX").slice(0, 64);
  return { ok: true, rpId: reqHost, rpName, expectedOrigin };
}

// ---------- Bounded single-use challenge store ----------

function pruneChallenges(now: number): void {
  if (challenges.size <= MAX_CHALLENGES) return;
  for (const [k, v] of challenges) {
    if (v.expiresAt <= now) challenges.delete(k);
  }
  while (challenges.size > MAX_CHALLENGES) {
    const oldest = challenges.keys().next().value;
    if (oldest === undefined) break;
    challenges.delete(oldest);
  }
}

export function issueWebauthnChallenge(opts: {
  purpose: WebauthnPurpose;
  rpId: string;
  expectedOrigin: string;
  userId?: string;
  requireUv: boolean;
}): WebauthnChallenge {
  const now = Date.now();
  const entry: WebauthnChallenge = {
    id: randomUUID(),
    challenge: randomBytes(32).toString("base64url"),
    purpose: opts.purpose,
    rpId: opts.rpId,
    expectedOrigin: opts.expectedOrigin,
    userId: opts.userId,
    requireUv: opts.requireUv,
    expiresAt: now + CHALLENGE_TTL_MS,
  };
  challenges.set(entry.id, entry);
  pruneChallenges(now);
  return entry;
}

/** Atomically consume a challenge. Single-use: deleted immediately on lookup
 *  so even a failed verification attempt cannot replay or race the challenge. */
export function consumeWebauthnChallenge(
  id: string,
  expectedPurpose: WebauthnPurpose,
  expectedUserId?: string,
): WebauthnChallenge | null {
  const entry = challenges.get(id);
  if (!entry) return null;
  challenges.delete(id);
  if (entry.expiresAt <= Date.now()) return null;
  if (entry.purpose !== expectedPurpose) return null;
  if (expectedUserId !== undefined && entry.userId !== expectedUserId) return null;
  return entry;
}

// ---------- Minimal bounded RFC 8949 CBOR decoder ----------

export type CborValue =
  | number
  | boolean
  | null
  | undefined
  | string
  | Buffer
  | CborValue[]
  | Map<string | number, CborValue>;

function decodeHalfFloat(bits: number): number {
  const sign = (bits & 0x8000) ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const frac = bits & 0x03ff;
  if (exp === 0) return sign * Math.pow(2, -14) * (frac / 1024);
  if (exp === 0x1f) return frac ? NaN : sign * Infinity;
  return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
}

function readCborArg(buf: Buffer, offset: number, info: number): { val: number; next: number } {
  if (info < 24) return { val: info, next: offset };
  if (info === 24) {
    if (offset + 1 > buf.length) throw new Error("Truncated CBOR uint8.");
    return { val: buf.readUInt8(offset), next: offset + 1 };
  }
  if (info === 25) {
    if (offset + 2 > buf.length) throw new Error("Truncated CBOR uint16.");
    return { val: buf.readUInt16BE(offset), next: offset + 2 };
  }
  if (info === 26) {
    if (offset + 4 > buf.length) throw new Error("Truncated CBOR uint32.");
    return { val: buf.readUInt32BE(offset), next: offset + 4 };
  }
  if (info === 27) {
    if (offset + 8 > buf.length) throw new Error("Truncated CBOR uint64.");
    const big = buf.readBigUInt64BE(offset);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("CBOR integer exceeds safe range.");
    return { val: Number(big), next: offset + 8 };
  }
  throw new Error("Unsupported or indefinite-length CBOR argument.");
}

function decodeCborItem(buf: Buffer, offset: number, depth: number): { value: CborValue; nextOffset: number } {
  if (depth > MAX_CBOR_DEPTH) throw new Error("CBOR nesting too deep.");
  if (offset >= buf.length) throw new Error("Unexpected end of CBOR input.");
  const initial = buf[offset];
  const major = initial >> 5;
  const info = initial & 0x1f;
  const pos = offset + 1;

  if (major === 0) {
    const { val, next } = readCborArg(buf, pos, info);
    return { value: val, nextOffset: next };
  }
  if (major === 1) {
    const { val, next } = readCborArg(buf, pos, info);
    const neg = -1 - val;
    if (!Number.isSafeInteger(neg)) throw new Error("CBOR negative integer out of range.");
    return { value: neg === 0 ? -1 : neg, nextOffset: next };
  }
  if (major === 2) {
    const { val: len, next } = readCborArg(buf, pos, info);
    if (len > MAX_CBOR_BYTES || next + len > buf.length) throw new Error("CBOR byte string out of bounds.");
    return { value: Buffer.from(buf.subarray(next, next + len)), nextOffset: next + len };
  }
  if (major === 3) {
    const { val: len, next } = readCborArg(buf, pos, info);
    if (len > MAX_CBOR_TEXT || next + len > buf.length) throw new Error("CBOR text string out of bounds.");
    return { value: buf.subarray(next, next + len).toString("utf8"), nextOffset: next + len };
  }
  if (major === 4) {
    const { val: len, next } = readCborArg(buf, pos, info);
    if (len > MAX_CBOR_CONTAINER) throw new Error("CBOR array too large.");
    const arr: CborValue[] = [];
    let cur = next;
    for (let i = 0; i < len; i++) {
      const item = decodeCborItem(buf, cur, depth + 1);
      arr.push(item.value);
      cur = item.nextOffset;
    }
    return { value: arr, nextOffset: cur };
  }
  if (major === 5) {
    const { val: len, next } = readCborArg(buf, pos, info);
    if (len > MAX_CBOR_CONTAINER) throw new Error("CBOR map too large.");
    const map = new Map<string | number, CborValue>();
    let cur = next;
    for (let i = 0; i < len; i++) {
      const k = decodeCborItem(buf, cur, depth + 1);
      if (typeof k.value !== "string" && typeof k.value !== "number") {
        throw new Error("Unsupported CBOR map key type.");
      }
      if (map.has(k.value)) throw new Error("Duplicate CBOR map key.");
      const v = decodeCborItem(buf, k.nextOffset, depth + 1);
      map.set(k.value, v.value);
      cur = v.nextOffset;
    }
    return { value: map, nextOffset: cur };
  }
  if (major === 7) {
    if (info === 20) return { value: false, nextOffset: pos };
    if (info === 21) return { value: true, nextOffset: pos };
    if (info === 22) return { value: null, nextOffset: pos };
    if (info === 23) return { value: undefined, nextOffset: pos };
    if (info === 25) {
      if (pos + 2 > buf.length) throw new Error("Truncated CBOR float16.");
      return { value: decodeHalfFloat(buf.readUInt16BE(pos)), nextOffset: pos + 2 };
    }
    if (info === 26) {
      if (pos + 4 > buf.length) throw new Error("Truncated CBOR float32.");
      return { value: buf.readFloatBE(pos), nextOffset: pos + 4 };
    }
    if (info === 27) {
      if (pos + 8 > buf.length) throw new Error("Truncated CBOR float64.");
      return { value: buf.readDoubleBE(pos), nextOffset: pos + 8 };
    }
  }
  throw new Error(`Unsupported CBOR major type ${major} (info ${info}).`);
}

export function decodeCborFirst(buf: Buffer, offset = 0): { value: CborValue; nextOffset: number } {
  if (buf.length > MAX_CBOR_INPUT) throw new Error("CBOR input exceeds size limit.");
  return decodeCborItem(buf, offset, 0);
}

export function decodeCborExact(buf: Buffer): CborValue {
  const { value, nextOffset } = decodeCborFirst(buf, 0);
  if (nextOffset !== buf.length) throw new Error("Trailing bytes after CBOR value.");
  return value;
}

// ---------- COSE public key -> JWK + signature verification ----------

export function coseKeyToJwk(cose: CborValue): { jwk: JsonWebKey; coseAlg: number } {
  if (!(cose instanceof Map)) throw new Error("COSE credentialPublicKey must be a CBOR map.");
  const kty = cose.get(1);
  const alg = cose.get(3);

  if (alg === COSE_ALG_ES256) {
    const crv = cose.get(-1);
    const x = cose.get(-2);
    const y = cose.get(-3);
    if (kty !== 2 || crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
      throw new Error("Invalid ES256 COSE public key parameters.");
    }
    const jwk: JsonWebKey = {
      kty: "EC",
      crv: "P-256",
      x: x.toString("base64url"),
      y: y.toString("base64url"),
    };
    // Validate point-on-curve immediately via OpenSSL.
    createPublicKey({ key: jwk, format: "jwk" });
    return { jwk, coseAlg: COSE_ALG_ES256 };
  }

  if (alg === COSE_ALG_EDDSA) {
    const crv = cose.get(-1);
    const x = cose.get(-2);
    if (kty !== 1 || crv !== 6 || !Buffer.isBuffer(x) || x.length !== 32) {
      throw new Error("Invalid Ed25519 COSE public key parameters.");
    }
    const jwk: JsonWebKey = {
      kty: "OKP",
      crv: "Ed25519",
      x: x.toString("base64url"),
    };
    createPublicKey({ key: jwk, format: "jwk" });
    return { jwk, coseAlg: COSE_ALG_EDDSA };
  }

  if (alg === COSE_ALG_RS256) {
    const n = cose.get(-1);
    const e = cose.get(-2);
    if (kty !== 3 || !Buffer.isBuffer(n) || !Buffer.isBuffer(e)) {
      throw new Error("Invalid RS256 COSE public key parameters.");
    }
    // Require >= 2048-bit modulus with high bit set (no leading-zero padding tricks) and odd exponent >= 65537.
    if (n.length < 256 || n.length > 1024 || (n[0] & 0x80) === 0 || e.length < 3 || e.length > 8 || (e[e.length - 1] & 1) === 0) {
      throw new Error("RSA key does not meet minimum strength requirements.");
    }
    let expVal = 0n;
    for (const byte of e) expVal = (expVal << 8n) | BigInt(byte);
    if (expVal < 65537n) throw new Error("RSA public exponent too small.");
    const jwk: JsonWebKey = {
      kty: "RSA",
      n: n.toString("base64url"),
      e: e.toString("base64url"),
    };
    createPublicKey({ key: jwk, format: "jwk" });
    return { jwk, coseAlg: COSE_ALG_RS256 };
  }

  throw new Error(`Unsupported COSE algorithm: ${String(alg)}.`);
}

function verifyWebauthnSignature(coseAlg: number, publicKeyJwkJson: string, signedData: Buffer, signature: Buffer): boolean {
  if (signature.length === 0 || signature.length > 1024) return false;
  let pubKey;
  try {
    const jwk = JSON.parse(publicKeyJwkJson) as JsonWebKey;
    pubKey = createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    return false;
  }
  try {
    if (coseAlg === COSE_ALG_ES256) {
      return verify("sha256", signedData, { key: pubKey, dsaEncoding: "der" }, signature);
    }
    if (coseAlg === COSE_ALG_EDDSA) {
      return verify(null, signedData, pubKey, signature);
    }
    if (coseAlg === COSE_ALG_RS256) {
      return verify("sha256", signedData, pubKey, signature);
    }
    return false;
  } catch {
    return false;
  }
}

// ---------- AuthenticatorData & ClientData verification ----------

interface ParsedAuthData {
  rpIdHash: Buffer;
  userPresent: boolean;
  userVerified: boolean;
  backupEligible: boolean;
  backupState: boolean;
  signCount: number;
  credentialId?: Buffer;
  jwk?: JsonWebKey;
  coseAlg?: number;
}

function parseAuthenticatorData(buf: Buffer, expectAttested: boolean): ParsedAuthData {
  if (buf.length < 37) throw new Error("authenticatorData is shorter than 37 bytes.");
  const rpIdHash = buf.subarray(0, 32);
  const flags = buf[32];
  const userPresent = Boolean(flags & 0x01);
  const userVerified = Boolean(flags & 0x04);
  const backupEligible = Boolean(flags & 0x08);
  const backupState = Boolean(flags & 0x10);
  const attestedData = Boolean(flags & 0x40);
  const extensionData = Boolean(flags & 0x80);

  // WebAuthn Level 3 §6.3.3: BS must not be 1 when BE is 0.
  if (!backupEligible && backupState) {
    throw new Error("Invalid authenticator backup flags (BS=1 while BE=0).");
  }

  const signCount = buf.readUInt32BE(33);

  if (expectAttested) {
    if (!attestedData) throw new Error("Missing attested credential data in registration.");
    if (buf.length < 55) throw new Error("Truncated attested credential data.");
    const credIdLen = buf.readUInt16BE(53);
    if (credIdLen < 1 || credIdLen > 1023 || buf.length <= 55 + credIdLen) {
      throw new Error("Invalid WebAuthn credentialId length.");
    }
    const credentialId = Buffer.from(buf.subarray(55, 55 + credIdLen));
    const coseDecoded = decodeCborFirst(buf, 55 + credIdLen);
    if (extensionData) {
      if (coseDecoded.nextOffset >= buf.length) throw new Error("Missing declared WebAuthn extension data.");
      const extDecoded = decodeCborFirst(buf, coseDecoded.nextOffset);
      if (!(extDecoded.value instanceof Map) || extDecoded.nextOffset !== buf.length) {
        throw new Error("Malformed WebAuthn extension data.");
      }
    } else if (coseDecoded.nextOffset !== buf.length) {
      throw new Error("Unexpected trailing bytes in authenticatorData.");
    }
    const { jwk, coseAlg } = coseKeyToJwk(coseDecoded.value);
    return { rpIdHash, userPresent, userVerified, backupEligible, backupState, signCount, credentialId, jwk, coseAlg };
  }

  if (attestedData) {
    throw new Error("Unexpected attested credential data in assertion.");
  }
  if (extensionData) {
    if (buf.length <= 37) throw new Error("Missing declared WebAuthn extension data.");
    const extDecoded = decodeCborFirst(buf, 37);
    if (!(extDecoded.value instanceof Map) || extDecoded.nextOffset !== buf.length) {
      throw new Error("Malformed WebAuthn assertion extension data.");
    }
  } else if (buf.length !== 37) {
    throw new Error("Unexpected trailing bytes in assertion authenticatorData.");
  }
  return { rpIdHash, userPresent, userVerified, backupEligible, backupState, signCount };
}

function verifyClientData(
  clientDataBytes: Buffer,
  expectedType: "webauthn.create" | "webauthn.get",
  challenge: WebauthnChallenge,
): void {
  if (clientDataBytes.length === 0 || clientDataBytes.length > 8192) {
    throw new Error("Invalid clientDataJSON size.");
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(clientDataBytes.toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new Error("Malformed clientDataJSON.");
  }
  if (!parsed || typeof parsed !== "object") throw new Error("Invalid clientDataJSON payload.");
  if (parsed.type !== expectedType) throw new Error("Unexpected WebAuthn ceremony type.");
  if (parsed.crossOrigin === true) throw new Error("Cross-origin WebAuthn ceremonies are not allowed.");
  if (parsed.origin !== challenge.expectedOrigin) {
    throw new Error("WebAuthn origin mismatch.");
  }
  if (typeof parsed.challenge !== "string") throw new Error("Missing WebAuthn challenge.");
  let clientChallenge: Buffer;
  let expectedChallenge: Buffer;
  try {
    clientChallenge = fromBase64Url(parsed.challenge, 256);
    expectedChallenge = fromBase64Url(challenge.challenge, 256);
  } catch {
    throw new Error("Malformed WebAuthn challenge.");
  }
  if (clientChallenge.length !== expectedChallenge.length || !timingSafeEqual(clientChallenge, expectedChallenge)) {
    throw new Error("WebAuthn challenge mismatch.");
  }
}

function verifyRpIdAndFlags(auth: ParsedAuthData, challenge: WebauthnChallenge): void {
  const expectedRpHash = createHash("sha256").update(challenge.rpId, "utf8").digest();
  if (auth.rpIdHash.length !== expectedRpHash.length || !timingSafeEqual(auth.rpIdHash, expectedRpHash)) {
    throw new Error("WebAuthn RP ID hash mismatch.");
  }
  if (!auth.userPresent) {
    throw new Error("Authenticator did not confirm user presence.");
  }
  if (challenge.requireUv && !auth.userVerified) {
    throw new Error("User verification (biometric or PIN) is required for this passkey action.");
  }
}

// ---------- High-level registration & assertion ceremonies ----------

export interface RegistrationPayload {
  id: string;
  rawId?: string;
  type: string;
  response: {
    clientDataJSON: string;
    attestationObject: string;
    transports?: string[];
  };
}

export interface VerifiedRegistration {
  credentialId: string; // canonical base64url
  publicKeyJwk: string; // JSON string
  coseAlg: number;
  signCount: number;
  rpId: string;
  transports: string[];
  backedUp: boolean;
  userVerified: boolean;
}

export function verifyRegistrationResponse(
  payload: RegistrationPayload,
  challenge: WebauthnChallenge,
): VerifiedRegistration {
  if (payload.type !== "public-key") throw new Error("Unsupported credential type.");
  const clientIdBytes = fromBase64Url(payload.id, 1400);
  if (payload.rawId !== undefined) {
    const rawIdBytes = fromBase64Url(payload.rawId, 1400);
    if (rawIdBytes.length !== clientIdBytes.length || !timingSafeEqual(rawIdBytes, clientIdBytes)) {
      throw new Error("Mismatched credential id and rawId.");
    }
  }
  const clientDataBytes = fromBase64Url(payload.response.clientDataJSON, 12_000);
  verifyClientData(clientDataBytes, "webauthn.create", challenge);

  const attObjBytes = fromBase64Url(payload.response.attestationObject, 44_000);
  const attMap = decodeCborExact(attObjBytes);
  if (!(attMap instanceof Map)) throw new Error("Invalid attestationObject CBOR.");
  const authDataBytes = attMap.get("authData");
  if (!Buffer.isBuffer(authDataBytes)) throw new Error("Missing authData in attestationObject.");

  const auth = parseAuthenticatorData(authDataBytes, true);
  verifyRpIdAndFlags(auth, challenge);

  if (!auth.credentialId || !auth.jwk || auth.coseAlg === undefined) {
    throw new Error("Incomplete attested credential data.");
  }
  if (auth.credentialId.length !== clientIdBytes.length || !timingSafeEqual(auth.credentialId, clientIdBytes)) {
    throw new Error("Credential ID does not match attested authenticatorData.");
  }

  const cleanTransports = Array.from(
    new Set((payload.response.transports ?? []).filter((t) => ALLOWED_TRANSPORTS.has(t))),
  ).slice(0, 5);

  return {
    credentialId: toBase64Url(auth.credentialId),
    publicKeyJwk: JSON.stringify(auth.jwk),
    coseAlg: auth.coseAlg,
    signCount: auth.signCount,
    rpId: challenge.rpId,
    transports: cleanTransports,
    backedUp: auth.backupState,
    userVerified: auth.userVerified,
  };
}

export interface AssertionPayload {
  id: string;
  rawId?: string;
  type: string;
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string | null;
  };
}

export interface StoredCredentialForVerify {
  credentialId: string;
  userId: string;
  publicKeyJwk: string;
  coseAlg: number;
  signCount: number;
  rpId: string;
}

export type AssertionVerifyResult =
  | { ok: true; newSignCount: number; userVerified: boolean }
  | { ok: false; error: string; cloneSuspected?: boolean };

export function verifyAssertionResponse(
  payload: AssertionPayload,
  challenge: WebauthnChallenge,
  stored: StoredCredentialForVerify,
): AssertionVerifyResult {
  try {
    if (payload.type !== "public-key") return { ok: false, error: "Unsupported credential type." };
    const idBytes = fromBase64Url(payload.id, 1400);
    if (payload.rawId !== undefined) {
      const rawBytes = fromBase64Url(payload.rawId, 1400);
      if (rawBytes.length !== idBytes.length || !timingSafeEqual(rawBytes, idBytes)) {
        return { ok: false, error: "Mismatched credential id and rawId." };
      }
    }
    const storedIdBytes = fromBase64Url(stored.credentialId, 1400);
    if (idBytes.length !== storedIdBytes.length || !timingSafeEqual(idBytes, storedIdBytes)) {
      return { ok: false, error: "Credential mismatch." };
    }
    if (stored.rpId !== challenge.rpId) {
      return { ok: false, error: "This key was registered for a different domain." };
    }
    if (payload.response.userHandle) {
      const handleStr = fromBase64Url(payload.response.userHandle, 256).toString("utf8");
      if (handleStr !== stored.userId) {
        return { ok: false, error: "Authenticator user handle mismatch." };
      }
    }

    const clientDataBytes = fromBase64Url(payload.response.clientDataJSON, 12_000);
    verifyClientData(clientDataBytes, "webauthn.get", challenge);

    const authDataBytes = fromBase64Url(payload.response.authenticatorData, 8_192);
    const auth = parseAuthenticatorData(authDataBytes, false);
    verifyRpIdAndFlags(auth, challenge);

    const sigBytes = fromBase64Url(payload.response.signature, 2_048);
    const clientDataHash = createHash("sha256").update(clientDataBytes).digest();
    const signedData = Buffer.concat([authDataBytes, clientDataHash]);
    if (!verifyWebauthnSignature(stored.coseAlg, stored.publicKeyJwk, signedData, sigBytes)) {
      return { ok: false, error: "Invalid authenticator signature." };
    }

    // Clone detection (WebAuthn §7.2 step 21): synced passkeys report signCount = 0
    // on both sides; any hardware counter (> 0 on either side) MUST strictly advance.
    if (stored.signCount > 0 || auth.signCount > 0) {
      if (auth.signCount <= stored.signCount) {
        return {
          ok: false,
          error: "Authenticator signature counter did not advance (possible cloned security key).",
          cloneSuspected: true,
        };
      }
    }

    return {
      ok: true,
      newSignCount: Math.max(stored.signCount, auth.signCount),
      userVerified: auth.userVerified,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "WebAuthn verification failed." };
  }
}
