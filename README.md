# NginUX

**A powerful - and genuinely friendly - control plane for your reverse proxy. TLS termination, access control, and live traffic insight for every self-hosted service, from one clean UI or API. No nginx config. No certbot cron. No YAML.**

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
&nbsp;![Image](https://img.shields.io/badge/ghcr.io-ubhits%2Fnginux-2496ED?logo=docker&logoColor=white)
&nbsp;![Node](https://img.shields.io/badge/node-%E2%89%A522.5-339933?logo=node.js&logoColor=white)
&nbsp;![Single image](https://img.shields.io/badge/deploy-one%20container-success)

NginUX is a container-native control plane that drives a *real* Nginx data plane.
Point it at a service - Plex, Immich, Nextcloud, Home Assistant, Vaultwarden,
Grafana, anything - and it handles the rest: generating and hot-reloading the
nginx config, issuing and auto-renewing TLS certificates, enforcing login + 2FA
at the edge, tracking every request on a live world map, and opening the whole
system up to agents over an MCP/REST API. All from a single Docker image that
runs anywhere Docker runs - Windows, macOS, Linux, and NAS, on both **amd64 and
arm64** (Apple Silicon, Raspberry Pi, ARM NAS).

Nginx Proxy Manager and SWAG get you routing. NginUX gives you the whole edge -
security, certificates, observability, and automation - and makes it genuinely
pleasant to run: security-first by default, fully scriptable over MCP/REST, and
careful enough that a generated config which fails validation never reaches
production. One `docker compose up`, zero nginx config to write or maintain.

[![NginUX feature tour - dashboard topology, per-service analytics, traffic world map, live access log, certificates, Security Center, and all five themes](docs/img/nginux-demo.gif)](docs/img/nginux-demo.mp4)

<sub>The tour: live network topology → per-service analytics → traffic world map → live access log → certificates → Security Center → all five themes. **▶ [Click for the HD video](docs/img/nginux-demo.mp4)** · stills below.</sub>

> ⚠️ **Keep the control plane (`:6767`) on your LAN - never port-forward it.**
> Only the data plane (`:80`/`:443`) should face the internet, and set a strong
> admin password before exposing anything. See [Deploying securely](SECURITY.md#deploying-securely).

---

## Highlights

- **Zero-edit reverse proxy** - describe a service in the UI; NginUX writes the
  Nginx `server` / `stream` blocks and test-and-reloads safely.
- **Network topology dashboard** - Internet → gateway (public/LAN IP) → servers →
  services tree, plus a multi-range traffic graph (live / 1h / 4h / 1d / 7d / 30d).
- **TLS done for you** - self-signed / internal CA out of the box, or Let's
  Encrypt via HTTP-01 / DNS-01 with auto-renewal.
- **Security-first** - Passkeys + FIDO2 hardware security keys (WebAuthn), RFC-6238
  TOTP 2FA + backup codes, 30d/90d sliding sessions with 15-min step-up ("Sudo Mode")
  on crown-jewel admin actions, forward-auth gate, per-host protections, GeoIP country
  lock, fail2ban-style auto-banning, audit log, and a Security Center that scores your exposure.
- **First-party agent integration** - MCP server (JSON-RPC over HTTP), SSE event
  stream, signed webhooks, and scoped API tokens with risk-tiered approvals.
- **Observability** - JSON access-log pipeline → live tail, status/latency
  aggregates, top IPs/paths/countries, a traffic world map, and a Prometheus
  exporter for Grafana.
- **Runs anywhere** - one multi-arch image (amd64 + arm64; Nginx data plane + Node control plane), state on
  a single mounted volume.

---

## Screenshots

**Logs** - live tail, a range-scoped traffic graph, and an interactive world map
where arcs trace traffic to your home country. Hover a country for its top source
IPs; click one to filter the log to it or block it across every service.

[![Logs - live traffic and a world map with per-country drill-down](docs/img/logs.png)](docs/img/logs.png)

| Security Center | Certificates |
| --- | --- |
| [![Security Center](docs/img/security.png)](docs/img/security.png) | [![Certificates](docs/img/certificates.png)](docs/img/certificates.png) |
| **Services** | **Agents & API** |
| [![Services](docs/img/services.png)](docs/img/services.png) | [![Agents & API](docs/img/agents.png)](docs/img/agents.png) |

<sub>Regenerate these from a running instance with `node scripts/screenshots.mjs`, and the demo GIF up top with `node scripts/demo-gif.mjs` (both drive your installed Chrome/Edge; see each script's header for env options).</sub>

---

## Quick start

### Docker (recommended)

```bash
docker compose up -d          # pulls ghcr.io/ubhits/nginux:latest
# UI: http://localhost:6767
docker compose logs nginux    # first run: copy the generated admin password
```

The image is published publicly to GitHub Container Registry, so no login is
needed. To pull it directly (e.g. to add NginUX as a service in an existing
compose stack), reference the **fully-qualified** name - a bare `nginux` resolves
to Docker Hub and will fail with "pull access denied":

```bash
docker pull ghcr.io/ubhits/nginux:latest
# in compose:   image: ghcr.io/ubhits/nginux:latest
```

Ports: `6767` = control-plane UI/API · `80`/`443` = proxied traffic (data plane).
State (SQLite DB, generated Nginx config, certs, logs) lives on the `nginux-data`
volume mounted at `/data`.

The supplied Compose file binds the control plane to `127.0.0.1` by default.
For access from another trusted LAN/VPN machine, set `NGINUX_CONTROL_BIND` to a
specific interface address. Avoid binding it to every interface on a public host.
On a production first run, NginUX generates a random bootstrap password unless
`NGINUX_ADMIN_PASSWORD` is set; retrieve it from the container log and replace it
after signing in.

### Local development

Requires **Node ≥ 22.5** (the server runs `.ts` directly via Node's type
stripping + built-in `node:sqlite`; no build step for the backend).

```bash
npm install
npm run dev          # api + web with hot reload (concurrently)
# or run the production build locally:
npm run build        # builds the web bundle (+ server check)
npm start            # serves API + built UI on http://localhost:6767
```

On first start, NginUX prints a random one-time admin password to the terminal;
you'll be required to replace it after signing in. Set `NGINUX_ADMIN_PASSWORD` to
supply it through your secrets system. Source starts bind to `127.0.0.1` unless
`HOST` is explicitly set.

The CLI talks to the control plane over MCP/REST:

```bash
npm run cli -- <command>
```

---

## Features

### Proxy & routing
- HTTP/HTTPS (L7) reverse proxy with WebSockets, HTTP/2, and HTTP→HTTPS redirect.
- **Multi-protocol:** TCP & UDP streams (L4), gRPC (`grpc_pass`), and
  **SNI / TLS passthrough** (`ssl_preread`, no termination).
- **Load balancing** across multiple upstreams (round-robin / least-conn / ip-hash).
- **Per-path routing** - send specific paths to different backends.
- **Per-host limits & quotas** - request rate limiting (`limit_req`, req/s + burst),
  download speed cap (`limit_rate`), and max concurrent connections per IP (`limit_conn`).
- Service presets (Plex, Immich, Nextcloud, Home Assistant, Vaultwarden, Grafana…),
  maintenance mode, custom headers, and raw custom-Nginx escape hatch.
- Generated config is human-readable; failed validations are translated into
  plain-language guidance and never applied (nothing goes down).

### TLS / certificates
- Self-signed / internal CA via `node-forge` so Nginx always boots.
- Let's Encrypt issuance over **HTTP-01** and **DNS-01** (`acme-client`).
- Auto-renewal scheduler with expiry tracking and a Certificates dashboard.
- **mTLS** - per-host managed client CA; issue/revoke client certs and require
  them with `ssl_verify_client`.

### DNS automation
- Pluggable provider interface with **GoDaddy** and **Cloudflare** adapters
  (used for record management and DNS-01 challenges). Credentials are entered in
  Settings at runtime.

### Auth & security
- Password auth (scrypt) with DB-backed sessions + httpOnly cookies.
- **2FA (TOTP)** with backup codes (dependency-free implementation).
- **Forward-auth SSO** - put any service behind a NginUX sign-in (see below).
- Per-host **require login / require 2FA / GeoIP country lock**.
- Per-host protections: security headers, HSTS, IP allow/deny, exploit & bad-bot
  blocking, request rate limiting.
- **Global deny list** - one shared `banned.conf` enforced on every service. The
  Security Center's **Deny list** tab shows every blocked IP (manual, blocked from
  the traffic map, or fail2ban-style auto-bans after repeated auth failures), each
  one click to unblock.
- **Security Center** - exposure map, posture score, login/failure audits.
- Full **audit log** of every change.

#### Protect a service with login (SSO)

Turning on **Require login** for a service puts an Nginx `auth_request` in front of
it that checks for a valid NginUX session. For an unauthenticated visitor to be
able to *sign in*, do a one-time setup so the session is shared across your
domains:

1. **Expose NginUX itself** as a service on a subdomain of your domain - e.g.
   `nginux.yourdomain.com → 127.0.0.1:6767` - with HTTPS, and **leave that one
   un-gated** (don't tick Require login on it, or you'll lock yourself out of the
   login page).
2. In **Settings → Login gate**, set **NginUX sign-in URL** to that address
   (`https://nginux.yourdomain.com`). Leave **Shared cookie domain** blank to
   derive it (`.yourdomain.com`), or set it explicitly.
3. Tick **Require login** (and optionally **Require 2FA**) on any service.

Now an unauthenticated visitor to a protected service is redirected to the NginUX
sign-in, and after logging in once is sent back - and stays signed in across every
`*.yourdomain.com` service. NginUX auto-generates a forward-auth secret so the auth
endpoint can't be called directly; you can rotate it under **Settings → Login gate**.

### Agents & automation (first-class)
- **MCP server** over HTTP JSON-RPC (`/api/mcp`): initialize, tools list/call,
  resources, prompts.
- **Scoped, hashed API tokens** (Bearer) with trusted/untrusted trust levels -
  no 2FA required for agents.
- **Risk-tiered tools** (read / low / medium / high) with optional auto-approval
  for trusted agents and a human **approval queue** for the rest.
- **SSE event stream** (`/api/events/sse`) and **HMAC-signed outbound webhooks**.
- **30+ built-in tools** spanning services (list/create/update/enable/delete),
  certificates (issue/renew/autorenew/client-certs), GeoIP, bans, metrics, logs,
  topology, presets, users, and settings - each scope- and risk-tiered, and only
  ever exposed to a caller that holds the matching scope.

### Observability
- Nginx **JSON access log** → tailer → in-memory ring buffer + rolling aggregates
  (status classes, p50/p95, top hosts/IPs/paths/countries).
- Every panel is **range-scoped** (live / 1h / 4h / 1d / 7d / 30d) over per-minute
  buckets, so status mix, latency percentiles, and top-lists all reflect the window.
- **Live log tail** over SSE, plus an **interactive traffic world map** with
  source→home arcs: hover a country for its top source IPs, click one to filter the
  log to it or **block it across every service**; per-country breakdown with flags.
- **History survives restarts** - on boot the access log is replayed back into the
  metrics, so a redeploy doesn't wipe your traffic graphs.
- **Prometheus exporter** at `/api/metrics/prometheus` for Grafana.
- **Uptime monitoring** with history bars and incident tracking.

### Notifications
- Channels for **ntfy, Gotify, Pushover, Discord, Slack, Telegram, generic
  webhook, and SMTP email** (`nodemailer`), with per-event routing and test-send.

### Config management
- **Snapshot-before-change** config versioning with diff and restore.
- **Import** an existing `nginx.conf` into managed hosts.
- **Export** the full config, and optional **GitOps** sync (commit config + state
  to a local git repo on every apply).

### UI
- React SPA with a left-hand **services tree**, **3-way theme** (dark / medium /
  light), and screens for Dashboard, Services, Expose-a-Service wizard, Host
  detail, Certificates, Logs, Agents & API, Security Center, Users & Access, and
  Settings.

---

## Architecture

```
                         ┌─────────────────────────── Docker image ───────────────────────────┐
 Browser / Agents  ──▶   │  Node control plane (Fastify, :6767)  ──writes/reloads──▶  Nginx    │
                         │   • REST + MCP + SSE + webhooks                          (data plane)│
                         │   • SQLite (node:sqlite)                                  :80 / :443 │
                         │   • cert manager, DNS, metrics, auth, bans                           │
                         │  State volume: /data (db, conf.d, stream.d, certs, logs)             │
                         └──────────────────────────────────────────────────────────────────────┘
```

- **Backend** (`server/`): TypeScript on Fastify 5, `node:sqlite`, zod validation,
  `node-forge` (certs/mTLS), `acme-client` (Let's Encrypt), `nodemailer` (email).
  Runs `.ts` directly via Node 24 type-stripping.
- **Frontend** (`web/`): Vite 6 + React 18 + TypeScript; state-based routing,
  design system ported from the original `mockup.html`.
- **CLI** (`cli/`): an MCP/REST client (`nginux.mjs`).
- **Docker** (`docker/`, `Dockerfile`, `docker-compose.yml`): multi-stage build,
  Nginx + Node in one image, single `/data` volume.

### Project layout

```
nginux/
├─ server/src/        # control plane
│  ├─ index.ts        # Fastify app + all routes + auth guard
│  ├─ db.ts repo.ts   # SQLite schema, migrations, host repository
│  ├─ nginx.ts        # config generation + test-and-reload
│  ├─ auth.ts totp.ts # sessions, password, 2FA, audit, security posture
│  ├─ certs.ts dns.ts clientcerts.ts   # TLS, ACME, DNS providers, mTLS
│  ├─ tools.ts mcp.ts events.ts tokens.ts  # agent gateway
│  ├─ metrics.ts uptime.ts bans.ts     # observability + protections
│  ├─ notify.ts versioning.ts gitops.ts importer.ts
│  └─ presets.ts types.ts
├─ web/src/pages/     # React screens
├─ cli/               # nginux CLI
├─ docker/            # nginx.conf + entrypoint.sh
└─ Dockerfile  docker-compose.yml
```

---

## API surface (selected)

| Area | Endpoints |
|------|-----------|
| Hosts | `GET/POST /api/hosts`, `GET/PUT/DELETE /api/hosts/:id`, `GET /api/hosts/:id/config`, `/api/hosts/:id/uptime` |
| mTLS | `GET/POST /api/hosts/:id/client-certs`, `DELETE …/:certId` |
| Certificates | `GET /api/certificates`, `POST /api/certificates/:domain/issue|renew`, `PUT …/autorenew` |
| Auth | `POST /api/auth/login|logout`, `GET /api/auth/me|forward`, `POST /api/auth/2fa/setup|verify` |
| Users & security | `/api/users`, `/api/sessions`, `/api/audit`, `/api/security/overview|exposure`, `/api/bans` |
| Config | `/api/config/versions`, `…/:id/diff|restore`, `/api/config/export|import`, `/api/gitops/log` |
| Observability | `/api/metrics/summary`, `/api/metrics/prometheus`, `/api/logs/recent`, `/api/logs/stream` (SSE), `/api/topology`, `/api/traffic` |
| Agents | `POST /api/mcp`, `GET /api/events/sse`, `/api/agents/tools|approvals|overview`, `/api/tokens`, `/api/webhooks` |
| Notifications | `/api/channels`, `…/:id/enabled|test` |

Bearer tokens are accepted on the agent/observability endpoints (`/api/mcp`,
`/api/events`, `/api/logs`, `/api/metrics/prometheus`); everything else uses the
session cookie.

---

## Configuration

Set via environment variables (the Docker image ships sensible defaults):

| Variable | Purpose | Docker default |
|----------|---------|----------------|
| `PUID` / `PGID` | User/group NginUX runs as, so data on the volume is owned by *your* host user (manageable over SMB / a NAS file browser, like other self-hosted containers). **Defaults to the owner of the mounted data directory** - so with a bind-mounted folder NginUX simply runs as whoever owns it, no config needed. nginx still binds `:80`/`:443` via the `NET_BIND_SERVICE` ambient capability. Set both to `0` to run as root. | owner of `/data` |
| `PORT` / `HOST` | Control-plane bind | `6767` / `0.0.0.0` |
| `NGINUX_DATA_DIR` | SQLite + state root | `/data` |
| `NGINX_CONF_DIR` | Generated HTTP server blocks | `/data/nginx/conf.d` |
| `NGINX_STREAM_DIR` | Generated TCP/UDP/SNI stream blocks | `/data/nginx/stream.d` |
| `NGINX_BANNED_FILE` | Auto/manual ban deny-list | `/data/nginx/banned.conf` |
| `NGINX_ACCESS_LOG` | JSON access log consumed by metrics | `/data/logs/access.log` |
| `NGINX_DEFAULT_CERT` / `NGINX_DEFAULT_KEY` | Bootstrap self-signed cert | `/data/nginx/selfsigned.*` |
| `CERT_DIR` | Per-host certs & client CAs | `/data/certs` |
| `NGINX_BIN` | Nginx binary for test/reload | `nginx` |
| `NGINUX_ADMIN_PASSWORD` | First-run admin password. If unset, a random one-time password is printed at startup and must be changed on first login. | - |
| `NGINUX_INSECURE_DEV_DEFAULTS` | Explicit local-only escape hatch: set `1` to use `admin`/`admin`. Never use on a shared machine or network. | - |
| `NGINUX_TRUST_PROXY` | Trust `X-Forwarded-For` from the proxy in front (set `true` in the container). Off by default to prevent IP spoofing. | `true` (compose) |
| `NGINUX_SECURE_COOKIES` | Force the `Secure` cookie flag. Defaults on in production. | (prod on) |
| `NGINUX_CONTROL_URL` | Where nginx reaches the control plane for forward-auth. | `http://127.0.0.1:6767` |
| `NGINUX_AUDIT_RETAIN_DAYS` | Audit-log retention before pruning. | `90` |
| `NGINUX_SSE_MAX` | Max concurrent SSE connections. | `200` |
| `NGINUX_SSE_PER_PRINCIPAL` | Max concurrent SSE streams per user session / API token, so one client cannot hoard every slot. | `5` |
| `NGINUX_SELF_PROBE` | Set `0` to skip the live probe that detects a service whose upstream is *this* NginUX instance behind a LAN IP or remapped port. The static loopback / `NGINUX_CONTROL_URL` checks always apply. | (on) |
| `NGINUX_DEMO_TRAFFIC` | Set `1` to feed synthetic traffic (never auto-on in prod). | - |

Credentials (GoDaddy, Cloudflare, Let's Encrypt email, notification tokens) are
entered in **Settings** at runtime - never baked into the image.

---

## Security model

NginUX is built defense-in-depth. The control plane is meant to live on your LAN
(see the warning at the top) - these are the protections it ships with:

- **Authentication:** scrypt password hashing with per-user salt and constant-time
  comparison; CSPRNG session tokens (256-bit) in `HttpOnly`/`SameSite=Lax`/`Secure`
  cookies; RFC-6238 TOTP 2FA with single-use, hashed-at-rest backup codes.
- **Authorization (RBAC):** every mutating route is role-gated server-side -
  `admin` (full), `editor` (host + cert management), `scoped` (only hosts in its
  scope), `readonly` (GET only). Agent tokens are scope-checked per tool.
- **Brute-force defense:** per-IP+username login rate limiting on the control
  plane itself, plus the nginx-level fail2ban deny-list; constant-time path for
  unknown usernames (no enumeration oracle).
- **Injection-safe config generation:** domains, IPs/CIDRs, header names, path
  rules, and upstream targets are strictly validated before they reach generated
  nginx config; raw `customNginx` directives are admin-only and brace-free; cert
  paths are path-traversal-contained. All SQL is parameterized.
- **CSRF:** cookie-authenticated mutations require a same-origin `Origin`/`Referer`.
- **SSRF:** outbound webhooks / notification targets can't point at the
  cloud-metadata / link-local range.
- **Transport:** trust `X-Forwarded-For` only from a configured proxy; the
  container drops all Linux capabilities except those needed to bind low ports.

---

## Roadmap

Built and verified locally. Remaining items are gated on external infrastructure:

- **SSO (OIDC/SAML) + LDAP/AD** - needs a live identity provider/directory.
- **Multi-node / HA** - needs more than one node.
- **Live ACME / DNS issuance, Docker-label service discovery, Terraform provider**
  - require real credentials / a running container / a Go toolchain.

---

## Contributing & security

Issues and PRs welcome. For security reports, please use private disclosure -
see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © Tarunpreet Ubhi
