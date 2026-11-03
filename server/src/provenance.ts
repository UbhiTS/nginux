// Token-free release provenance verification for the self-updater.
//
// Every NginUX release image is signed by `actions/attest-build-provenance` in
// release.yml: a short-lived Fulcio certificate bound to that workflow run signs
// an in-toto SLSA provenance statement, and the signature is logged in the public
// Rekor transparency log (Sigstore public-good instance). This module checks that
// signature in-process, with no GitHub CLI and no GitHub token:
//
//   1. resolve the release tag to its immutable manifest digest on GHCR
//      (anonymous pull token, digest computed from the manifest bytes)
//   2. fetch that digest's bundles from GitHub's public attestations API
//   3. verify each bundle with sigstore-js against the Sigstore trust root (TUF):
//      Fulcio chain, embedded SCT, Rekor inclusion proof + promise, signing time
//      inside the certificate's validity, and the DSSE signature
//   4. pin the GitHub Actions identity Fulcio embedded in the certificate:
//      release workflow @ refs/heads/main of this repository, built from the
//      release tag's exact commit on a GitHub-hosted runner
//   5. require the signed statement to name exactly this image digest
//
// Only a bundle that passes every step yields `ghcr.io/ubhits/nginux@sha256:<digest>`,
// which is the only reference the updater will ever pull.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleFromJSON, type Bundle } from "@sigstore/bundle";
import { ASN1Obj, X509Certificate } from "@sigstore/core";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { getTrustedRoot } from "@sigstore/tuf";
import { Verifier, toSignedEntity, toTrustMaterial } from "@sigstore/verify";
import { VERSION } from "./version.ts";

/** GitHub REST base for this repository (tests may point it elsewhere). */
export const UPDATE_API = process.env.NGINUX_UPDATE_API ?? "https://api.github.com/repos/UbhiTS/nginux";
/** The one trusted image repository. */
export const UPDATE_IMAGE = "ghcr.io/ubhits/nginux";
const REGISTRY = "https://ghcr.io";
const REGISTRY_REPO = "ubhits/nginux";

/** Who is allowed to have signed a release image. */
export const RELEASE_IDENTITY = {
  issuer: "https://token.actions.githubusercontent.com",
  workflow: "https://github.com/UbhiTS/nginux/.github/workflows/release.yml@refs/heads/main",
  repository: "https://github.com/UbhiTS/nginux",
  ref: "refs/heads/main",
  runner: "github-hosted",
} as const;

// Fulcio certificate extensions (https://github.com/sigstore/fulcio/blob/main/docs/oid-info.md).
// The 1.3.6.1.4.1.57264.1.8+ family is DER-encoded UTF8String.
const FULCIO_OID = {
  issuer: "1.3.6.1.4.1.57264.1.8",
  buildSigner: "1.3.6.1.4.1.57264.1.9",
  runnerEnvironment: "1.3.6.1.4.1.57264.1.11",
  sourceRepository: "1.3.6.1.4.1.57264.1.12",
  sourceDigest: "1.3.6.1.4.1.57264.1.13",
  sourceRef: "1.3.6.1.4.1.57264.1.14",
} as const;

const IN_TOTO_PAYLOAD_TYPE = "application/vnd.in-toto+json";
const IN_TOTO_STATEMENT_V1 = "https://in-toto.io/Statement/v1";
const SLSA_PROVENANCE_V1 = "https://slsa.dev/provenance/v1";
const TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const MAX_BUNDLES = 10;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
const UA = `nginux/${VERSION}`;
const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");
const SAN_RE = new RegExp(`^${RELEASE_IDENTITY.workflow.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
// GitHub serves `bundle_url` downloads from its attestation blob store.
const BUNDLE_URL_HOST_SUFFIXES = [".blob.core.windows.net", ".githubusercontent.com"];

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The GitHub Actions identity claims Fulcio copied from the workflow's OIDC token. */
export interface ReleaseClaims {
  issuer?: string;
  san?: string;
  buildSigner?: string;
  runnerEnvironment?: string;
  sourceRepository?: string;
  sourceDigest?: string;
  sourceRef?: string;
}

/** Policy over the signing certificate's identity claims. Returns null when they
 *  match a release built by release.yml on main from `sourceSha`. */
export function releaseClaimsError(c: ReleaseClaims, sourceSha: string): string | null {
  if (c.issuer !== RELEASE_IDENTITY.issuer) return `signed through an unexpected OIDC issuer (${c.issuer ?? "none"})`;
  if (c.san !== RELEASE_IDENTITY.workflow) return `signed by an unexpected identity (${c.san ?? "none"})`;
  if (c.buildSigner !== RELEASE_IDENTITY.workflow) return `signed by an unexpected workflow (${c.buildSigner ?? "none"})`;
  if (c.sourceRepository !== RELEASE_IDENTITY.repository) return `built from an unexpected repository (${c.sourceRepository ?? "none"})`;
  if (c.sourceRef !== RELEASE_IDENTITY.ref) return `built from an unexpected ref (${c.sourceRef ?? "none"})`;
  if (!c.sourceDigest || c.sourceDigest.toLowerCase() !== sourceSha.toLowerCase()) {
    return `built from commit ${c.sourceDigest ?? "none"}, not the release tag's commit ${sourceSha}`;
  }
  if (c.runnerEnvironment !== RELEASE_IDENTITY.runner) {
    return `built on a ${c.runnerEnvironment ?? "unknown"} runner (a GitHub-hosted runner is required)`;
  }
  return null;
}

function fulcioExtension(cert: X509Certificate, oid: string): string | undefined {
  const ext = cert.extension(oid);
  if (!ext) return undefined;
  // `value` is the extnValue OCTET STRING's content: the DER of the UTF8String.
  const inner = ASN1Obj.parseBuffer(Buffer.from(ext.value));
  if (inner.tag.number !== 0x0c || inner.tag.constructed) throw new Error(`certificate extension ${oid} is not a UTF8String`);
  return inner.value.toString("utf8");
}

function leafCertificate(bundle: Bundle): X509Certificate {
  const material = bundle.verificationMaterial.content;
  if (material.$case === "certificate") return X509Certificate.parse(Buffer.from(material.certificate.rawBytes));
  if (material.$case === "x509CertificateChain" && material.x509CertificateChain.certificates.length) {
    return X509Certificate.parse(Buffer.from(material.x509CertificateChain.certificates[0].rawBytes));
  }
  throw new Error("attestation is not signed with a Sigstore certificate");
}

export function certificateClaims(cert: X509Certificate): ReleaseClaims {
  return {
    issuer: fulcioExtension(cert, FULCIO_OID.issuer),
    san: cert.subjectAltName,
    buildSigner: fulcioExtension(cert, FULCIO_OID.buildSigner),
    runnerEnvironment: fulcioExtension(cert, FULCIO_OID.runnerEnvironment),
    sourceRepository: fulcioExtension(cert, FULCIO_OID.sourceRepository),
    sourceDigest: fulcioExtension(cert, FULCIO_OID.sourceDigest),
    sourceRef: fulcioExtension(cert, FULCIO_OID.sourceRef),
  };
}

/** The signed in-toto statement must be SLSA provenance naming exactly this image digest. */
function checkStatement(payload: Buffer, digest: string): void {
  let statement: { _type?: unknown; predicateType?: unknown; subject?: unknown };
  try {
    statement = JSON.parse(payload.toString("utf8")) as typeof statement;
  } catch {
    throw new Error("attestation payload is not JSON");
  }
  if (statement._type !== IN_TOTO_STATEMENT_V1) throw new Error("attestation is not an in-toto v1 statement");
  if (statement.predicateType !== SLSA_PROVENANCE_V1) {
    throw new Error(`attestation is not SLSA build provenance (${String(statement.predicateType)})`);
  }
  const subjects = Array.isArray(statement.subject) ? (statement.subject as Array<{ name?: unknown; digest?: { sha256?: unknown } }>) : [];
  const ours = subjects.filter((s) => String(s?.name ?? "").toLowerCase() === UPDATE_IMAGE);
  if (ours.length !== 1 || String(ours[0]?.digest?.sha256 ?? "").toLowerCase() !== digest) {
    throw new Error("signed provenance does not name this exact NginUX image digest");
  }
}

function verifyBundle(raw: unknown, digest: string, sourceSha: string, verifier: Verifier): void {
  const bundle = bundleFromJSON(raw);
  if (bundle.content.$case !== "dsseEnvelope") throw new Error("attestation is not a DSSE envelope");
  const envelope = bundle.content.dsseEnvelope;
  if (envelope.payloadType !== IN_TOTO_PAYLOAD_TYPE) throw new Error(`unexpected attestation payload type ${envelope.payloadType}`);
  // Cheap structural gate first; nothing in the payload is trusted until the
  // signature below verifies (both must pass).
  checkStatement(envelope.payload, digest);
  // Fulcio chain + SCT, Rekor inclusion proof/promise, signing time, DSSE signature,
  // plus the SAN/issuer policy.
  verifier.verify(toSignedEntity(bundle), {
    subjectAlternativeName: SAN_RE,
    extensions: { issuer: RELEASE_IDENTITY.issuer },
  });
  const problem = releaseClaimsError(certificateClaims(leafCertificate(bundle)), sourceSha);
  if (problem) throw new Error(problem);
}

/**
 * Verify GitHub attestation bundles for one release image. Pure and synchronous
 * given a trust root. Returns the digest-pinned image reference, or throws with
 * the first bundle's failure reason.
 */
export function verifyProvenanceBundles(
  bundles: unknown[],
  expected: { digest: string; sourceSha: string },
  trustedRoot: TrustedRoot,
): string {
  const digest = expected.digest.toLowerCase();
  const sourceSha = expected.sourceSha.toLowerCase();
  if (!DIGEST_RE.test(digest)) throw new Error("Release image digest must be a sha256 hex string.");
  if (!COMMIT_RE.test(sourceSha)) throw new Error("Attestation source must be a full Git commit SHA.");
  if (!bundles.length) throw new Error("GitHub has no signed provenance for this release image yet.");
  // Defaults: >= 1 Rekor entry, >= 1 SCT, >= 1 verified signing timestamp.
  const verifier = new Verifier(toTrustMaterial(trustedRoot));
  let firstError = "";
  for (const raw of bundles.slice(0, MAX_BUNDLES)) {
    try {
      verifyBundle(raw, digest, sourceSha, verifier);
      return `${UPDATE_IMAGE}@sha256:${digest}`;
    } catch (e) {
      firstError ||= errMsg(e);
    }
  }
  throw new Error(`Release signature check failed: ${firstError}`);
}

/** Decode raw (block-format) Snappy, which is how GitHub serves `bundle_url`
 *  downloads. Bounds-checked and capped at `maxLength` decoded bytes. */
export function snappyDecode(src: Uint8Array, maxLength: number): Buffer {
  let pos = 0;
  let length = 0;
  for (let shift = 0; ; shift += 7) {
    if (pos >= src.length || shift > 28) throw new Error("snappy: malformed length preamble");
    const b = src[pos++];
    length += (b & 0x7f) * 2 ** shift;
    if (b < 0x80) break;
  }
  if (length > maxLength) throw new Error("snappy: decoded size exceeds the limit");
  const out = Buffer.alloc(length);
  let o = 0;
  while (pos < src.length) {
    const tag = src[pos++];
    const kind = tag & 3;
    if (kind === 0) {
      let len = tag >>> 2;
      if (len >= 60) {
        const extra = len - 59; // 1-4 little-endian length bytes follow
        if (pos + extra > src.length) throw new Error("snappy: truncated literal length");
        len = 0;
        for (let i = 0; i < extra; i++) len += src[pos + i] * 2 ** (8 * i);
        pos += extra;
      }
      len += 1;
      if (pos + len > src.length || o + len > length) throw new Error("snappy: literal overruns the buffer");
      out.set(src.subarray(pos, pos + len), o);
      pos += len;
      o += len;
      continue;
    }
    let len: number;
    let offset: number;
    if (kind === 1) {
      if (pos + 1 > src.length) throw new Error("snappy: truncated copy");
      len = ((tag >>> 2) & 7) + 4;
      offset = ((tag >>> 5) << 8) | src[pos];
      pos += 1;
    } else if (kind === 2) {
      if (pos + 2 > src.length) throw new Error("snappy: truncated copy");
      len = (tag >>> 2) + 1;
      offset = src[pos] | (src[pos + 1] << 8);
      pos += 2;
    } else {
      if (pos + 4 > src.length) throw new Error("snappy: truncated copy");
      len = (tag >>> 2) + 1;
      offset = src[pos] + src[pos + 1] * 2 ** 8 + src[pos + 2] * 2 ** 16 + src[pos + 3] * 2 ** 24;
      pos += 4;
    }
    if (offset === 0 || offset > o || o + len > length) throw new Error("snappy: copy outside the decoded data");
    // Byte-wise on purpose: copies may overlap their own output (run-length style).
    for (let i = 0; i < len; i++, o++) out[o] = out[o - offset];
  }
  if (o !== length) throw new Error("snappy: decoded size mismatch");
  return out;
}

async function readCapped(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers?.get?.("content-length") ?? 0);
  if (declared > max) throw new Error("response is too large");
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > max) throw new Error("response is too large");
  return body;
}

/** Resolve a release tag to the sha256 digest of its manifest (multi-arch index) on GHCR. */
export async function resolveReleaseDigest(tag: string): Promise<string> {
  if (!TAG_RE.test(tag)) throw new Error(`Invalid release tag: ${tag}`);
  // Public GHCR images still need a (free, anonymous) bearer token per pull.
  const tokenRes = await fetch(`${REGISTRY}/token?service=ghcr.io&scope=repository:${REGISTRY_REPO}:pull`, {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!tokenRes.ok) throw new Error(`GHCR refused an anonymous pull token (HTTP ${tokenRes.status})`);
  const token = ((await tokenRes.json()) as { token?: unknown } | null)?.token;
  if (typeof token !== "string" || !token) throw new Error("GHCR returned no pull token");
  const res = await fetch(`${REGISTRY}/v2/${REGISTRY_REPO}/manifests/${tag}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT, "User-Agent": UA },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GHCR has no ${tag} image (HTTP ${res.status})`);
  // The digest is computed from the bytes we received, never taken on trust.
  const digest = createHash("sha256").update(await readCapped(res, MAX_MANIFEST_BYTES)).digest("hex");
  const header = res.headers?.get?.("docker-content-digest");
  if (header && header.toLowerCase() !== `sha256:${digest}`) throw new Error("GHCR's manifest bytes don't match its digest header");
  return digest;
}

/** Only https downloads from GitHub's attestation blob store, never IP literals or credentials. */
export function bundleUrlAllowed(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
  const host = u.hostname.toLowerCase();
  if (isIP(host.replace(/^\[|\]$/g, ""))) return false;
  return BUNDLE_URL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
}

async function fetchBundleUrl(raw: string): Promise<unknown> {
  if (!bundleUrlAllowed(raw)) throw new Error("GitHub returned an attestation bundle URL on an unexpected host");
  const res = await fetch(raw, { headers: { "User-Agent": UA }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`attestation bundle download failed (HTTP ${res.status})`);
  return JSON.parse(snappyDecode(await readCapped(res, MAX_BUNDLE_BYTES), MAX_BUNDLE_BYTES).toString("utf8")) as unknown;
}

/** Provenance bundles GitHub holds for an image digest (anonymous; public repository). */
export async function fetchAttestationBundles(digest: string): Promise<unknown[]> {
  if (!DIGEST_RE.test(digest)) throw new Error("Release image digest must be a sha256 hex string.");
  const res = await fetch(`${UPDATE_API}/attestations/sha256:${digest}?per_page=${MAX_BUNDLES}&predicate_type=provenance`, {
    headers: { "User-Agent": UA, Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`GitHub's attestation API returned HTTP ${res.status}`);
  const body = (await res.json()) as { attestations?: unknown } | null;
  const list = Array.isArray(body?.attestations) ? (body.attestations as Array<{ bundle?: unknown; bundle_url?: unknown }>) : [];
  const bundles: unknown[] = [];
  let downloadError = "";
  for (const a of list.slice(0, MAX_BUNDLES)) {
    if (a?.bundle && typeof a.bundle === "object") {
      bundles.push(a.bundle);
    } else if (typeof a?.bundle_url === "string") {
      try {
        bundles.push(await fetchBundleUrl(a.bundle_url));
      } catch (e) {
        downloadError ||= errMsg(e);
      }
    }
  }
  if (!bundles.length && downloadError) throw new Error(downloadError);
  return bundles;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const TRUST_ROOT_TTL_MS = 6 * 3600_000;
let trustRoot: Promise<TrustedRoot> | null = null;
let trustRootAt = 0;

/** Sigstore public-good trust root via TUF (signed, freshness-checked, rotation-aware),
 *  cached on the data volume; a brief TUF outage is bridged by cached metadata that is
 *  still fresh. Fails closed otherwise. Air-gapped installs (and tests) can pin a
 *  trusted_root.json with NGINUX_SIGSTORE_TRUSTED_ROOT instead. */
export function loadTrustedRoot(): Promise<TrustedRoot> {
  const pinned = process.env.NGINUX_SIGSTORE_TRUSTED_ROOT;
  if (pinned) {
    return readFile(pinned, "utf8")
      .then((text) => TrustedRoot.fromJSON(JSON.parse(text)))
      .catch((e: unknown) => { throw new Error(`Couldn't read NGINUX_SIGSTORE_TRUSTED_ROOT: ${errMsg(e)}`); });
  }
  if (trustRoot && Date.now() - trustRootAt < TRUST_ROOT_TTL_MS) return trustRoot;
  const cachePath = join(process.env.NGINUX_DATA_DIR ?? join(HERE, "..", "data"), "cache", "sigstore-tuf");
  trustRootAt = Date.now();
  const pending: Promise<TrustedRoot> = getTrustedRoot({ cachePath, timeout: 15_000 })
    .catch(() => getTrustedRoot({ cachePath, forceCache: true }))
    .catch((e: unknown) => {
      if (trustRoot === pending) trustRoot = null;
      throw new Error(`Couldn't load the Sigstore trust root: ${errMsg(e)}`);
    });
  trustRoot = pending;
  return pending;
}

/** Full check for one release: returns `ghcr.io/ubhits/nginux@sha256:<digest>`. */
export async function verifyReleaseImage(tag: string, sourceSha: string): Promise<string> {
  const digest = await resolveReleaseDigest(tag);
  const bundles = await fetchAttestationBundles(digest);
  if (!bundles.length) throw new Error("GitHub has no signed provenance for this release image yet.");
  return verifyProvenanceBundles(bundles, { digest, sourceSha }, await loadTrustedRoot());
}
