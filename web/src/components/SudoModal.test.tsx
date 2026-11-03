import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api, type AuthUser } from "../api.ts";
import { SudoModal } from "./SudoModal.tsx";

const adminUser: AuthUser = {
  id: "u1",
  username: "admin",
  email: "admin@example.com",
  role: "admin",
  scope: "*",
  twofaEnabled: true,
  totpEnabled: true,
  passkeyCount: 0,
  mustChangePassword: false,
  createdAt: "2026-01-01T00:00:00Z",
  lastLoginAt: null,
};

describe("SudoModal + api sudo-required interception", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("intercepts a 403 sudoRequired response, prompts for confirmation, and replays the request", async () => {
    let tokenCalls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/tokens" && init?.method === "POST") {
        tokenCalls += 1;
        if (tokenCalls === 1) {
          return new Response(
            JSON.stringify({ error: "Confirm your identity to continue.", sudoRequired: true }),
            { status: 403, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ token: "ngx_secret", record: { id: "t1", name: "ci" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/auth/sudo/options") {
        return new Response(
          JSON.stringify({
            elevated: false,
            methods: { webauthn: false, password: true, totpRequired: true },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/auth/sudo") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.password === "hunter2" && body.token === "123456") {
          return new Response(
            JSON.stringify({ ok: true, elevatedUntil: "2026-11-03T19:00:00Z" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: "Incorrect password." }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    render(<SudoModal user={adminUser} />);

    const pending = api.createToken("ci", ["read"], "trusted");

    expect(await screen.findByText("Confirm your identity")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Confirm password"), "hunter2");
    await userEvent.type(screen.getByLabelText("6-digit 2FA code"), "123456");
    await userEvent.click(screen.getByRole("button", { name: /^Confirm$/i }));

    const result = await pending;
    expect(result.token).toBe("ngx_secret");
    expect(tokenCalls).toBe(2);
    await waitFor(() => expect(screen.queryByText("Confirm your identity")).not.toBeInTheDocument());
  });

  it("rejects the awaiting caller cleanly when the user cancels SudoModal", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/tokens") {
        return new Response(
          JSON.stringify({ error: "Confirm your identity to continue.", sudoRequired: true }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/auth/sudo/options") {
        return new Response(
          JSON.stringify({
            elevated: false,
            methods: { webauthn: false, password: true, totpRequired: false },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    render(<SudoModal user={{ ...adminUser, totpEnabled: false }} />);

    const outcome = api.createToken("ci", ["read"], "trusted").then(
      () => null,
      (err: unknown) => err,
    );
    expect(await screen.findByText("Confirm your identity")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    const rejected = await outcome;
    expect(rejected).toBeInstanceOf(Error);
    expect((rejected as Error).message).toBe("Confirmation cancelled.");
  });
});
