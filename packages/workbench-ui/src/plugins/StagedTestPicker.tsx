import { type PluginTestTarget, stagedHelperAllowed, stagedHelperLimit, stagedTestPaths } from "@ramulus/core";
import { useState } from "react";
import { useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";

/** The operator chooses each module before a handle is issued. The guest
 * never enumerates files and cannot add imports to this selection. */
export function StagedTestPicker({
  path,
  staged,
  choose,
  busy,
}: {
  path: string;
  staged: ReadonlySet<string>;
  choose: (path: string, target: PluginTestTarget) => void;
  busy: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const helpers = selected.filter((name) => staged.has(name));
  const canAdd = () => {
    for (const file of staged) if (stagedHelperAllowed(path, file)) return true;
    return false;
  };
  return (
    <div className="plugin-stack plugin-test-target">
      <strong>
        <bdi>{path}</bdi>
      </strong>
      {canAdd() ? (
        <Disclosure
          open={open}
          onToggle={setOpen}
          summary={t("plugins.testHelpers")}
          trailing={
            <span className="num">
              {helpers.length} / {stagedHelperLimit}
            </span>
          }
        >
          {open ? (
            <div className="plugin-stack">
              <span className="plugin-caption">{t("plugins.helperHint")}</span>
              {Array.from(staged)
                .filter((name) => stagedHelperAllowed(path, name))
                .map((name) => {
                  const active = helpers.includes(name);
                  return (
                    <button
                      type="button"
                      key={name}
                      aria-pressed={active}
                      className={active ? "btn sm primary" : "btn sm ghost"}
                      disabled={busy || (!active && helpers.length >= stagedHelperLimit)}
                      onClick={() => setSelected(active ? helpers.filter((file) => file !== name) : [...helpers, name])}
                    >
                      {active ? <span aria-hidden="true">✓</span> : null}
                      <bdi>{name}</bdi>
                    </button>
                  );
                })}
            </div>
          ) : null}
        </Disclosure>
      ) : null}
      {!open && helpers.length ? (
        <span className="plugin-caption">
          {helpers.map((file) => (
            <bdi key={file}>{file} </bdi>
          ))}
        </span>
      ) : null}
      {stagedTestPaths(path)
        .filter((name) => staged.has(name))
        .map((test) => (
          <button
            key={test}
            type="button"
            className="btn sm"
            disabled={busy}
            onClick={() => choose(path, { test, helpers })}
          >
            <bdi>{test}</bdi>
          </button>
        ))}
    </div>
  );
}
