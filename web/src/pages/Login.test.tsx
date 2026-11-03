import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Login } from "./Login.tsx";
import { api } from "../api.ts";

// Login touches the backend through api.login and optional passkey endpoints on submit; nothing on mount.
vi.mock("../api.ts", () => ({
  api: {
    login: vi.fn(),
    webauthnLoginOptions: vi.fn(),
    webauthnLoginVerify: vi.fn(),
  },
}));

const sampleUser = {
  id: "u1",
  username: "admin",
  email: "admin@example.com",
  role: "admin" as const,
  scope: "*",
  twofaEnabled: false,
  mustChangePassword: false,
  createdAt: "2026-01-01T00:00:00Z",
  lastLoginAt: null,
};

// The username field is the only textbox (the password input, type=password,
// has no textbox role); grab the password field by its type.
function passwordInput(): HTMLInputElement {
  const el = document.querySelector('input[type="password"]');
  if (!el) throw new Error("password input not found");
  return el as HTMLInputElement;
}

beforeEach(() => {
  vi.mocked(api.login).mockReset();
});

describe("Login", () => {
  it("renders username and password fields plus a Sign in button", () => {
    render(<Login onSignedIn={() => {}} />);
    expect(screen.getByText("Username")).toBeInTheDocument();
    expect(screen.getByText("Password")).toBeInTheDocument();
    // username = the sole textbox; password = the type=password input
    expect(screen.getByRole("textbox")).toBeInTheDocument();
    expect(passwordInput()).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /sign in/i })).toBeInTheDocument();
  });

  it("submits the entered username and password to api.login (no 2FA token)", async () => {
    vi.mocked(api.login).mockResolvedValue({ user: sampleUser });
    render(<Login onSignedIn={() => {}} />);

    await userEvent.type(screen.getByRole("textbox"), "admin");
    await userEvent.type(passwordInput(), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

    expect(api.login).toHaveBeenCalledWith("admin", "hunter2", undefined, undefined);
  });

  it("calls onSignedIn with the returned user on a successful login", async () => {
    vi.mocked(api.login).mockResolvedValue({ user: sampleUser });
    const onSignedIn = vi.fn();
    render(<Login onSignedIn={onSignedIn} />);

    await userEvent.type(screen.getByRole("textbox"), "admin");
    await userEvent.type(passwordInput(), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

    await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(sampleUser));
  });

  it("does not redirect a user away from required onboarding", async () => {
    const returnUrl = "https://app.example.com/private";
    history.replaceState(null, "", `/?rd=${encodeURIComponent(returnUrl)}`);
    const gated = { ...sampleUser, mustChangePassword: true, mustEnable2fa: true };
    vi.mocked(api.login).mockResolvedValue({ user: gated, redirectTo: returnUrl });
    const onSignedIn = vi.fn();
    try {
      render(<Login onSignedIn={onSignedIn} />);
      await userEvent.type(screen.getByRole("textbox"), "admin");
      await userEvent.type(passwordInput(), "temporary-password");
      await userEvent.click(screen.getByRole("button", { name: /sign in/i }));
      await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(gated));
      expect(window.location.href).not.toBe(returnUrl);
    } finally {
      history.replaceState(null, "", "/");
    }
  });

  it("shows the error message when the login is rejected", async () => {
    vi.mocked(api.login).mockRejectedValue(new Error("Invalid credentials"));
    const onSignedIn = vi.fn();
    render(<Login onSignedIn={onSignedIn} />);

    await userEvent.type(screen.getByRole("textbox"), "admin");
    await userEvent.type(passwordInput(), "wrong");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

    expect(await screen.findByText("Invalid credentials")).toBeInTheDocument();
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it("announces the rejection through a role=alert banner", async () => {
    vi.mocked(api.login).mockRejectedValue(new Error("Invalid credentials"));
    render(<Login onSignedIn={() => {}} />);

    await userEvent.type(screen.getByRole("textbox"), "admin");
    await userEvent.type(passwordInput(), "wrong");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Invalid credentials");
  });

  it("wires the credential fields with autocomplete tokens for password managers", () => {
    render(<Login onSignedIn={() => {}} />);
    const username = screen.getByRole("textbox") as HTMLInputElement;
    expect(username).toHaveAttribute("name", "username");
    expect(username).toHaveAttribute("autocomplete", "username");
    // The label is tied to the control via htmlFor/id (Field primitive).
    expect(username).toHaveAccessibleName("Username");
    const password = passwordInput();
    expect(password).toHaveAttribute("name", "password");
    expect(password).toHaveAttribute("autocomplete", "current-password");
  });

  it("labels the 2FA code input with a one-time-code autocomplete", async () => {
    vi.mocked(api.login).mockResolvedValue({ twofaRequired: true });
    render(<Login onSignedIn={() => {}} />);

    await userEvent.type(screen.getByRole("textbox"), "admin");
    await userEvent.type(passwordInput(), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

    const code = (await screen.findByLabelText("6-digit code")) as HTMLInputElement;
    expect(code).toHaveAttribute("autocomplete", "one-time-code");
  });

  it("submits the form when Enter is pressed in a field", async () => {
    vi.mocked(api.login).mockResolvedValue({ user: sampleUser });
    render(<Login onSignedIn={() => {}} />);

    await userEvent.type(screen.getByRole("textbox"), "admin");
    // Trailing {Enter} triggers implicit form submission.
    await userEvent.type(passwordInput(), "hunter2{Enter}");

    await waitFor(() => expect(api.login).toHaveBeenCalledWith("admin", "hunter2", undefined, undefined));
  });

  it("switches to the 2FA code step when the server requires a token", async () => {
    vi.mocked(api.login).mockResolvedValue({ twofaRequired: true });
    const onSignedIn = vi.fn();
    render(<Login onSignedIn={onSignedIn} />);

    await userEvent.type(screen.getByRole("textbox"), "admin");
    await userEvent.type(passwordInput(), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

    // The step swaps to 2FA entry: heading, code label, and a Verify button.
    expect(await screen.findByText("Enter your 2FA code")).toBeInTheDocument();
    expect(screen.getByText("6-digit code")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /verify/i })).toBeInTheDocument();
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it("passes { remember: false } when 'Keep me logged in on this device' is unchecked", async () => {
    vi.mocked(api.login).mockResolvedValue({ user: sampleUser });
    render(<Login onSignedIn={() => {}} />);

    const rememberBox = screen.getByRole("checkbox", { name: /keep me logged in on this device/i });
    expect(rememberBox).toBeChecked();
    await userEvent.click(rememberBox);
    expect(rememberBox).not.toBeChecked();

    await userEvent.type(screen.getByRole("textbox"), "admin");
    await userEvent.type(passwordInput(), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

    expect(api.login).toHaveBeenCalledWith("admin", "hunter2", undefined, undefined, { remember: false });
  });

  it("lets the user switch to a backup code on the 2FA step", async () => {
    vi.mocked(api.login)
      .mockResolvedValueOnce({ twofaRequired: true, totpAvailable: true, backupCodesAvailable: true })
      .mockResolvedValueOnce({ user: sampleUser });
    const onSignedIn = vi.fn();
    render(<Login onSignedIn={onSignedIn} />);

    await userEvent.type(screen.getByRole("textbox"), "admin");
    await userEvent.type(passwordInput(), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

    await userEvent.click(await screen.findByRole("button", { name: /use a backup code/i }));
    const backupField = screen.getByLabelText("Backup code");
    await userEvent.type(backupField, "a1b2c3d4e5f60718293a");
    await userEvent.click(screen.getByRole("button", { name: /verify/i }));

    expect(api.login).toHaveBeenLastCalledWith("admin", "hunter2", "a1b2c3d4e5f60718293a", undefined);
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(sampleUser));
  });
});
