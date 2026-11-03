import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  api,
  SUDO_REQUIRED_EVENT,
  type AuthUser,
  type SudoEventDetail,
  type SudoOptionsResponse,
} from "../api.ts";
import { browserSupportsWebAuthn, startWebauthnAuthentication } from "../webauthn.ts";
import { Icon } from "../icons.tsx";
import { Field } from "./Field.tsx";
import { Modal } from "./Modal.tsx";

export function SudoModal({ user }: { user: AuthUser }) {
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<SudoOptionsResponse | null>(null);
  const [loadingOpts, setLoadingOpts] = useState(false);
  const [showPasswordForm, setShowPasswordForm] = useState(false);
  const [password, setPassword] = useState("");
  const [token, setToken] = useState("");
  const [useBackup, setUseBackup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const titleId = useId();

  const waitersRef = useRef<{ resolve: () => void; reject: (err: Error) => void }[]>([]);
  const openRef = useRef(false);
  openRef.current = open;

  const finishSuccess = useCallback(() => {
    const pending = waitersRef.current.splice(0);
    setOpen(false);
    setPassword("");
    setToken("");
    setError("");
    for (const w of pending) w.resolve();
  }, []);

  const handleCancel = useCallback(() => {
    const pending = waitersRef.current.splice(0);
    setOpen(false);
    setPassword("");
    setToken("");
    setError("");
    const err = new Error("Confirmation cancelled.");
    for (const w of pending) w.reject(err);
  }, []);

  const fetchOptions = useCallback(async () => {
    setLoadingOpts(true);
    try {
      const opts = await api.sudoOptions();
      if (opts.elevated) {
        finishSuccess();
        return;
      }
      setOptions(opts);
      const canUseKey = opts.methods.webauthn && !!opts.challengeId && !!opts.publicKey && browserSupportsWebAuthn();
      setShowPasswordForm(!canUseKey);
      if (opts.methods.totpRequired && opts.methods.totpAvailable === false) {
        setUseBackup(true);
      }
    } catch (err) {
      setOptions({
        elevated: false,
        methods: { webauthn: false, password: true, totpRequired: !!user.twofaEnabled, totpAvailable: !!user.totpEnabled },
      });
      setShowPasswordForm(true);
      if (user.twofaEnabled && !user.totpEnabled) setUseBackup(true);
      setError(err instanceof Error ? err.message : "Couldn't load verification options.");
    } finally {
      setLoadingOpts(false);
    }
  }, [finishSuccess, user.totpEnabled, user.twofaEnabled]);

  useEffect(() => {
    const onSudoRequired = (ev: Event) => {
      const custom = ev as CustomEvent<SudoEventDetail>;
      if (!custom.detail) return;
      custom.preventDefault();
      waitersRef.current.push({
        resolve: custom.detail.resolve,
        reject: custom.detail.reject,
      });
      if (!openRef.current) {
        setOpen(true);
        setPassword("");
        setToken("");
        setUseBackup(false);
        setError("");
        void fetchOptions();
      }
    };
    window.addEventListener(SUDO_REQUIRED_EVENT, onSudoRequired);
    return () => {
      window.removeEventListener(SUDO_REQUIRED_EVENT, onSudoRequired);
      const stranded = waitersRef.current.splice(0);
      if (stranded.length > 0) {
        const err = new Error("Confirmation cancelled.");
        for (const w of stranded) w.reject(err);
      }
    };
  }, [fetchOptions]);

  const canWebauthn =
    !!options?.methods.webauthn &&
    !!options.challengeId &&
    !!options.publicKey &&
    browserSupportsWebAuthn();

  const needTotp = options ? options.methods.totpRequired : !!user.twofaEnabled;
  const totpAvailable = options?.methods.totpAvailable !== undefined ? options.methods.totpAvailable : !!user.totpEnabled;
  const effectiveBackup = useBackup || (needTotp && !totpAvailable);

  const confirmWithKey = async () => {
    if (!options?.challengeId || !options.publicKey) return;
    setBusy(true);
    setError("");
    let calledServer = false;
    try {
      const cred = await startWebauthnAuthentication(options.publicKey);
      calledServer = true;
      await api.sudoVerify({ challengeId: options.challengeId, credential: cred });
      finishSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Passkey verification failed.");
      if (calledServer) {
        // Server consumed the single-use challenge; mint a fresh one for retry.
        try {
          const fresh = await api.sudoOptions();
          if (fresh.elevated) { finishSuccess(); return; }
          setOptions(fresh);
        } catch { /* keep modal open so user can fall back to password */ }
      }
    } finally {
      setBusy(false);
    }
  };

  const confirmWithPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) {
      setError("Enter your password to confirm.");
      return;
    }
    if (needTotp && !token.trim()) {
      setError(effectiveBackup ? "Enter a backup code to confirm." : "Enter your 6-digit 2FA code to confirm.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.sudoVerify({
        password,
        ...(needTotp ? { token: token.trim() } : {}),
      });
      finishSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Verification failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={handleCancel} labelledBy={titleId} className="card-pad" backdropClassName="modal-backdrop-top">
      <div className="modal-title" id={titleId} style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Icon.shield /> Confirm your identity
      </div>
      <p className="muted" style={{ fontSize: 13, lineHeight: 1.5, margin: "6px 0 16px" }}>
        This sensitive admin action requires a quick re-check. Once confirmed, you won't be asked again for 15 mins.
      </p>

      {loadingOpts ? (
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "12px 0" }}>
          <span className="spinner" /> <span className="muted">Checking verification methods...</span>
        </div>
      ) : (
        <>
          {canWebauthn && (
            <div style={{ marginBottom: showPasswordForm ? 14 : 6 }}>
              <button
                type="button"
                className="btn btn-primary"
                style={{ width: "100%", justifyContent: "center" }}
                disabled={busy}
                onClick={() => void confirmWithKey()}
              >
                {busy && !showPasswordForm ? <span className="spinner" /> : <Icon.key />}
                Confirm with passkey or security key
              </button>
              {!showPasswordForm && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ width: "100%", justifyContent: "center", marginTop: 8 }}
                  disabled={busy}
                  onClick={() => { setShowPasswordForm(true); setError(""); }}
                >
                  Use password instead
                </button>
              )}
            </div>
          )}

          {showPasswordForm && (
            <form onSubmit={confirmWithPassword}>
              <Field label="Confirm password">
                <input
                  className="input"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoFocus
                />
              </Field>
              {needTotp && (
                <>
                  <Field label={effectiveBackup ? "Backup code" : "6-digit 2FA code"}>
                    <input
                      className="input mono"
                      autoComplete="one-time-code"
                      inputMode={effectiveBackup ? "text" : "numeric"}
                      maxLength={effectiveBackup ? 32 : 6}
                      value={token}
                      onChange={(e) =>
                        setToken(effectiveBackup ? e.target.value.trim() : e.target.value.replace(/\D/g, ""))
                      }
                      placeholder={effectiveBackup ? "xxxx-xxxx..." : "123456"}
                    />
                  </Field>
                  {totpAvailable && (
                    <div style={{ marginTop: -6, marginBottom: 12 }}>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: "2px 6px", fontSize: 12 }}
                        onClick={() => { setUseBackup((v) => !v); setToken(""); }}
                      >
                        {effectiveBackup ? "Use 6-digit code instead" : "Use a backup code"}
                      </button>
                    </div>
                  )}
                </>
              )}
              <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 10 }}>
                <button type="button" className="btn btn-ghost" disabled={busy} onClick={handleCancel}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={busy}>
                  {busy ? <span className="spinner" /> : null}Confirm
                </button>
              </div>
            </form>
          )}

          {!showPasswordForm && (
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 8 }}>
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={handleCancel}>
                Cancel
              </button>
            </div>
          )}
        </>
      )}

      {error && (
        <div className="test-result bad" role="alert" style={{ marginTop: 12, marginBottom: 0 }}>
          <Icon.x />
          <div>{error}</div>
        </div>
      )}
    </Modal>
  );
}
