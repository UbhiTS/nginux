import { Icon } from "../icons.tsx";
import { updateLabel, useUpdate } from "../update.tsx";

/** Top-left version badge. For admins it is a button that opens the update dialog:
 *  release notes + Update now when a release is out, "You're up to date" + Check now
 *  otherwise. Everyone else sees a plain label. */
export function VersionBadge({ version }: { version: string }) {
  const { enabled, open, status } = useUpdate();
  if (!enabled) return <span className="brand-ver" title={`NginUX v${version}`}>v{version}</span>;
  const label = status?.available ? `NginUX v${version}: an update is available` : `NginUX v${version}: check for updates`;
  return (
    <button type="button" className="brand-ver brand-ver-btn" title={label} aria-label={label} onClick={open}>
      v{version}
    </button>
  );
}

/** The prominent "Update to vX.Y.Z" call to action under the logo, shown to admins
 *  on every page whenever a newer release (or a rebuilt image) is out. */
export function UpdateBadge() {
  const { enabled, open, status } = useUpdate();
  if (!enabled || !status?.available) return null;
  const label = updateLabel(status);
  const text = label === "new build" ? "Update available" : `Update to ${label}`;
  return (
    <button type="button" className="update-pill" onClick={open} title={`Review the release notes and update NginUX to ${label}`}>
      <span className="update-pill-dot" aria-hidden="true" />
      <Icon.download />
      {text}
    </button>
  );
}
