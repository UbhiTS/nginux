import { connect } from "node:net";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { listHosts } from "./repo.ts";
import { getSettings } from "./db.ts";
import { CERT_DIR, listCerts } from "./certs.ts";
import { updateStatus } from "./update.ts";
import { streamSharesSessionCookie } from "./hostschema.ts";

/** A plain-language heads-up shown in the app's notification banner. */
export interface AppNotification {
  id: string; // stable per condition, so the UI can de-dupe / remember dismissals
  severity: "critical" | "warning" | "info";
  title: string;
  message: string;
  dismissible: boolean;
  /** Optional in-app action the toast renders as a button ("update" opens the update dialog). */
  action?: "update";
}

const IS_PROD = process.env.NODE_ENV === "production";

/** Quick TCP liveness probe for a local port (is something listening?). */
function portOpen(port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

const list = (names: string[]) => names.join(", ");

/**
 * Compute the current actionable notifications. `isManager` (admin/editor) unlocks
 * the operational/security notices that only they can act on; everyone sees
 * service-reachability problems — but only for hosts `canSee` admits, so a scoped
 * user is never told the names/ids of services outside their scope. (Security audit
 * 2026-10-01.)
 */
export async function buildNotifications(opts: { isManager: boolean; isAdmin?: boolean; canSee?: (h: { id: string; name: string; domain: string }) => boolean }): Promise<AppNotification[]> {
  const out: AppNotification[] = [];
  const canSee = opts.canSee ?? (() => true);
  const enabled = listHosts().filter((h) => h.enabled && canSee(h));

  // 1. Is the data plane actually listening? (prod only - dev has no bundled nginx)
  if (IS_PROD) {
    const [http, https] = await Promise.all([portOpen(80), portOpen(443)]);
    if (!http || !https) {
      const ports = !http && !https ? "80 or 443" : !http ? "80" : "443";
      out.push({
        id: "dataplane-down",
        severity: "critical",
        title: "The proxy isn't accepting connections",
        message:
          `Nothing is listening on port ${ports} on this machine, so your services aren't being served. ` +
          `Check the container logs - if you've forwarded these ports on your router, the forwarding is fine; ` +
          `the proxy itself needs to come back up.`,
        dismissible: false,
      });
    } else if (enabled.length) {
      // Up locally, but we can't see the internet from in here - remind about forwarding.
      out.push({
        id: "port-forward-reminder",
        severity: "info",
        title: "Reachable from the internet?",
        message:
          "The proxy is serving on ports 80 and 443 here. For your services to be reachable from outside your " +
          "network, your router/gateway must forward external ports 80 and 443 to NginUX's HTTP/HTTPS ports on " +
          "this machine. (Keep the control plane on :6767 on your LAN - never forward it.)",
        dismissible: true,
      });
    }
  }

  // 2. Services NginUX can't reach (offline, or wrong forward address/port).
  const down = enabled.filter((h) => h.health === "down");
  if (down.length) {
    out.push({
      id: "services-down:" + down.map((h) => h.id).sort().join(","),
      severity: "warning",
      title: down.length === 1 ? `Can't reach ${down[0].name}` : `Can't reach ${down.length} services`,
      message:
        `${list(down.map((h) => h.name))} ${down.length === 1 ? "isn't" : "aren't"} responding. ` +
        "The app may be offline, or the forward address/port may be wrong.",
      dismissible: true,
    });
  }

  if (!opts.isManager) return out;

  // Raw TCP/UDP/SNI bypasses the HTTP layer that strips the Domain-scoped NginUX
  // session cookie. Such a route is deliberately withheld by the generator.
  const unsafeStreams = enabled.filter((h) => streamSharesSessionCookie(h));
  if (unsafeStreams.length) {
    out.push({
      id: "stream-shared-cookie:" + unsafeStreams.map((h) => h.id).sort().join(","),
      severity: "critical",
      title: "A passthrough service was held back to protect your admin session",
      message:
        `${list(unsafeStreams.map((h) => h.name))} uses a hostname inside the shared login-cookie domain. ` +
        "Raw TCP/UDP/SNI would deliver that cookie directly to the backend. Move it to a separate base domain or terminate it as HTTP/gRPC in NginUX.",
      dismissible: false,
    });
  }

  // 2b. A newer NginUX release is out - the toast opens the update dialog directly.
  // Admins only: they are the only role that can see the dialog or apply updates.
  const upd = updateStatus();
  if (opts.isAdmin && upd.available && !upd.simulated) {
    const what = upd.latestVersion && upd.latestVersion !== upd.current
      ? `v${upd.latestVersion}`
      : `a new v${upd.current} build`;
    out.push({
      id: `update-available:${upd.latestVersion}:${(upd.latestSha ?? "").slice(0, 7)}`,
      severity: "info",
      title: `NginUX ${what} is available`,
      message: "See what's new and update in one click. The update badge under the NginUX logo opens this anytime.",
      dismissible: true,
      action: "update",
    });
  }

  // 3. Temporary self-signed cert in use → visitors get a browser warning.
  const selfSigned = enabled.filter(
    (h) => h.ssl && (h.protocol === "http" || h.protocol === "grpc") && !existsSync(join(CERT_DIR, h.domain, "fullchain.pem")),
  );
  if (selfSigned.length) {
    out.push({
      id: "bootstrap-cert:" + selfSigned.map((h) => h.id).sort().join(","),
      severity: "warning",
      title: `${selfSigned.length} service${selfSigned.length > 1 ? "s" : ""} on a temporary certificate`,
      message:
        `${list(selfSigned.map((h) => h.name))} ${selfSigned.length === 1 ? "is" : "are"} served with a self-signed ` +
        "certificate, so visitors see a browser security warning. Issue a free Let's Encrypt certificate from the Certificates page.",
      dismissible: true,
    });
  }

  // 4a. Login-gated hosts but no sign-in URL → visitors get a bare 401, no way in.
  if (!getSettings().ssoLoginUrl && enabled.some((h) => h.requireLogin)) {
    out.push({
      id: "sso-login-url-missing",
      severity: "warning",
      title: "Login-gated services can't sign anyone in",
      message:
        "Some services require NginUX login, but no sign-in URL is configured - so visitors get a blank 401 with " +
        "no way to log in. Set it in Settings → Login gate (expose NginUX on a subdomain of your base domain).",
      dismissible: true,
    });
  }

  // 4b. Login-gated hosts without a forward secret set (auto-seeded on boot, but
  //     an admin can clear it - warn if they have, since the gate is then weaker).
  if (!getSettings().ssoForwardSecret && enabled.some((h) => h.requireLogin)) {
    out.push({
      id: "forward-secret-missing",
      severity: "warning",
      title: "Login gate isn't fully secured",
      message:
        "Some services require login, but no forward-auth secret is set. Add one under Settings → Login gate " +
        "(click Generate) so the login check can't be called directly and bypassed.",
      dismissible: true,
    });
  }

  // 5. Expiring / expired certificates - read from the cert store (source of
  //    truth), matched to each host by the cert domain it actually serves.
  const certByDomain = new Map(listCerts().map((c) => [c.domain, c]));
  const certDays = (h: { certDomain: string; domain: string }) =>
    certByDomain.get(h.certDomain || h.domain)?.daysRemaining ?? null;
  const expiring = enabled.filter((h) => { const d = certDays(h); return d !== null && d < 14; });
  if (expiring.length) {
    const expired = expiring.filter((h) => (certDays(h) ?? 0) < 0);
    out.push({
      id: "cert-expiring:" + expiring.map((h) => h.id).sort().join(","),
      severity: expired.length ? "critical" : "warning",
      title: expired.length
        ? `${expired.length} certificate${expired.length > 1 ? "s" : ""} expired`
        : `${expiring.length} certificate${expiring.length > 1 ? "s" : ""} expiring soon`,
      message:
        `${list(expiring.map((h) => h.name))} - renew from the Certificates page. ` +
        "(Let's Encrypt certificates auto-renew; self-signed ones don't.)",
      dismissible: true,
    });
  }

  return out;
}
