import type { NativeDevice } from "@ramulus/core";
import type { CSSProperties, ReactNode } from "react";
import { BrandEmblem, Icon, type IconName } from "../icons.tsx";
import { tabletDevice } from "./device-selection.ts";

export function DeviceMark({ device, children }: { device?: NativeDevice | undefined; children?: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className="device-icon"
      data-tablet={device && tabletDevice(device)}
      data-ios={device?.kind === "simulator"}
    >
      {children}
    </span>
  );
}

/** Share the preview's canvas and control rail geometry until the first image arrives. */
export function DeviceBoot({
  device,
  label,
  closing = false,
  compact = false,
  ratio,
}: {
  device: NativeDevice;
  label: string;
  closing?: boolean;
  compact?: boolean;
  ratio?: number | undefined;
}) {
  return (
    <div className="device-studio device-boot" data-portrait={!ratio || ratio < 1} aria-hidden={closing || undefined}>
      <div className="device-boot-fit">
        <div
          className="device-boot-screen"
          style={ratio ? ({ "--ratio": ratio } as CSSProperties) : undefined}
          data-tablet={tabletDevice(device)}
          data-ios={device.kind === "simulator"}
        >
          <BrandEmblem glow />
          <span className="device-boot-track" aria-hidden="true" />
          <span className={compact ? "sr-only" : undefined} role={closing ? undefined : "status"}>
            {label}
          </span>
        </div>
      </div>
    </div>
  );
}

type Props = {
  device?: NativeDevice;
  label: string;
  pending?: boolean;
  alert?: boolean;
  icon?: IconName;
  children?: ReactNode;
};

export function DeviceStatus({ device, label, pending, alert, icon, children }: Props) {
  return (
    <div className="device-message">
      <DeviceMark device={device}>
        {pending ? (
          <svg className="device-progress" viewBox="0 0 24 24" aria-hidden="true">
            {[0, 45, 90, 135, 180, 225, 270, 315].map((angle, i) => (
              <path
                key={angle}
                d="M12 3v4"
                transform={`rotate(${angle} 12 12)`}
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                opacity={(i + 1) / 8}
              />
            ))}
          </svg>
        ) : icon ? (
          <Icon name={icon} />
        ) : null}
      </DeviceMark>
      <strong role={alert ? "alert" : "status"}>{label}</strong>
      {children}
    </div>
  );
}
