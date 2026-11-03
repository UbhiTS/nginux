# ---------- build stage: compile the React SPA ----------
FROM node:24.22.2-alpine3.24@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85 AS build
WORKDIR /app

# install workspace deps reproducibly (cached on lockfile/manifests)
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm ci

# build the web bundle
COPY . .
RUN npm run build --workspace web

# ---------- deps stage: production-only node_modules ----------
FROM node:24.22.2-alpine3.24@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm ci --omit=dev

# ---------- runtime stage: nginx (data plane) + node (control plane) ----------
FROM node:24.22.2-alpine3.24@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85 AS runtime
WORKDIR /app

# nginx is the data plane; openssl bootstraps the self-signed cert; tini is a
# proper init (PID 1) that reaps zombies and forwards signals to both processes.
# setpriv (util-linux) drops the runtime user to PUID/PGID while keeping the
# NET_BIND_SERVICE ambient capability so nginx can still bind :80/:443 unprivileged
# (works under no-new-privileges, where setcap file-caps would be neutralised).
# npm is needed in the discarded build/deps stages, never in production. Removing
# it here also removes its otherwise-unreachable bundled dependency CVEs. Release
# signatures are verified in-process (server/src/provenance.ts), so no GitHub CLI.
RUN apk upgrade --no-cache \
    && apk add --no-cache 'nginx>=1.30.4' nginx-mod-stream nginx-mod-http-geoip2 \
       libmaxminddb openssl tini setpriv \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
       /usr/local/bin/yarn /usr/local/bin/yarnpkg /usr/local/bin/pnpm /usr/local/bin/pnpx

# prod-only deps + app code (server runs straight from TS via type-stripping)
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/server ./server
COPY --from=build /app/web/dist ./web/dist

# nginx base config + entrypoint
COPY docker/nginx.conf /etc/nginx/nginx.conf
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# The bootstrap self-signed cert/key paths (NGINX_DEFAULT_CERT / NGINX_DEFAULT_KEY)
# are intentionally NOT set here: the control plane already defaults them to
# /data/nginx/selfsigned.{crt,key} (see server/src/nginx.ts) and entrypoint.sh
# writes them there - so baking them in would only duplicate the default and trip
# the "secret in ENV" image check on the *_KEY name. Override at runtime if needed.
# Commit this image was built from (release workflow passes it). The update
# checker compares it against the latest release so a rebuilt image is
# detectable even when the version number didn't change.
ARG GIT_SHA=""
ENV NODE_ENV=production \
    PORT=6767 \
    HOST=0.0.0.0 \
    NGINUX_DATA_DIR=/data \
    NGINX_CONF_DIR=/data/nginx/conf.d \
    NGINX_STREAM_DIR=/data/nginx/stream.d \
    NGINX_BANNED_FILE=/data/nginx/banned.conf \
    NGINX_STREAM_BANNED_FILE=/data/nginx/stream_banned.conf \
    NGINX_ACCESS_LOG=/data/logs/access.log \
    CERT_DIR=/data/certs \
    ACME_WEBROOT=/data/acme-webroot \
    NGINUX_BUILD_SHA=$GIT_SHA

# 6767 = control-plane UI/API · 80/443 = proxied traffic (data plane)
EXPOSE 6767 80 443
VOLUME ["/data"]

# Container is healthy only when the control plane answers and the DB is live.
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
    CMD wget -qO- http://127.0.0.1:6767/api/health >/dev/null 2>&1 || exit 1

STOPSIGNAL SIGTERM
ENTRYPOINT ["/sbin/tini", "--", "/entrypoint.sh"]
