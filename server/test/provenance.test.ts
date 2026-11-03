// Token-free release provenance verification (server/src/provenance.ts).
// Pinned against the REAL attestation GitHub issued for ghcr.io/ubhits/nginux:v0.1.25
// (bundle + Snappy `bundle_url` copy in test/fixtures) and the Sigstore public-good
// trust root shipped inside @sigstore/tuf, so the whole check runs offline:
// Fulcio chain, SCT, Rekor inclusion, DSSE signature, identity claims, digest.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setupTestEnv } from "./helpers.ts";

process.env.NGINUX_UPDATE_API = "https://api.github.test/repos/x/y";
setupTestEnv();
const { TrustedRoot } = await import("@sigstore/protobuf-specs");
const { X509Certificate } = await import("@sigstore/core");
const {
  RELEASE_IDENTITY,
  bundleUrlAllowed,
  certificateClaims,
  fetchAttestationBundles,
  releaseClaimsError,
  resolveReleaseDigest,
  snappyDecode,
  verifyProvenanceBundles,
  verifyReleaseImage,
} = await import("../src/provenance.ts");

const fixture = (name: string) => new URL(`./fixtures/${name}`, import.meta.url);
const BUNDLE_TEXT = readFileSync(fixture("provenance-v0.1.25.bundle.json"), "utf8");
const BUNDLE_SN = readFileSync(fixture("provenance-v0.1.25.bundle.json.sn"));
const ROOT = TrustedRoot.fromJSON(JSON.parse(readFileSync(fixture("sigstore-trusted-root.json"), "utf8")));
const DIGEST = "ccf6365d642d5bbbd275c6e645b2bafcc265688c1a42564815aeef8d6357566c";
const SHA = "e90ce7e7b754f767b74fa72d7d9f695adbed884b"; // v0.1.25's commit
const bundle = () => JSON.parse(BUNDLE_TEXT) as {
  verificationMaterial: { certificate: { rawBytes: string } };
  dsseEnvelope: { payload: string; signatures: Array<{ sig: string }> };
};

// ---- fetch stub (GHCR + GitHub API), restored after every test ----
const realFetch = globalThis.fetch;
type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;
function stubFetch(handler: Handler): void {
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => handler(String(url), init)) as typeof fetch;
}
afterEach(() => { globalThis.fetch = realFetch; });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

// ---------------------------------------------------------------------------
// 1. Full cryptographic verification of a real release attestation
// ---------------------------------------------------------------------------
test("the real v0.1.25 attestation verifies offline and pins the image by digest", () => {
  assert.equal(verifyProvenanceBundles([bundle()], { digest: DIGEST, sourceSha: SHA }, ROOT), `ghcr.io/ubhits/nginux@sha256:${DIGEST}`);
  // Case-insensitive inputs normalise to the same pinned reference.
  assert.equal(
    verifyProvenanceBundles([bundle()], { digest: DIGEST.toUpperCase(), sourceSha: SHA.toUpperCase() }, ROOT),
    `ghcr.io/ubhits/nginux@sha256:${DIGEST}`,
  );
});

test("a genuine signature for a different commit is rejected (tag must match the signed source)", () => {
  assert.throws(
    () => verifyProvenanceBundles([bundle()], { digest: DIGEST, sourceSha: "0".repeat(40) }, ROOT),
    /not the release tag's commit/,
  );
});

test("a genuine signature is not accepted for a different image digest", () => {
  assert.throws(
    () => verifyProvenanceBundles([bundle()], { digest: "ab".repeat(32), sourceSha: SHA }, ROOT),
    /does not name this exact NginUX image digest/,
  );
});

test("rewriting the signed statement to name another digest breaks the DSSE signature", () => {
  const forged = bundle();
  const evil = "ee".repeat(32);
  const statement = Buffer.from(forged.dsseEnvelope.payload, "base64").toString("utf8").replace(DIGEST, evil);
  forged.dsseEnvelope.payload = Buffer.from(statement).toString("base64");
  assert.throws(() => verifyProvenanceBundles([forged], { digest: evil, sourceSha: SHA }, ROOT), /Release signature check failed/);
});

test("a corrupted signature is rejected", () => {
  const forged = bundle();
  const sig = Buffer.from(forged.dsseEnvelope.signatures[0].sig, "base64");
  sig[sig.length - 1] ^= 0xff;
  forged.dsseEnvelope.signatures[0].sig = sig.toString("base64");
  assert.throws(() => verifyProvenanceBundles([forged], { digest: DIGEST, sourceSha: SHA }, ROOT), /Release signature check failed/);
});

test("an empty trust root (unknown CA/logs) fails closed", () => {
  const empty = TrustedRoot.fromJSON({ mediaType: "application/vnd.dev.sigstore.trustedroot+json;version=0.1", tlogs: [], certificateAuthorities: [], ctlogs: [], timestampAuthorities: [] });
  assert.throws(() => verifyProvenanceBundles([bundle()], { digest: DIGEST, sourceSha: SHA }, empty), /Release signature check failed/);
});

test("missing, malformed, or mis-shaped bundles never verify", () => {
  assert.throws(() => verifyProvenanceBundles([], { digest: DIGEST, sourceSha: SHA }, ROOT), /no signed provenance/i);
  assert.throws(() => verifyProvenanceBundles([{ not: "a bundle" }], { digest: DIGEST, sourceSha: SHA }, ROOT), /Release signature check failed/);
  assert.throws(() => verifyProvenanceBundles([bundle()], { digest: "deadbeef", sourceSha: SHA }, ROOT), /sha256 hex/);
  assert.throws(() => verifyProvenanceBundles([bundle()], { digest: DIGEST, sourceSha: "e90ce7e" }, ROOT), /full Git commit SHA/);
  // A bad bundle first does not mask a good one later in the list.
  assert.equal(verifyProvenanceBundles([{ junk: true }, bundle()], { digest: DIGEST, sourceSha: SHA }, ROOT), `ghcr.io/ubhits/nginux@sha256:${DIGEST}`);
});

// ---------------------------------------------------------------------------
// 2. Identity policy over the Fulcio certificate claims
// ---------------------------------------------------------------------------
test("certificate claims are read from the real Fulcio certificate", () => {
  const cert = X509Certificate.parse(Buffer.from(bundle().verificationMaterial.certificate.rawBytes, "base64"));
  assert.deepEqual(certificateClaims(cert), {
    issuer: RELEASE_IDENTITY.issuer,
    san: RELEASE_IDENTITY.workflow,
    buildSigner: RELEASE_IDENTITY.workflow,
    runnerEnvironment: "github-hosted",
    sourceRepository: RELEASE_IDENTITY.repository,
    sourceDigest: SHA,
    sourceRef: "refs/heads/main",
  });
});

test("identity policy pins issuer, workflow, repository, ref, commit, and a GitHub-hosted runner", () => {
  const good = {
    issuer: RELEASE_IDENTITY.issuer,
    san: RELEASE_IDENTITY.workflow,
    buildSigner: RELEASE_IDENTITY.workflow,
    runnerEnvironment: "github-hosted",
    sourceRepository: RELEASE_IDENTITY.repository,
    sourceDigest: SHA,
    sourceRef: "refs/heads/main",
  };
  assert.equal(releaseClaimsError(good, SHA), null);
  assert.equal(releaseClaimsError({ ...good, sourceDigest: SHA.toUpperCase() }, SHA), null);
  const cases: Array<[Partial<typeof good>, RegExp]> = [
    [{ issuer: "https://accounts.google.com" }, /OIDC issuer/],
    [{ san: "https://github.com/attacker/nginux/.github/workflows/release.yml@refs/heads/main" }, /unexpected identity/],
    [{ buildSigner: "https://github.com/UbhiTS/nginux/.github/workflows/ci.yml@refs/heads/main" }, /unexpected workflow/],
    [{ sourceRepository: "https://github.com/attacker/nginux" }, /unexpected repository/],
    [{ sourceRef: "refs/heads/feature" }, /unexpected ref/],
    [{ sourceDigest: "1".repeat(40) }, /not the release tag's commit/],
    [{ sourceDigest: undefined }, /not the release tag's commit/],
    [{ runnerEnvironment: "self-hosted" }, /GitHub-hosted runner is required/],
  ];
  for (const [patch, re] of cases) assert.match(releaseClaimsError({ ...good, ...patch }, SHA) ?? "", re);
});

// ---------------------------------------------------------------------------
// 3. Snappy (GitHub's bundle_url encoding) + bundle_url host policy
// ---------------------------------------------------------------------------
test("snappyDecode reproduces the inline bundle from GitHub's bundle_url download", () => {
  assert.deepEqual(JSON.parse(snappyDecode(BUNDLE_SN, 2 * 1024 * 1024).toString("utf8")), JSON.parse(BUNDLE_TEXT));
});

test("snappyDecode is bounds-checked", () => {
  assert.throws(() => snappyDecode(BUNDLE_SN, 1024), /exceeds the limit/);
  assert.throws(() => snappyDecode(BUNDLE_SN.subarray(0, BUNDLE_SN.length - 7), 2 * 1024 * 1024), /snappy/);
  assert.throws(() => snappyDecode(Uint8Array.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x01]), 1 << 20), /preamble/);
  // length 4, then a copy (tag 0b01) reaching back before the start of the output
  assert.throws(() => snappyDecode(Uint8Array.from([0x04, 0x01, 0x05]), 64), /copy outside/);
  // length 3 declared, literal "ab" only
  assert.throws(() => snappyDecode(Uint8Array.from([0x03, 0x04, 0x61, 0x62]), 64), /size mismatch/);
  // overlapping copy: literal "a" then copy len 4 offset 1 -> "aaaaa"
  assert.equal(snappyDecode(Uint8Array.from([0x05, 0x00, 0x61, 0x01, 0x01]), 64).toString(), "aaaaa");
});

test("bundle_url downloads are limited to GitHub's attestation storage over https", () => {
  assert.equal(bundleUrlAllowed("https://tmaproduction.blob.core.windows.net/attestations/1/2.json.sn?se=x&sig=y"), true);
  assert.equal(bundleUrlAllowed("https://objects.githubusercontent.com/a/b.json.sn"), true);
  for (const bad of [
    "http://tmaproduction.blob.core.windows.net/a.sn",
    "https://blob.core.windows.net.attacker.example/a.sn",
    "https://.blob.core.windows.net/a.sn",
    "https://169.254.169.254/latest/meta-data",
    "https://user:pw@tmaproduction.blob.core.windows.net/a.sn",
    "https://tmaproduction.blob.core.windows.net:8443/a.sn",
    "file:///etc/passwd",
    "not a url",
  ]) assert.equal(bundleUrlAllowed(bad), false, bad);
});

// ---------------------------------------------------------------------------
// 4. Network plumbing with a stubbed GHCR + GitHub API
// ---------------------------------------------------------------------------
const MANIFEST = JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [] });
const MANIFEST_DIGEST = createHash("sha256").update(MANIFEST).digest("hex");

test("resolveReleaseDigest hashes the manifest bytes itself and cross-checks GHCR's header", async () => {
  const seen: string[] = [];
  stubFetch((url, init) => {
    seen.push(url);
    if (url.startsWith("https://ghcr.io/token?")) return json({ token: "anon" });
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer anon");
    return new Response(MANIFEST, { status: 200, headers: { "docker-content-digest": `sha256:${MANIFEST_DIGEST}` } });
  });
  assert.equal(await resolveReleaseDigest("v1.2.3"), MANIFEST_DIGEST);
  assert.ok(seen[1].endsWith("/v2/ubhits/nginux/manifests/v1.2.3"), "pins the upstream repository and the exact tag");

  stubFetch((url) => url.startsWith("https://ghcr.io/token?")
    ? json({ token: "anon" })
    : new Response(MANIFEST, { status: 200, headers: { "docker-content-digest": `sha256:${"0".repeat(64)}` } }));
  await assert.rejects(resolveReleaseDigest("v1.2.3"), /don't match its digest header/);

  stubFetch(() => json({}, 403));
  await assert.rejects(resolveReleaseDigest("v1.2.3"), /anonymous pull token/);
  await assert.rejects(resolveReleaseDigest("latest"), /Invalid release tag/);
});

test("fetchAttestationBundles prefers the inline bundle and falls back to the Snappy bundle_url", async () => {
  let fetchedBlob = false;
  stubFetch((url) => {
    if (url.startsWith("https://api.github.test/repos/x/y/attestations/sha256:")) {
      assert.match(url, /predicate_type=provenance/);
      return json({ attestations: [{ bundle: JSON.parse(BUNDLE_TEXT), bundle_url: "https://x.blob.core.windows.net/a.sn" }, { bundle: null, bundle_url: "https://x.blob.core.windows.net/b.sn" }] });
    }
    fetchedBlob = true;
    return new Response(BUNDLE_SN, { status: 200 });
  });
  const bundles = await fetchAttestationBundles(DIGEST);
  assert.equal(bundles.length, 2);
  assert.deepEqual(bundles[0], JSON.parse(BUNDLE_TEXT));
  assert.deepEqual(bundles[1], JSON.parse(BUNDLE_TEXT));
  assert.ok(fetchedBlob, "the second attestation came from bundle_url");

  stubFetch(() => json({ attestations: [{ bundle: null, bundle_url: "https://evil.example/b.sn" }] }));
  await assert.rejects(fetchAttestationBundles(DIGEST), /unexpected host/);
  stubFetch(() => json({ message: "Not Found" }, 404));
  assert.deepEqual(await fetchAttestationBundles(DIGEST), []);
  stubFetch(() => json({ message: "rate limited" }, 403));
  await assert.rejects(fetchAttestationBundles(DIGEST), /HTTP 403/);
});

test("verifyReleaseImage: real GHCR index + real attestation + pinned trust root, end to end", async () => {
  // The exact v0.1.25 index bytes GHCR served (sha256 = DIGEST) and the bundle GitHub
  // returned for it; the trust root comes from NGINUX_SIGSTORE_TRUSTED_ROOT, so no TUF.
  const index = readFileSync(fixture("ghcr-v0.1.25-index.json"));
  let manifest: Buffer = index;
  stubFetch((url) => {
    if (url.startsWith("https://ghcr.io/token?")) return json({ token: "anon" });
    if (url.startsWith("https://ghcr.io/v2/ubhits/nginux/manifests/v0.1.25")) return new Response(manifest, { status: 200 });
    if (url.startsWith(`https://api.github.test/repos/x/y/attestations/sha256:${createHash("sha256").update(manifest).digest("hex")}`)) {
      return json({ attestations: [{ bundle: JSON.parse(BUNDLE_TEXT) }] });
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  });
  process.env.NGINUX_SIGSTORE_TRUSTED_ROOT = fileURLToPath(fixture("sigstore-trusted-root.json"));
  try {
    assert.equal(createHash("sha256").update(index).digest("hex"), DIGEST, "fixture is byte-exact");
    assert.equal(await verifyReleaseImage("v0.1.25", SHA), `ghcr.io/ubhits/nginux@sha256:${DIGEST}`);
    await assert.rejects(verifyReleaseImage("v0.1.25", "0".repeat(40)), /not the release tag's commit/);
    // A different manifest behind the same tag gets a different digest, which GitHub's
    // genuine bundle does not name (here: the stub returns no attestation for it at all).
    manifest = Buffer.from(MANIFEST);
    await assert.rejects(verifyReleaseImage("v0.1.25", SHA), /unexpected fetch|no signed provenance|does not name/);
  } finally {
    delete process.env.NGINUX_SIGSTORE_TRUSTED_ROOT;
  }
});
