/** Browser WebAuthn helpers (zero dependencies). Converts server JSON options
 *  with base64url fields to/from ArrayBuffer for `navigator.credentials`. */

export interface SerializedRegistrationCredential {
  id: string;
  rawId: string;
  type: string;
  response: {
    clientDataJSON: string;
    attestationObject: string;
    transports?: string[];
  };
}

export interface SerializedAssertionCredential {
  id: string;
  rawId: string;
  type: string;
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle: string | null;
  };
}

export function browserSupportsWebAuthn(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.PublicKeyCredential === "function" &&
    typeof navigator !== "undefined" &&
    typeof navigator.credentials?.create === "function" &&
    typeof navigator.credentials?.get === "function"
  );
}

export function b64urlToBuffer(b64url: string): ArrayBuffer {
  const pad = b64url.length % 4 === 0 ? "" : "=".repeat(4 - (b64url.length % 4));
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(b64);
  const out = new ArrayBuffer(bin.length);
  const view = new Uint8Array(out);
  for (let i = 0; i < bin.length; i++) view[i] = bin.charCodeAt(i);
  return out;
}

export function bufferToB64url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function friendlyWebAuthnError(err: unknown, fallback: string): Error {
  if (err && typeof err === "object" && "name" in err) {
    const name = String((err as { name?: unknown }).name ?? "");
    if (name === "NotAllowedError" || name === "AbortError") {
      return new Error("Prompt was cancelled or timed out.");
    }
    if (name === "InvalidStateError") {
      return new Error("This passkey or security key is already registered.");
    }
    if (name === "SecurityError") {
      return new Error("Passkeys and security keys require HTTPS (or localhost) on a domain name.");
    }
  }
  return err instanceof Error ? err : new Error(fallback);
}

export async function startWebauthnRegistration(
  rawPublicKey: Record<string, unknown>,
): Promise<SerializedRegistrationCredential> {
  if (!browserSupportsWebAuthn()) {
    throw new Error("This browser doesn't support passkeys or security keys.");
  }
  const userObj = rawPublicKey.user as { id: string; name: string; displayName: string };
  const excludeRaw = (rawPublicKey.excludeCredentials as { id: string; type: "public-key"; transports?: AuthenticatorTransport[] }[] | undefined) ?? [];

  const publicKey: PublicKeyCredentialCreationOptions = {
    ...(rawPublicKey as unknown as Omit<PublicKeyCredentialCreationOptions, "challenge" | "user" | "excludeCredentials">),
    challenge: b64urlToBuffer(String(rawPublicKey.challenge)),
    user: {
      ...userObj,
      id: b64urlToBuffer(userObj.id),
    },
    excludeCredentials: excludeRaw.map((c) => ({
      type: "public-key" as const,
      id: b64urlToBuffer(c.id),
      ...(c.transports?.length ? { transports: c.transports } : {}),
    })),
  };

  let cred: Credential | null;
  try {
    cred = await navigator.credentials.create({ publicKey });
  } catch (err) {
    throw friendlyWebAuthnError(err, "Couldn't register the passkey or security key.");
  }
  if (!cred || !(cred instanceof PublicKeyCredential)) {
    throw new Error("No credential was returned by the browser.");
  }
  const resp = cred.response as AuthenticatorAttestationResponse;
  const transports = typeof resp.getTransports === "function" ? resp.getTransports() : undefined;
  return {
    id: cred.id,
    rawId: bufferToB64url(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: bufferToB64url(resp.clientDataJSON),
      attestationObject: bufferToB64url(resp.attestationObject),
      ...(transports ? { transports } : {}),
    },
  };
}

export async function startWebauthnAuthentication(
  rawPublicKey: Record<string, unknown>,
): Promise<SerializedAssertionCredential> {
  if (!browserSupportsWebAuthn()) {
    throw new Error("This browser doesn't support passkeys or security keys.");
  }
  const allowRaw = (rawPublicKey.allowCredentials as { id: string; type: "public-key"; transports?: AuthenticatorTransport[] }[] | undefined) ?? [];

  const publicKey: PublicKeyCredentialRequestOptions = {
    ...(rawPublicKey as unknown as Omit<PublicKeyCredentialRequestOptions, "challenge" | "allowCredentials">),
    challenge: b64urlToBuffer(String(rawPublicKey.challenge)),
    allowCredentials: allowRaw.map((c) => ({
      type: "public-key" as const,
      id: b64urlToBuffer(c.id),
      ...(c.transports?.length ? { transports: c.transports } : {}),
    })),
  };

  let cred: Credential | null;
  try {
    cred = await navigator.credentials.get({ publicKey });
  } catch (err) {
    throw friendlyWebAuthnError(err, "Passkey or security key verification failed.");
  }
  if (!cred || !(cred instanceof PublicKeyCredential)) {
    throw new Error("No assertion was returned by the browser.");
  }
  const resp = cred.response as AuthenticatorAssertionResponse;
  return {
    id: cred.id,
    rawId: bufferToB64url(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: bufferToB64url(resp.clientDataJSON),
      authenticatorData: bufferToB64url(resp.authenticatorData),
      signature: bufferToB64url(resp.signature),
      userHandle: resp.userHandle ? bufferToB64url(resp.userHandle) : null,
    },
  };
}
