import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { Icon } from "../icons.tsx";

type ButtonProps = Omit<ComponentPropsWithoutRef<"button">, "children" | "className" | "type">;

export function SendButton({
  sending,
  progress,
  startLabel,
  ...button
}: ButtonProps & { sending: boolean; progress?: ReactNode; startLabel?: string | undefined }) {
  return (
    <button type="button" className="send morph" {...button}>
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
      {startLabel ? (
        <span className="send-l">
          <span>{startLabel}</span>
        </span>
      ) : null}
    </button>
  );
}

export function QueueButton({
  sending,
  mode,
  label,
  ...button
}: ButtonProps & { sending: boolean; mode: "queue" | "steer"; label: string }) {
  return (
    <button type="button" className="send queue-send" data-how={mode} {...button}>
      {sending ? <span className="spin" /> : <Icon name={mode === "steer" ? "bolt" : "up"} />}
      <span>{label}</span>
    </button>
  );
}

export function StopButton({ stopping, ...button }: ButtonProps & { stopping: boolean }) {
  return (
    <button type="button" className="stopb" data-stopping={stopping ? "true" : undefined} {...button}>
      {stopping ? <span className="spin" /> : <Icon name="stop" cls="sm" />}
    </button>
  );
}
