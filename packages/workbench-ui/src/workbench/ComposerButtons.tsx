import type { ComponentPropsWithoutRef, ComponentPropsWithRef, ReactNode } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";

type ButtonProps = Omit<ComponentPropsWithoutRef<"button">, "children" | "className" | "type">;

type ChipProps = ComponentPropsWithRef<"button">;
export function PermissionButton({ elevated, ...props }: ChipProps & { elevated?: boolean }) {
  return <button type="button" className={`chip icon perm-chip${elevated ? " perm-full" : ""}`} {...props} />;
}
export function ProfileButton({ label, children, className = "chip prof", ...props }: ChipProps & { label: string }) {
  return (
    <button type="button" className={className} aria-haspopup="menu" {...props}>
      {children}
      <span className="lbl-opt">{label}</span>
      <Icon name="down" cls="xs" />
    </button>
  );
}

type QueueMode = "queue" | "steer";

export function SubmitButton({
  mode,
  alternate,
  sending,
  progress,
  startLabel,
  shortcut,
  disabled,
  onSend,
  label,
  tip,
  busy,
}: {
  mode?: QueueMode | undefined;
  alternate?: { mode: QueueMode; shortcut: string | undefined; run: () => void } | undefined;
  shortcut?: string | undefined;
  sending: boolean;
  progress?: ReactNode;
  startLabel?: string | undefined;
  disabled: boolean;
  onSend: () => void;
  label?: string | undefined;
  tip?: string | undefined;
  busy?: boolean;
}) {
  const t = useT();
  if (!mode)
    return (
      <button
        type="button"
        className="send morph"
        disabled={disabled}
        onClick={onSend}
        aria-busy={busy || undefined}
        aria-label={label ?? t("composer.send")}
        data-kbd={shortcut}
        data-tip={busy ? undefined : (tip ?? label ?? t("composer.send"))}
      >
        {progress ? (
          <span className="send-progress" aria-hidden="true">
            {progress}
          </span>
        ) : sending ? (
          <span className="spin" />
        ) : (
          <span className="sg">
            <Icon name="up" />
            <Icon name="play" />
          </span>
        )}
        {startLabel && (
          <span className="send-l">
            <span>{startLabel}</span>
          </span>
        )}
      </button>
    );
  const queue = (how: QueueMode, run: () => void, kbd: string | undefined, secondary = false) => (
    <button
      type="button"
      className={secondary ? "send-alt" : "send queue-send"}
      data-how={how}
      disabled={disabled}
      aria-label={label ?? t(how === "steer" ? "composer.steerAria" : "composer.queueAria")}
      data-tip={t(how === "steer" ? "composer.steerTip" : "composer.queueTip")}
      data-kbd={kbd}
      onClick={run}
    >
      {sending && !secondary ? (
        <span className="spin" />
      ) : (
        <Icon name={how === "steer" ? "bolt" : "up"} {...(secondary ? { cls: "xs" } : {})} />
      )}
      <span>{label ?? t(how === "steer" ? "composer.steer" : "composer.queue")}</span>
    </button>
  );
  const primary = queue(mode, onSend, shortcut);
  return alternate ? (
    <div className="send-split has-alt">
      {primary}
      {queue(alternate.mode, alternate.run, alternate.shortcut, true)}
    </div>
  ) : (
    primary
  );
}

export function StopButton({ stopping, ...button }: ButtonProps & { stopping: boolean }) {
  return (
    <button type="button" className="stopb" data-stopping={stopping ? "true" : undefined} {...button}>
      {stopping ? <span className="spin" /> : <Icon name="stop" cls="sm" />}
    </button>
  );
}
