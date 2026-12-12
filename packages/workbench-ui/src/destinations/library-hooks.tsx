import { type LibraryHook, LibraryHookEvent, libraryHookHasMatcher, SESSION_START_MATCHERS } from "@ramulus/core";
import { useEffect, useState } from "react";
import { useT } from "../i18n.tsx";
import { ExecLogo, type IconName } from "../icons.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { WizardOptionCard, WizardOptionGroup, WizardSection } from "../ui/Wizard.tsx";
import { EXECUTOR_NAMES } from "./library/shared.tsx";

const TOOL_MATCHER_PRESETS = ["shell", "edit"] as const;

const UNIVERSAL_HOOK_EVENTS: readonly LibraryHookEvent[] = [
  "before-tool",
  "after-tool",
  "on-prompt",
  "turn-end",
  "session-start",
];

const AGENT_SPECIFIC_HOOK_EVENTS: readonly LibraryHookEvent[] = LibraryHookEvent.options.filter((v) => v.includes(":"));

export interface LibraryHookDraft {
  name: string;
  event: LibraryHookEvent;
  command: string;
  matcher: string;
  timeout: string;
}

const HOOK_EVENT_ICONS: Record<LibraryHookEvent, IconName> = {
  "before-tool": "wrench",
  "after-tool": "checks",
  "on-prompt": "type",
  "turn-end": "check",
  "session-start": "play",
  "codex:PermissionRequest": "shield",
  "codex:PostToolUseFailure": "wrench",
  "claude:PreCompact": "type",
  "claude:Notification": "bell",
  "claude:SubagentStart": "branch",
  "claude:SubagentStop": "branch",
  "claude:PostToolUseFailure": "wrench",
  "agy:PostInvocation": "checks",
};

export function hookEventLabel(t: ReturnType<typeof useT>, event: LibraryHookEvent) {
  return t(`library.hook.event.${event}`);
}

function splitMatcherTokens(raw: string): string[] {
  return raw
    .split(/\s*[,|]\s*/)
    .map((token) => token.trim())
    .filter(Boolean);
}

function togglePipeMatcherToken(raw: string, token: string): string {
  const existing = splitMatcherTokens(raw);
  const next = existing.includes(token) ? existing.filter((item) => item !== token) : [...existing, token];
  return Array.from(new Set(next)).join("|");
}

function hookEventAgentId(event: LibraryHookEvent): string | null {
  const idx = event.indexOf(":");
  return idx > 0 ? event.slice(0, idx) : null;
}

export function createLibraryHookDraft(hook: LibraryHook | null): LibraryHookDraft {
  return {
    name: hook?.name ?? "",
    event: hook?.event ?? "before-tool",
    command: hook?.command ?? "",
    matcher: hook?.matcher ?? "",
    timeout: String(hook?.timeout ?? 30),
  };
}

export function LibraryHookFields({
  value,
  onChange,
  assigned,
}: {
  value: LibraryHookDraft;
  onChange: (patch: Partial<LibraryHookDraft>) => void;
  assigned: boolean;
}) {
  const t = useT();
  const isAgentSpecificEvent = value.event.includes(":");
  const [agentEventsOpen, setAgentEventsOpen] = useState(isAgentSpecificEvent);
  const [optionsOpen, setOptionsOpen] = useState(Boolean(value.matcher || (value.timeout && value.timeout !== "30")));

  useEffect(() => {
    if (isAgentSpecificEvent) setAgentEventsOpen(true);
  }, [isAgentSpecificEvent]);

  const activeTokens = splitMatcherTokens(value.matcher);
  const isSessionStart = value.event === "session-start";
  const isNotification = value.event === "claude:Notification";
  const matcherLabel = isSessionStart
    ? t("library.hook.matcherSession")
    : isNotification
      ? t("library.hook.matcherNotification")
      : t("library.hook.matcher");
  const matcherHelp = isSessionStart
    ? t("library.hook.matcherSessionHelp")
    : isNotification
      ? t("library.hook.matcherNotificationHelp")
      : t("library.hook.matcherHelp");
  const matcherPlaceholder = isSessionStart ? "startup|resume|compact" : isNotification ? "" : "shell|edit";
  const matcherPresets = isSessionStart ? SESSION_START_MATCHERS : isNotification ? null : TOOL_MATCHER_PRESETS;

  return (
    <>
      <label className="field">
        <span className="lbl">{t("common.name")}</span>
        <input
          className="input"
          name="name"
          maxLength={100}
          required
          value={value.name}
          onChange={(e) => onChange({ name: e.target.value })}
        />
      </label>
      <div className="field">
        <span className="lbl">{t("library.hook.timing")}</span>
        <span className="help">{t("library.hook.timingSub")}</span>
        <span className="lib-hook-event-subhead">{t("library.hook.universalEvents")}</span>
        <WizardOptionGroup mode="radio" layout="grid" label={t("library.hook.universalEvents")}>
          {UNIVERSAL_HOOK_EVENTS.map((ev) => (
            <WizardOptionCard
              key={ev}
              compact
              icon={HOOK_EVENT_ICONS[ev]}
              title={hookEventLabel(t, ev)}
              selected={value.event === ev}
              onSelect={() => onChange({ event: ev })}
            />
          ))}
        </WizardOptionGroup>
        <Disclosure
          variant="section"
          className="lib-hook-agent-events"
          open={agentEventsOpen}
          onToggle={setAgentEventsOpen}
          summary={t("library.hook.agentSpecificEvents", { count: AGENT_SPECIFIC_HOOK_EVENTS.length })}
        >
          <WizardOptionGroup
            mode="radio"
            layout="grid"
            label={t("library.hook.agentSpecificEvents", { count: AGENT_SPECIFIC_HOOK_EVENTS.length })}
          >
            {AGENT_SPECIFIC_HOOK_EVENTS.map((ev) => {
              const agentId = hookEventAgentId(ev);
              return (
                <WizardOptionCard
                  key={ev}
                  compact
                  leading={agentId ? <ExecLogo executor={agentId} /> : undefined}
                  icon={agentId ? undefined : HOOK_EVENT_ICONS[ev]}
                  badge={agentId ? (EXECUTOR_NAMES[agentId] ?? agentId) : undefined}
                  title={hookEventLabel(t, ev)}
                  selected={value.event === ev}
                  onSelect={() => onChange({ event: ev })}
                />
              );
            })}
          </WizardOptionGroup>
        </Disclosure>
      </div>
      <WizardSection>
        <label className="field">
          <span className="lbl">{t("library.command")}</span>
          <textarea
            className="input mono"
            name="command"
            rows={3}
            spellCheck={false}
            required
            maxLength={8192}
            value={value.command}
            onChange={(e) => onChange({ command: e.target.value })}
          />
          <span className="help">{t(assigned ? "library.hook.editHelp" : "library.hook.commandHelp")}</span>
        </label>
        <Disclosure
          variant="section"
          className="library-hook-options"
          open={optionsOpen}
          onToggle={setOptionsOpen}
          summary={t("library.hook.options")}
        >
          <div className="library-hook-fields">
            {libraryHookHasMatcher(value.event) ? (
              <label className="field">
                <span className="lbl">{matcherLabel}</span>
                <input
                  className="input mono"
                  name="matcher"
                  maxLength={256}
                  placeholder={matcherPlaceholder}
                  spellCheck={false}
                  value={value.matcher}
                  onChange={(e) => onChange({ matcher: e.target.value })}
                />
                {matcherPresets ? (
                  <div className="lib-pill-checks lib-hook-matcher-presets">
                    <span className="dim lib-hook-presets-label">
                      {isSessionStart ? t("library.hook.sessionStartPresets") : t("library.hook.quickMatchers")}:
                    </span>
                    {matcherPresets.map((preset) => {
                      const active = activeTokens.includes(preset);
                      return (
                        <button
                          key={preset}
                          type="button"
                          aria-pressed={active}
                          className={`lib-mini-pill mono${active ? " is-on" : ""}`}
                          onClick={() => onChange({ matcher: togglePipeMatcherToken(value.matcher, preset) })}
                        >
                          {preset}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
                <span className="help">{matcherHelp}</span>
              </label>
            ) : null}
            <label className="field">
              <span className="lbl">{t("library.hook.timeout")}</span>
              <input
                className="input"
                name="timeout"
                type="number"
                min={1}
                max={3600}
                required
                value={value.timeout}
                onChange={(e) => onChange({ timeout: e.target.value })}
                onInvalid={() => setOptionsOpen(true)}
              />
            </label>
          </div>
        </Disclosure>
      </WizardSection>
    </>
  );
}
