import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { WizardFooter, WizardOptionCard, WizardOptionGroup, WizardSection, WizardStep } from "../ui/Wizard.tsx";

interface Choice {
  id: string;
  title: string;
  group?: string;
  detail?: string | undefined;
  leading?: ReactNode;
  requires?: readonly string[] | undefined;
}

function Review({
  choices,
  downloadOnly,
  close,
  submit,
}: {
  choices: readonly Choice[];
  downloadOnly: boolean;
  close: () => void;
  submit: (selected: Choice[]) => void;
}) {
  const t = useT();
  const [selection, setSelection] = useState(new Set<string>());
  const required = new Set(choices.flatMap((item) => (selection.has(item.id) ? (item.requires ?? []) : [])));
  const selected = choices.filter((item) => selection.has(item.id) || required.has(item.id));
  const all = selected.length === choices.length;
  const toggle = (id: string) => {
    setSelection((previous) => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };
  return (
    <div className="wiz-shell">
      <WizardStep stepKey="choose">
        <WizardSection
          title={t("batch.available", { count: choices.length })}
          aside={
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => setSelection(new Set(all ? [] : choices.map((item) => item.id)))}
            >
              {t(all ? "create.scan.deselectAll" : "create.scan.selectAll")}
            </button>
          }
        >
          {[...new Set(choices.map((item) => item.group))].map((group) => (
            <div key={group ?? "available"} className="batch-group">
              {group && <div className="wiz-sec-t">{group}</div>}
              <WizardOptionGroup mode="check" layout={group && !downloadOnly ? "grid" : "stack"} label={group}>
                {choices
                  .filter((item) => item.group === group)
                  .map((item) => (
                    <WizardOptionCard
                      key={item.id}
                      mode="check"
                      compact
                      leading={item.leading}
                      title={item.title}
                      description={
                        required.has(item.id)
                          ? [t("batch.required"), item.detail].filter(Boolean).join(" · ")
                          : item.detail
                      }
                      selected={selection.has(item.id) || required.has(item.id)}
                      disabled={required.has(item.id)}
                      onSelect={() => toggle(item.id)}
                    />
                  ))}
              </WizardOptionGroup>
            </div>
          ))}
        </WizardSection>
        <WizardFooter
          onCancel={close}
          primaryType="button"
          primaryLabel={t(downloadOnly ? "batch.downloadSelected" : "batch.installSelected", {
            count: selected.length,
          })}
          primaryDisabled={!selected.length}
          onPrimary={() => {
            close();
            submit(selected);
          }}
        />
      </WizardStep>
    </div>
  );
}

// An overlay can outlive the Settings page which opened it. Never send a stale
// selection to another Host, or silently change a reviewed installer.
export function BatchInstall<T extends Choice>({
  scope,
  choices,
  disabled,
  downloadOnly = false,
  onSubmit,
}: {
  scope: string;
  choices: T[];
  disabled?: boolean;
  downloadOnly?: boolean;
  onSubmit: (selected: T[]) => void;
}) {
  const { overlays } = useShell();
  const t = useT();
  const current = useRef<{ scope: string; choices: T[]; submit: typeof onSubmit } | null>(null);
  useLayoutEffect(() => {
    current.current = disabled ? null : { scope, choices, submit: onSubmit };
    return () => {
      current.current = null;
    };
  });
  if (choices.length < 2) return null;
  const title = t(downloadOnly ? "batch.download" : "batch.install");
  const open = () =>
    overlays.dialog(
      (close) => (
        <Review
          choices={choices}
          downloadOnly={downloadOnly}
          close={close}
          submit={(selected) => {
            const latest = current.current;
            const valid =
              latest?.scope === scope &&
              selected.every((item) =>
                latest.choices.some(
                  (row) =>
                    row.id === item.id &&
                    row.title === item.title &&
                    row.detail === item.detail &&
                    row.requires?.join() === item.requires?.join(),
                ),
              );
            if (!valid) {
              overlays.toast(t("batch.changed"), { kind: "info" });
              return;
            }
            latest.submit(latest.choices.filter((item) => selected.some((row) => row.id === item.id)));
          }}
        />
      ),
      { title, cls: "wiz" },
    );
  return (
    <button type="button" className="btn sm batch-install" disabled={disabled} onClick={open}>
      <Icon name="download" cls="xs" />
      {title}
    </button>
  );
}
