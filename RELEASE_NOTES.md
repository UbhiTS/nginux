# NginUX v0.1.29

Security maintenance and component upgrade release. Patches the December 2026
and November 2026 NGINX advisories, upgrades the container runtime to Node 26
LTS on Alpine 3.25, and resolves all remaining npm audit vulnerabilities across
production and build dependencies.

## Security & Runtime Updates

### NGINX `1.30.9` on Alpine 3.25

- Raised the container NGINX floor from `nginx>=1.30.4` to `nginx>=1.30.9`
  (Alpine 3.25 ships `1.30.9-r0` with matching `nginx-mod-stream` and
  `nginx-mod-http-geoip2` on both `amd64` and `arm64`, plus OpenSSL `3.5.10`).
- Addresses the December 9, 2026 advisories (including `CVE-2026-137663`
  subrequest/`auth_request` use-after-free, `CVE-2026-141128`, `CVE-2026-141132`,
  `CVE-2026-141133`, `CVE-2026-141135`, and `CVE-2026-141138`) as well as the
  November 2026 HTTP/2, HTTP/3, TLS 1.3, and resolver fixes.

### Node.js 26 LTS & CI Hardening

- Upgraded the multi-stage Docker base image from `node:24.22.2-alpine3.24` to
  pinned `node:26.15.0-alpine3.25`.
- Updated the release pipeline Trivy image scanner to `aquasec/trivy:0.77.0`
  and refreshed all pinned GitHub Actions SHAs.

### Dependency Patches (0 npm audit vulnerabilities)

- **Production:** upgraded `fastify` (`5.12.9`), `node-forge` (`1.4.4`),
  `nodemailer` (`10.6.6`), `@fastify/static` (`11.0.0`), `@sigstore/bundle`
  (`5.0.1`), `@sigstore/core` (`4.0.2`), `@sigstore/tuf` (`5.0.2`),
  `@sigstore/verify` (`4.1.5`), and `react`/`react-dom` (`19.3.1`), along with
  patched transitive packages (`fast-uri`, `glob`, `minimatch`, `tuf-js`, `ws`).
- **Build & Test:** upgraded `concurrently` (`10.1.0`), `vite` (`8.4.2`),
  `@vitejs/plugin-react` (`6.3.1`), `vitest` (`5.1.2`), `jsdom` (`31.2.0`),
  `puppeteer-core` (`26.1.0`), and `typescript` (`7.0.2`).
- Fixed `scripts/audit-gate.mjs` spawning `npm.cmd` on Windows.
