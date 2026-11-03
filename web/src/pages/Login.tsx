import { useState } from "react";
import { api, type AuthUser, type LoginResponse } from "../api.ts";
import { browserSupportsWebAuthn, startWebauthnAuthentication } from "../webauthn.ts";
import { Icon } from "../icons.tsx";
import { BrandLogo } from "../components/BrandLogo.tsx";
import { Field } from "../components/Field.tsx";

function requestedReturnUrl(): string | undefined {
  const value = new URLSearchParams(window.location.search).get("rd");
  return value && value.length <= 2048 ? value : undefined;
}

export function Login({ onSignedIn }: { onSignedIn: (u: AuthUser) => void }) {
  const returnUrl = requestedReturnUrl();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [token, setToken] = useState("");
  const [needs2fa, setNeeds2fa] = useState(false);
  const [totpAvailable, setTotpAvailable] = useState(true);
  const [useBackup, setUseBackup] = useState(false);
  const [twofaWebauthn, setTwofaWebauthn] = useState<LoginResponse["webauthn"] | null>(null);
  const [webauthnHint, setWebauthnHint] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const canPasskey = browserSupportsWebAuthn();

  const completeSignIn = (user: AuthUser, redirectTo?: string) => {
    // Only follow a destination that the server matched to an enabled,
    // configured NginUX service. Onboarding takes precedence: redirecting a
    // temp-password/unenrolled manager back to a gated service creates a loop.
    if (redirectTo && !user.mustChangePassword && !user.mustEnable2fa) {
      window.location.href = redirectTo;
      return;
    }
    onSignedIn(user);
  };

  const applyTwofaPrompt = (res: LoginResponse, invalidCodeMessage?: string) => {
    const hasTotp = res.totpAvailable ?? true;
    const hasWebauthn = !!res.webauthn && canPasskey;
    setNeeds2fa(true);
    setTotpAvailable(hasTotp);
    setTwofaWebauthn(res.webauthn ?? null);
    setWebauthnHint(res.webauthnUnavailableReason ?? "");
    if (!hasTotp && !hasWebauthn) {
      setUseBackup(true);
    }
    if (invalidCodeMessage !== undefined) {
      setError(invalidCodeMessage);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const codeArg = needs2fa ? token.trim() : undefined;
      const res = remember
        ? await api.login(username, password, codeArg, returnUrl)
        : await api.login(username, password, codeArg, returnUrl, { remember: false });
      if (res.twofaRequired) {
        applyTwofaPrompt(res, needs2fa ? "That 2FA code didn't match - try the current one." : "");
      } else if (res.user) {
        completeSignIn(res.user, res.redirectTo);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign-in failed.");
    } finally {
      setBusy(false);
    }
  };

  const signInWithPasskey = async () => {
    setBusy(true);
    setError("");
    try {
      const opts = await api.webauthnLoginOptions();
      const credential = await startWebauthnAuthentication(opts.publicKey);
      const res = await api.webauthnLoginVerify({
        challengeId: opts.challengeId,
        credential,
        remember,
        returnUrl,
      });
      completeSignIn(res.user, res.redirectTo);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Passkey verification failed.");
    } finally {
      setBusy(false);
    }
  };

  const verifyWithSecurityKey = async () => {
    if (!twofaWebauthn) return;
    setBusy(true);
    setError("");
    let sentToServer = false;
    try {
      const assertion = await startWebauthnAuthentication(twofaWebauthn.publicKey);
      sentToServer = true;
      const res = await api.login(username, password, undefined, returnUrl, {
        ...(remember ? {} : { remember: false }),
        challengeId: twofaWebauthn.challengeId,
        webauthnAssertion: assertion,
      });
      if (res.user) {
        completeSignIn(res.user, res.redirectTo);
      } else if (res.twofaRequired) {
        applyTwofaPrompt(res, "Security key verification failed.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Security key verification failed.");
      if (sentToServer) {
        // Refresh the single-use 2FA WebAuthn challenge so the user can tap again.
        try {
          const refreshed = remember
            ? await api.login(username, password, undefined, returnUrl)
            : await api.login(username, password, undefined, returnUrl, { remember: false });
          if (refreshed.twofaRequired) applyTwofaPrompt(refreshed);
        } catch { /* ignore */ }
      }
    } finally {
      setBusy(false);
    }
  };

  const hasTwofaKey = needs2fa && !!twofaWebauthn && canPasskey;
  const showCodeEntry = needs2fa && (totpAvailable || useBackup || !hasTwofaKey);

  return (
    <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 20 }}>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 16 }}>
        <div className="card" style={{ width: 380, padding: 32 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 22 }}>
            <BrandLogo className="brand-logo" />
            <div className="brand-name">
              NginUX<small>Secure ingress, simplified</small>
            </div>
          </div>
          <h2 style={{ fontSize: 18, fontWeight: 700, marginBottom: 4 }}>
            {needs2fa ? "Enter your 2FA code" : "Sign in"}
          </h2>
          <p className="muted" style={{ fontSize: 13, marginBottom: 20 }}>
            {needs2fa
              ? hasTwofaKey && !totpAvailable && !useBackup
                ? "Tap your registered security key or passkey to finish signing in."
                : useBackup
                  ? "Enter one of your saved one-time backup codes."
                  : "Open your authenticator app for the 6-digit code."
              : returnUrl
                ? "Sign in to continue to the requested service."
                : "Use your NginUX account."}
          </p>

          {hasTwofaKey && (
            <div style={{ marginBottom: showCodeEntry ? 14 : 6 }}>
              <button
                type="button"
                className="btn btn-primary"
                style={{ width: "100%", justifyContent: "center" }}
                disabled={busy}
                onClick={() => void verifyWithSecurityKey()}
              >
                {busy ? <span className="spinner" /> : <Icon.key />}
                Tap security key
              </button>
              {!showCodeEntry && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ width: "100%", justifyContent: "center", marginTop: 8 }}
                  disabled={busy}
                  onClick={() => { setUseBackup(true); setError(""); }}
                >
                  Use a backup code instead
                </button>
              )}
            </div>
          )}

          {needs2fa && webauthnHint && !hasTwofaKey && (
            <div className="info-line" style={{ marginBottom: 14, alignItems: "flex-start", fontSize: 12 }}>
              <Icon.info />
              <span>{webauthnHint}</span>
            </div>
          )}

          {(!needs2fa || showCodeEntry) && (
            <form onSubmit={submit}>
              {!needs2fa ? (
                <>
                  <Field label="Username">
                    <input
                      className="input"
                      id="username"
                      name="username"
                      autoComplete="username"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      autoFocus
                    />
                  </Field>
                  <Field label="Password">
                    <input
                      className="input"
                      id="current-password"
                      name="password"
                      type="password"
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                  </Field>
                  <label
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      fontSize: 12.5,
                      color: "var(--text-dim)",
                      marginTop: -2,
                      marginBottom: 14,
                      cursor: "pointer",
                      userSelect: "none",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={remember}
                      onChange={(e) => setRemember(e.target.checked)}
                    />
                    <span>Keep me logged in on this device</span>
                  </label>
                </>
              ) : (
                <>
                  <Field label={useBackup ? "Backup code" : "6-digit code"}>
                    <input
                      className="input mono"
                      id="one-time-code"
                      name="one-time-code"
                      autoComplete="one-time-code"
                      value={token}
                      inputMode={useBackup ? "text" : "numeric"}
                      maxLength={useBackup ? 32 : 6}
                      onChange={(e) =>
                        setToken(useBackup ? e.target.value.trim() : e.target.value.replace(/\D/g, ""))
                      }
                      autoFocus
                      style={{
                        fontSize: useBackup ? 15 : 20,
                        letterSpacing: useBackup ? 2 : 6,
                        textAlign: "center",
                      }}
                    />
                  </Field>
                  <div style={{ display: "flex", justifyContent: "space-between", marginTop: -6, marginBottom: 12 }}>
                    {totpAvailable ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: "2px 6px", fontSize: 12 }}
                        onClick={() => { setUseBackup((v) => !v); setToken(""); setError(""); }}
                      >
                        {useBackup ? "Use 6-digit code" : "Use a backup code"}
                      </button>
                    ) : <span />}
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ padding: "2px 6px", fontSize: 12 }}
                      onClick={() => {
                        setNeeds2fa(false);
                        setTwofaWebauthn(null);
                        setUseBackup(false);
                        setToken("");
                        setError("");
                      }}
                    >
                      Back
                    </button>
                  </div>
                </>
              )}

              {error && (
                <div className="test-result bad" role="alert" style={{ marginTop: 0, marginBottom: 14 }}>
                  <Icon.x />
                  <div>{error}</div>
                </div>
              )}

              <button
                className={hasTwofaKey ? "btn" : "btn btn-primary"}
                style={{ width: "100%", justifyContent: "center" }}
                disabled={busy}
              >
                {busy ? <span className="spinner" /> : null}
                {needs2fa ? "Verify" : "Sign in"}
              </button>
            </form>
          )}

          {!needs2fa && showCodeEntry === false && null}

          {needs2fa && !showCodeEntry && error && (
            <div className="test-result bad" role="alert" style={{ marginTop: 10, marginBottom: 0 }}>
              <Icon.x />
              <div>{error}</div>
            </div>
          )}

          {!needs2fa && canPasskey && (
            <>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  margin: "14px 0",
                  color: "var(--text-faint)",
                  fontSize: 11.5,
                }}
              >
                <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
                <span>or</span>
                <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
              </div>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ width: "100%", justifyContent: "center" }}
                disabled={busy}
                onClick={() => void signInWithPasskey()}
              >
                <Icon.key />
                Use a passkey
              </button>
            </>
          )}
        </div>
        <div className="muted" style={{ fontSize: 12, textAlign: "center" }}>
          Built with ❤️ by <a href="https://github.com/UbhiTS" target="_blank" rel="noreferrer noopener">Tarunpreet Singh Ubhi</a>
          {" · "}
          <a href="https://github.com/UbhiTS/nginux" target="_blank" rel="noreferrer noopener">open source</a>, MIT licensed
        </div>
      </div>
    </div>
  );
}
