# NginUX v0.1.28

UI styling refinement for the Container Execution Posture card in Security Center.

## Fixes & UI Polish

- **Container Privilege Card Styling in Security Center**: Replaced the alarming yellow-soft `.nudge` background with a standard dark card (`card card-pad`) matching the rest of the Security Center dashboard. For isolated containers, the "standard isolation" badge now features a clean green outline and subtle green tint, removing the jarring alert appearance while keeping the posture clear.

# NginUX v0.1.27

Visual polish for the Passkeys & Security Keys card, plus Container Execution Posture visibility (Elevated vs Isolated mode) in Security Center and Settings.

## Fixes & UI Polish

- **Passkeys & Security Keys Card Icon Layout**: Fixed a layout bug on `#/useraccess` where an unconstrained `<Icon.key />` SVG in the card header expanded across the flex container. The icon is now properly scoped within `.ch-t` to match the standard 16px title icon size across all NginUX cards.
- **Defensive Icon Sizing**: Added explicit sizing attributes (`size?: number`) and CSS bounding guards to ensure stroke and brand SVGs never expand outside their intended layout boundaries even when rendered without a contextual sizing class.

## Security Posture & Visibility

- **Container Privilege & Elevated Mode Visibility**:
  - **Security Center (Overview)**: Surfaces a clear container execution posture indicator (`dockerSocket`) distinguishing **Elevated mode** (Docker socket mounted at `/var/run/docker.sock`, higher risk) from **Isolated mode** (no socket mounted, standard container boundary) and **Restricted mode** (socket mounted but inaccessible).
  - **Host Docker Daemon Trade-off**: Clarifies that while mounting `/var/run/docker.sock` enables 1-click in-app self-updates and container lifecycle management, it grants the container host-level Docker daemon access. Admins seeking maximum isolation can run in strict mode without the socket mount.
  - **Settings (About & Updates)**: Added a **Container privilege** status row in the About card and enhanced the Updates readiness checklist with host execution privilege context.

# NginUX v0.1.26

One-click updates that work out of the box: a prominent update badge, token-free release signature verification, automatic Docker socket access for the non-root user, and much faster release detection.

**Upgrading from v0.1.25 or older:** the previous updater needed a GitHub token to verify releases, so update once by hand with `docker compose pull && docker compose up -d`. Every update after v0.1.26 is one click.

## Updates

- **Update badge under the NginUX logo**: when a new release (or a rebuilt image) is out, admins see a pulsing **Update to vX.Y.Z** pill in the top-left header on every page, opening the update dialog with release notes and **Update now**. The version badge itself opens the dialog anytime (**You're up to date** + **Check now** when current), and on phones the menu button carries a dot.
- **Actionable notification**: the "NginUX vX.Y.Z is available" toast now has a **Review & update** button that opens the dialog directly.
- **Settings > Updates**: installed vs latest version, last check time, **Check now**, and a one-click readiness checklist (Docker socket connected / not mounted / mounted but not accessible, release signature verified / failed) so you know before clicking whether the update can run itself.
- **Faster release detection**: GitHub is checked every hour (was every 6 hours), and right away in the background whenever an admin opens the app and the last check is older than 15 minutes. **Check now** is rate-limited to protect GitHub's anonymous API quota.

## Security & Supply Chain

- **Token-free release verification** (`server/src/provenance.ts`): the self-updater no longer shells out to `gh attestation verify`, which refused to run without a GitHub token, so one-click updates failed on every install without `GH_TOKEN`. NginUX now resolves the release tag to its manifest digest on GHCR anonymously (hashing the manifest bytes itself), fetches the attestation from GitHub's public attestations API, and verifies it in-process with sigstore-js against the Sigstore public-good trust root (TUF): Fulcio certificate chain, embedded SCT, Rekor inclusion proof, and DSSE signature. It then pins the GitHub Actions identity in the signing certificate (`release.yml` on `refs/heads/main` of `UbhiTS/nginux`, built from the release tag's exact commit on a GitHub-hosted runner) and requires the signed SLSA provenance to name exactly that image digest. Only then is `ghcr.io/ubhits/nginux@sha256:<digest>` pulled. Pinned by tests against the real v0.1.25 attestation, GHCR index, and Snappy `bundle_url` download.
- **Removed `github-cli` from the runtime image** (smaller image, fewer CVEs). New dependencies are the Sigstore project's own `@sigstore/verify`, `@sigstore/bundle`, `@sigstore/core`, `@sigstore/tuf`, and `@sigstore/protobuf-specs`.
- Air-gapped installs can pin a Sigstore trust root with `NGINUX_SIGSTORE_TRUSTED_ROOT=/path/to/trusted_root.json`.

## Runtime

- **Docker socket access for the non-root runtime user** (`docker/entrypoint.sh`): when `/var/run/docker.sock` is mounted, the PUID user automatically joins the socket's group, so one-click updates work without `PUID=0`. Mounting the socket stays opt-in (it is root-equivalent on the host).
- Self-update errors now distinguish "socket not mounted", "mounted but not accessible", and "Docker didn't answer", each with the manual fallback command.

# NginUX v0.1.25

Zero-dependency Passkeys + FIDO2 hardware security keys (WebAuthn), configurable 30d/90d sliding sessions, and 15-minute step-up ("Sudo Mode") confirmation on crown-jewel admin actions.

## Authentication, Passkeys & Sessions

- **Passkeys & FIDO2 hardware security keys (zero-dependency WebAuthn)**: implemented full W3C WebAuthn Level 2/3 registration and assertion verification purely on `node:crypto` (`ES256`, `EdDSA`, and `RS256` >= 2048-bit, up to 20 named keys per user in `webauthn_credentials`):
  - **1-tap passwordless sign-in** (`/api/auth/webauthn/login/options`, `/api/auth/webauthn/login/verify`): discoverable passkey login requiring `UV=1` + `UP=1`, satisfying primary auth, `mustEnroll2fa`, and per-host `require2fa` in one biometric/PIN tap without username enumeration.
  - **Hardware security keys as 2FA**: post-password `/api/auth/login` supports FIDO2 assertions (`UV=0, UP=1` allowed for PIN-less YubiKey/Titan keys) alongside TOTP and 80-bit one-time backup codes, keeping plain-HTTP LAN recovery on `:6767` intact via password + TOTP/backup code.
  - **RP binding, clone detection & onboarding safety**: `deriveRpContext` binds `rpId` to the exact portal hostname (PSL-safe across custom domains, Tailscale `*.ts.net`, DuckDNS, QNAP cloud, multi-realm SSO portals, and `localhost`; bare IP literals and plain non-localhost HTTP rejected), enforces hardware `signCount` clone detection (`security.webauthn_clone_suspected`), mints 8 backup codes on first 2FA enrollment (including forced `Enable2fa` onboarding), and blocks managers (`409`) from removing their last 2FA factor when `require2faForManagers` is active.
- **Long sliding sessions + Nginx `auth_request` read-path throttling**: **Keep me signed in on this device** defaults ON with a configurable **30-day sliding idle timeout** (`sessionIdleDays`, `1..365`) and **90-day hard cap** (`sessionMaxDays`, `1..365`) under **Settings -> Login gate** (tightening either value enforces the stricter cap immediately on existing sessions). Sliding `lastActiveAt`/`expiresAt` SQLite writes in `userForSession()` are throttled to once per hour so hot `/api/auth/forward` subrequests stay pure reads; unchecking issues a non-sliding **24-hour** session preserved across password/2FA rotations.
- **15-minute step-up ("Sudo Mode")**: sessions start elevated for 15 minutes (`elevatedUntil`). Once expired, crown-jewel mutations (users/roles/2FA resets, API token mint/revoke, agent approval decisions, sensitive settings in `isSensitiveSettingsPatch`, existing-2FA factor changes, `customNginx` edits, encrypted backup/restore/import, GitOps push, and container self-update) return `403 { sudoRequired: true }`, prompt `SudoModal` (1-tap WebAuthn or password + 2FA/backup code), and transparently replay the original request once.

## Supply Chain & Runtime

- Upgraded the multi-arch container base image to `node:24.22.2-alpine3.24` (`Dockerfile`) and updated `fastify` (`^5.12.8`), `node-forge` (`^1.4.2`, retiring the `GHSA-86w9-cpqp-85rv` exception from `audit-allowlist.json`), `nodemailer` (`^10.3.1`), `zod` (`^4.6.7`), `vite` (`^6.4.5`), `puppeteer-core` (`^25.16.0`), `follow-redirects` (`>=1.16.2`), and `undici` (`>=7.30.1`) (`0` high/critical advisories, `0` allowlist exceptions).

# NginUX v0.1.24

Top-left sidebar header version badge (`v0.1.24`).

## UI

- **Sidebar brand version badge**: added a compact monospace version pill (`v0.1.24`) next to `NginUX` in the top-left sidebar header so operators can confirm the running container version at a glance from any screen.

# NginUX v0.1.23

30-day access-log retention and full rotated-chain log search across the Traffic Map, Live Access Log, and per-service analytics.

## Observability & Log Retention

- **30-day access-log retention (`logKeepFiles = 6` + age pruning)**: raised default `logKeepFiles` from `2` to `6` (`50 MB` x 7 files = up to `350 MB` on disk) and added `pruneOldRotatedLogs()` inside `rotateLogsNow()` to automatically remove rotated `.N` archives older than 30 days (`LOG_RETENTION_DAYS = 30`).
- **Full rotated-chain reverse search (`readLogChainReverse`)**: `searchLog()` (`/api/logs/recent?q=...`) and `hostSummary()` now stream newest-first across `access.log` and all rotated `.1 .. .N` files (up to `256 MB`) instead of stopping at the last `4 MB` of `access.log`. Queries also support multi-token whitespace-separated matching (`host`, `path`, `ip`, `status`, `method`, `country`).
- **Rotated-chain startup replay**: `replayAccessLog()` now replays across rotated `.N` files oldest-to-newest up to `maxBytes`, preserving the `7d` and `30d` Traffic Map and timeseries across container restarts even immediately after a log rotation.
- **Live Access Log server-backed filter**: clicking any source IP on the `7d` or `30d` Traffic Map (or typing in the filter / opening `#/logs/range=30d&filter=...`) now queries `/api/logs/recent?q=<filter>&limit=200` across the 30-day rotated log chain and merges matches into the Live Access Log view. While a filter is active, incoming SSE `"log"` events from non-matching IPs are ignored so live traffic never evicts filtered historical hits.

## Supply Chain

- Upgraded transitive dev dependencies `shell-quote` (`>=1.11.0`, GHSA-pqg4-j6r4-53mv) and `source-map-js` (`>=1.2.2`, GHSA-68fv-2mgg-jv7q).

# NginUX v0.1.22

Full adversarial security review (eleven independent audit passes across auth/sessions, nginx generation, the agent gateway, certs/crypto/supply chain, observability, REST routes, the web SPA and the container/CI pipeline). Every confirmed finding is fixed here and pinned by a regression test in `server/test/sec-audit-v0122.test.ts` (33 new cases; 353 server + 337 web tests green).

## Security Hardening

### Critical
- **Percent-encoded API prefix bypassed the auth guard**: the `preHandler` guard and the `Cache-Control: no-store` hook keyed on the raw URL prefix `/api`, while the router dispatched on the decoded path. `GET /%61pi/hosts` therefore reached handlers unauthenticated. Both hooks now key on the decoded path (`guardPath`/`isApiRequest`), and `userRoleAtLeast` fails closed on an unknown role.

### High
- **Control-plane self-exposure through managed services**: an editor could publish the LAN-only UI/API to the internet (and receive admins' session cookies on an attacker-named host) by pointing a service at `127.0.0.1:6767`, at `NGINUX_CONTROL_URL`, at this instance behind a LAN IP, or via a TCP/SNI stream, an upstream pool entry or a path rule. A shared `controlPlaneTargetError` (in `hostschema.ts`) now refuses stream, pool and path-rule targets for everyone and HTTP/gRPC primaries for non-admins; it is enforced identically by REST create/update/batch/preview, MCP tools (`create_service`/`update_service`/`set_service_enabled`/`delete_service` and queued approvals, which execute as a non-admin), backup restore and `nginx.conf` import. Non-admins can no longer edit, pause or delete the host that fronts the control plane. Detection of "this instance behind another address" uses a per-boot `instance` id that `/api/health` now returns (`NGINUX_SELF_PROBE=0` disables only that live probe).
- **Stream listeners could shadow nginx or the control plane**: TCP/SNI streams may no longer `listen` on `80`, `443`, `PORT` or the `NGINUX_CONTROL_URL` port (UDP is exempt). Previously a `listen 443` stream passed validation and broke the HTTP data plane at reload.
- **Forward-auth resolved a row nginx was not serving**: a disabled exact-domain row (or a stream row with the same name) could shadow the enabled wildcard host that actually serves the request, skipping its `require2fa`/scope policy; a `requireLogin=false` row also admitted callers. The gate now uses `getServingHttpHostByDomainCached` (enabled http/grpc rows only, then the serving `*.parent`) and returns 401 for ungated rows.

### Medium
- **mTLS without a client CA failed open**: a host with `mtls=true` whose `client-ca.crt` was missing (for example after `DELETE /api/certificates/:domain`, which also removed the per-host CA) was generated without `ssl_verify_client`. The generator now emits `location / { return 403; }` instead, `deleteCert` keeps `client-ca.*`, the CA is provisioned on create when `mtls` is set, and a certificate still referenced by a host cannot be deleted.
- **Non-admin `GET /api/settings` was a denylist**: every new setting key leaked to editors/readonly/scoped users unless someone remembered to redact it. `redactSettings` is now an allowlist of operational keys (`instanceName`, `baseDomain`, `theme`, `homeCountry`, `dnsProvider`, `ssoLoginUrl`, `agentAutoApprove`, `require2faForManagers`, `updateCheckEnabled`, `acmeStaging`, `publicIp`, `gatewayIp`); everything else is returned at its default. Backup export and the `update_settings` tool use the new `maskSecretSettings` (old behaviour) so restores still round-trip.
- **Cookie `Domain` emitted for look-alike / unrelated hosts**: signing in via a LAN IP or a host that merely ended in the base-domain string (`evil-example.com` vs `.example.com`) set `Domain=.example.com`. `authCookieDomain` now emits `Domain=` only when the request host equals or is a subdomain of the base; this also fixes LAN-IP sign-in when an SSO login URL is configured. SSO realms match by DNS-label suffix (most specific first) and only fall back to the registrable domain when exactly one realm matches, so sibling realms stay independent.
- **2FA enrolment code replay**: the TOTP step used to finish `/api/auth/2fa/verify` could be replayed at sign-in inside the same window. Enrolment now burns its counter.
- **Duplicate `nginux_session` cookies**: a sibling app setting a stale `nginux_session` for the parent domain could hide the live one. `parseCookieAll` (max 8) returns every value and the first LIVE session wins.
- **Login limiter order**: a throttled IP consumed the shared global budget, letting one source lock out every other operator; order is now per-IP → per-IP+user → global.
- **Login redirect** (`safeLoginRedirect`) only targets enabled, `requireLogin` http/grpc hosts; `/api/notifications` only names hosts a scoped user may see; `clientIp` ignores a non-IP `req.ip`.
- **Agent gateway**: agents can no longer set `certDomain` (`FORBIDDEN_TOOL_FIELDS`); `sanitizeHostPatch` builds a null-prototype object and skips `__proto__`/`constructor`/`prototype`; tool lookup uses `Object.hasOwn`; read-tier tool calls no longer write `agent.tool_called` audit rows (an unbounded-audit-growth / log-flood primitive for any `read` token); approval summaries describe the change; Fastify runs with `onProtoPoisoning`/`onConstructorPoisoning` set to `error`.
- **Validators & generator**: `isIpOrCidr` rejects `%zone` ids and non-numeric masks; `isLocationPath` rejects `..` and malformed `%` escapes; `hasNginxMetachars` adds `$` and `\`; `htmlEscape` encodes `$`/`\` (maintenance page); `validCertDomain` accepts hostnames only; `isCustomHeaderLine` rejects control characters; presets are looked up with `Object.hasOwn`; IPv6 upstreams are bracketed everywhere; `X-Forwarded-Host` is pinned to `$host` in `location /` and in every path-rule block; a host fronting the control plane never emits custom response headers.
- **Bans**: IP/CIDR validated at the sink (`addBan`, `replaceAllBans`, `writeBannedConf`), the auto-ban subscriber ignores `login.failed` events whose source is not an IP, and reasons are capped at 200 chars.
- **Notifications**: Discord payloads send `allowed_mentions: { parse: [] }`, Slack text escapes `&<>`, Telegram/Slack `topic`/`chat` ids are masked like other credentials, and delivery failures are reported as a category (`timeout`, `unreachable`, `tls error`, `rejected (authentication)`, `rejected`) instead of echoing the remote error body.
- **Misc**: `releaseUrl` from GitHub metadata must match `https://github.com/<owner>/<repo>/releases/tag/<tag>`; `isDangerousHost` also blocks the RFC 8215 local NAT64 prefix `64:ff9b:1::/48`; syslog URLs require port 1–65535; the CLI's command table is looked up with `Object.hasOwn`.

### Supply chain
- **Dependency audit gate with an explicit, expiring allowlist**: CI and the release pipeline now run `scripts/audit-gate.mjs` (also `npm run audit`) instead of a bare `npm audit --audit-level=high`. It still fails on any high/critical advisory, but exceptions live in `audit-allowlist.json` with the package, a written justification and an expiry date; expired entries fail the build so each exception is re-evaluated against new upstream releases. The first entry is GHSA-86w9-cpqp-85rv (`node-forge` RSA PKCS#1 v1.5 *verification*, no fixed release, pulled in transitively by `acme-client`): NginUX only uses node-forge to generate keys and create/sign its own certificates and CRLs and never verifies a signature with it, so the vulnerable path is unreachable.
- `server/src/version.ts` now documents that the release workflow creates the `v<VERSION>` tag itself; pushing the tag by hand makes the release job refuse to run.

## Performance & Robustness

- **Metrics pipeline bounds**: request-derived keys are clipped before they become map keys (host 253 / path 256 / user-agent 256 / ip 64 / country 8 / method 16) and per-host buckets are capped at 200 hosts, so an internet client spraying unique values can no longer grow the control plane's memory without limit.
- **SSE policy** shared by `/api/logs/stream` and `/api/events/sse`: global cap (`NGINUX_SSE_MAX`), per-principal cap (`NGINUX_SSE_PER_PRINCIPAL`, default 5), 1 MiB backpressure cut-off and heartbeat re-validation of the session/token so revoked principals are disconnected.
- **Importer**: `nginx.conf` input is capped at 1 MiB and the `listen … ssl` detection is linear (the previous regex went super-linear on long whitespace runs).
- **Config apply** wraps `writeAllConfigs` so a write failure rolls back instead of leaving a half-written `conf.d`.

## Behaviour changes

- TCP/SNI streams cannot use ports `80`, `443` or the control-plane port (UDP unaffected). The SNI form now suggests `8443`.
- Only admins may point an HTTP/gRPC service's primary upstream at the control plane; streams, pools and path rules never can. Set `NGINUX_SELF_PROBE=0` to disable the live self-detection probe (static loopback checks remain).
- Non-admins receive only the allowlisted operational settings from `GET /api/settings`.
- The session cookie carries `Domain=` only on hosts under the configured base domain.
- Agents (MCP tools) can no longer set `certDomain`.
- New env knobs: `NGINUX_SSE_PER_PRINCIPAL`, `NGINUX_SELF_PROBE` (see README).

# NginUX v0.1.21

Adversarial security, performance, and state-consistency hardening release.

## Security Hardening

### Outbound SSRF & Notification Channel Protections
- **NAT64 (`64:ff9b::/96`) & SIIT (`::ffff:0:0/96`) IPv6 Unwrapping**: `isDangerousHost` now unwraps RFC 6052 NAT64 (including RFC 5952 zero-coalesced `64:ff9b::`) and RFC 6145 SIIT IPv4-embedded IPv6 addresses before checking cloud metadata (`169.254.169.254`), link-local (`169.254.0.0/16`), and unspecified (`0.0.0.0/8`) ranges.
- **Notification Channel Path & Header Sanitization**: Added `validateChannelConfig` and URL-encoding for `ntfy` topics and `telegram` bot tokens (blocking `/`, `..`, `?`, `#`, `@`, and control characters), and stripped CR/LF (`\r`, `\n`) from all outbound HTTP headers in `safeOutboundRequest`.
- **mTLS Client Certificate CN Sanitization**: `POST /api/hosts/:id/client-certs` now rejects ASCII control characters (`\x00`–`\x1f`, `\x7f`) in client certificate display names.

### Backup Restore & `nginx.conf` Import Security Parity
- **Control-Plane Portal Hijack Defense**: `restoreBundle`, `importNginxConf`, and `previewNginxConf` now enforce `isControlPlaneDomain` (evaluated against the incoming bundle's `ssoLoginUrl`) so a restored bundle or imported `nginx.conf` cannot hijack the SSO login portal domain.
- **L4 Stream Port Validation & Uniqueness**: Shared `streamPortConflictError` enforces valid unprivileged stream ports (`1024`–`65535`, excluding `:6767`) and prevents duplicate TCP/UDP port bindings across backup restore, `nginx.conf` import, and config diff preview.
- **Capability Gate Parity**: `restoreBundle` evaluates `protocolCapabilityError` against the incoming bundle's `allowCustomNginx` setting.

### Cryptographic & Authentication Hardening
- **AES-256-GCM Tag Truncation Defense**: `decryptJson` and `decryptJsonAsync` now enforce exact 16-byte `salt`, 12-byte `iv`, and 16-byte authentication tag lengths (`authTagLength: 16`) on encrypted backup envelopes.
- **Bearer Token Brute-Force Rate Limiting**: Added per-IP failed Bearer token rate limiting (`30` failed attempts per minute $\rightarrow$ `429 Too Many Requests`).
- **Supply-Chain Updates**: Upgraded `nodemailer`, `fastify`, `axios`, `fast-uri`, and `brace-expansion` (`0` vulnerabilities in `npm audit`).

## Performance & Robustness

- **Non-Blocking Encrypted Backup Export/Restore**: Added async threadpool `scrypt` (`encryptJsonAsync` / `decryptJsonAsync`) so `/api/config/export-encrypted` and `/api/config/restore` never block the Node.js event loop or data-plane forward-auth subrequests.
- **Token `last_used_at` Write Throttling**: `resolveToken` throttles SQLite `last_used_at` updates to at most once every 60 seconds per token, eliminating write amplification under high-frequency MCP agent polling.
- **Transactional SQLite Rollback on `nginx -t` Failure**: `PUT /api/settings`, `update_settings` (MCP), `POST /api/hosts/batch`, `POST /api/security-profiles/:id/apply`, `POST /api/config/versions/:id/restore`, `POST /api/config/restore`, and `POST /api/config/import` now revert SQLite state when `applyConfig()` fails validation.
- **Session & Approval Table Hygiene**: Filtered expired sessions out of `listSessions()` and `securityOverview().activeSessions`, and reaped expired `sessions` and old decided `approvals` during daily maintenance.
