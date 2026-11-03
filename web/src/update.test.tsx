import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api, type UpdateStatus } from "./api.ts";
import { UpdateContextForTest, UpdateProvider, useUpdate, type UpdateContextValue } from "./update.tsx";
import { UpdateBadge, VersionBadge } from "./components/UpdatePill.tsx";
import { UpdateModal, timeAgo } from "./components/UpdateModal.tsx";
import { UpdatesCard } from "./components/UpdatesCard.tsx";

vi.mock("./api.ts", () => ({
  api: {
    updateStatus: vi.fn(),
    updateCheck: vi.fn(),
    updateApply: vi.fn(),
  },
}));

function mkStatus(over: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    current: "0.1.26",
    buildSha: "abc1234",
    latestTag: "v0.1.26",
    latestVersion: "0.1.26",
    latestSha: "abc1234".padEnd(40, "0"),
    releaseName: "v0.1.26",
    notes: "Release notes",
    releaseUrl: "https://github.com/UbhiTS/nginux/releases/tag/v0.1.26",
    publishedAt: "2026-11-03T20:00:00Z",
    available: false,
    canSelfUpdate: false,
    socket: "missing",
    verify: "unknown",
    verifyError: null,
    image: "ghcr.io/ubhits/nginux",
    checkedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    checkError: null,
    applyState: "idle",
    applyError: null,
    simulated: false,
    ...over,
  };
}

const available = (over: Partial<UpdateStatus> = {}) =>
  mkStatus({ latestTag: "v0.1.27", latestVersion: "0.1.27", available: true, ...over });

function ctx(over: Partial<UpdateContextValue> = {}): UpdateContextValue {
  return { status: null, enabled: true, checking: false, open: vi.fn(), check: vi.fn(async () => {}), ...over };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("version badge + update pill (top-left brand header)", () => {
  it("shows a plain version label to non-admins and no update pill", () => {
    render(
      <UpdateContextForTest value={ctx({ enabled: false, status: available() })}>
        <VersionBadge version="0.1.26" />
        <UpdateBadge />
      </UpdateContextForTest>,
    );
    expect(screen.getByText("v0.1.26").tagName).toBe("SPAN");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("makes the version badge a 'check for updates' button for admins", async () => {
    const value = ctx({ status: mkStatus() });
    render(<UpdateContextForTest value={value}><VersionBadge version="0.1.26" /></UpdateContextForTest>);
    await userEvent.click(screen.getByRole("button", { name: /v0\.1\.26: check for updates/ }));
    expect(value.open).toHaveBeenCalledTimes(1);
  });

  it("shows 'Update to vX.Y.Z' when a release is out and opens the dialog", async () => {
    const value = ctx({ status: available() });
    render(<UpdateContextForTest value={value}><UpdateBadge /></UpdateContextForTest>);
    const pill = screen.getByRole("button", { name: /Update to v0\.1\.27/ });
    expect(pill).toHaveClass("update-pill");
    await userEvent.click(pill);
    expect(value.open).toHaveBeenCalledTimes(1);
  });

  it("labels a rebuilt image of the same version as 'Update available'", () => {
    render(
      <UpdateContextForTest value={ctx({ status: mkStatus({ available: true }) })}>
        <UpdateBadge />
      </UpdateContextForTest>,
    );
    expect(screen.getByRole("button", { name: /Update available/ })).toBeInTheDocument();
  });

  it("renders nothing when up to date", () => {
    const { container } = render(<UpdateContextForTest value={ctx({ status: mkStatus() })}><UpdateBadge /></UpdateContextForTest>);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("UpdateProvider", () => {
  function OpenButton() {
    const { open, status } = useUpdate();
    return <button onClick={open}>{status ? `open ${status.current}` : "loading"}</button>;
  }

  it("polls status for admins and opens the up-to-date dialog with Check now", async () => {
    vi.mocked(api.updateStatus).mockResolvedValue(mkStatus());
    vi.mocked(api.updateCheck).mockResolvedValue(mkStatus({ checkedAt: new Date().toISOString() }));
    render(<UpdateProvider enabled><OpenButton /></UpdateProvider>);
    await userEvent.click(await screen.findByRole("button", { name: "open 0.1.26" }));
    const dialog = screen.getByRole("dialog", { name: "You're up to date" });
    expect(dialog).toHaveTextContent("Last checked 5 mins ago");
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect(api.updateCheck).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent("Last checked just now"));
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("never polls for non-admins", () => {
    render(<UpdateProvider enabled={false}><OpenButton /></UpdateProvider>);
    expect(api.updateStatus).not.toHaveBeenCalled();
  });
});

describe("UpdateModal readiness + actions", () => {
  const noop = async () => {};

  it("offers one-click Update now when the socket is usable and the release is verified", async () => {
    vi.mocked(api.updateApply).mockResolvedValue({ ok: false, message: "Docker said no" });
    render(
      <UpdateModal
        status={available({ canSelfUpdate: true, socket: "ok", verify: "verified" })}
        checking={false}
        onCheck={noop}
        onClose={() => {}}
      />,
    );
    expect(screen.getByRole("dialog", { name: "NginUX v0.1.27 is available" })).toBeInTheDocument();
    expect(screen.getByText("Docker socket connected")).toBeInTheDocument();
    expect(screen.getByText("Release signature verified")).toBeInTheDocument();
    expect(screen.getByText("Release notes")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Update now" }));
    expect(api.updateApply).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Docker said no")).toBeInTheDocument();
  });

  it("falls back to the manual command when the socket isn't mounted", () => {
    render(<UpdateModal status={available({ socket: "missing" })} checking={false} onCheck={noop} onClose={() => {}} />);
    expect(screen.getByText("Docker socket not mounted")).toBeInTheDocument();
    expect(screen.getByText("docker compose pull && docker compose up -d")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
  });

  it("explains a mounted-but-unreadable socket", () => {
    render(<UpdateModal status={available({ socket: "denied" })} checking={false} onCheck={noop} onClose={() => {}} />);
    expect(screen.getByText("Docker socket mounted, but NginUX can't open it")).toBeInTheDocument();
    expect(screen.getByText(/PUID=0/)).toBeInTheDocument();
  });

  it("blocks one-click install when the release signature check failed", () => {
    render(
      <UpdateModal
        status={available({ canSelfUpdate: true, socket: "ok", verify: "failed", verifyError: "Release signature check failed: bad SCT" })}
        checking={false}
        onCheck={noop}
        onClose={() => {}}
      />,
    );
    expect(screen.getByText("Release signature check failed")).toBeInTheDocument();
    expect(screen.getByText(/bad SCT/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
  });

  it("closes on Escape when idle", async () => {
    const onClose = vi.fn();
    render(<UpdateModal status={mkStatus()} checking={false} onCheck={noop} onClose={onClose} />);
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalled();
  });
});

describe("Settings > Updates card", () => {
  it("renders nothing for non-admins", () => {
    const { container } = render(<UpdateContextForTest value={ctx({ enabled: false })}><UpdatesCard /></UpdateContextForTest>);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows installed vs latest, last check, readiness, and Check now / Update now", async () => {
    const value = ctx({ status: available({ canSelfUpdate: true, socket: "ok", verify: "verified" }) });
    render(<UpdateContextForTest value={value}><UpdatesCard /></UpdateContextForTest>);
    expect(screen.getByText("v0.1.26 · abc1234")).toBeInTheDocument();
    expect(screen.getByText(/v0\.1\.27 available/)).toBeInTheDocument();
    expect(screen.getByText("5 mins ago")).toBeInTheDocument();
    expect(screen.getByText("Docker socket connected")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect(value.check).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "Update now" }));
    expect(value.open).toHaveBeenCalledTimes(1);
  });

  it("says 'How to update' when one-click can't run", () => {
    render(<UpdateContextForTest value={ctx({ status: available() })}><UpdatesCard /></UpdateContextForTest>);
    expect(screen.getByRole("button", { name: "How to update" })).toBeInTheDocument();
  });
});

describe("timeAgo", () => {
  it("formats relative check times", () => {
    const now = Date.parse("2026-11-03T12:00:00Z");
    expect(timeAgo(null, now)).toBe("never");
    expect(timeAgo("2026-11-03T11:59:30Z", now)).toBe("just now");
    expect(timeAgo("2026-11-03T11:59:00Z", now)).toBe("1 min ago");
    expect(timeAgo("2026-11-03T11:15:00Z", now)).toBe("45 mins ago");
    expect(timeAgo("2026-11-03T09:00:00Z", now)).toBe("3 hrs ago");
    expect(timeAgo("2026-10-30T12:00:00Z", now)).toBe("4 days ago");
  });
});
