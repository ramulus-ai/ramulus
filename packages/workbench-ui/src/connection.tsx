// Connection surfaces: the pairing screen shown when the Host rejects this browser, and the /pair#<code> route.
import type { HostClient } from "@ramulus/client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  completePairing,
  extractInviteToken,
  extractPairingCode,
  pairCodeFromLocation,
  reconnectPairedHost,
} from "./connection-helpers.ts";
import { formatUserError } from "./errors.ts";
import { useHost, useHostStore } from "./host.tsx";
import { useT } from "./i18n.tsx";
import { BrandMark, Icon } from "./icons.tsx";
import { canReadClientClipboard, readClientText } from "./platform-io.ts";
import { useCssZoom } from "./shell/context.ts";
import { useDeviceEnvironment } from "./shell/environment.ts";
import { useKeyboardStyles } from "./shell/keyboard.ts";
import { Disclosure } from "./ui/Disclosure.tsx";

export { completePairing, extractInviteToken, extractPairingCode, pairCodeFromLocation, reconnectPairedHost };

function Frame({ children }: { children: React.ReactNode }) {
  const env = useDeviceEnvironment();
  const frame = useRef<HTMLDivElement>(null);
  const zoom = useCssZoom();
  useKeyboardStyles(env.keyboardAware, zoom, false, frame);
  return (
    <div className="pair-screen" ref={frame} style={{ height: "var(--vp-h, 100dvh)", overflowY: "auto" }}>
      <div className="pair-card">
        <BrandMark className="pair-mark" size={28} />
        {children}
      </div>
    </div>
  );
}

export function PairingScreen() {
  const t = useT();
  const store = useHostStore();
  const error = useHost((s) => s.connectionError);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const busyRef = useRef(false);

  const submitCode = useCallback(
    async (rawInput: string) => {
      const normalized = extractPairingCode(rawInput);
      if (!normalized || busyRef.current) {
        if (!normalized && rawInput.trim()) {
          setErr(extractInviteToken(rawInput) ? t("pair.inviteTokenHint") : t("pair.invalidCode"));
        }
        return;
      }
      busyRef.current = true;
      setBusy(true);
      setErr(null);
      try {
        const e = await completePairing(store.client, normalized, t);
        if (e) {
          setErr(e === "__INVALID_PAIRING_CODE__" ? t("pair.invalidCode") : e);
        } else {
          await reconnectPairedHost(store);
        }
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [store, t],
  );

  // Support native / web deep-link pairing events arriving while the pairing screen is mounted.
  useEffect(() => {
    const onDeepLink = (ev: Event) => {
      const detail = (ev as CustomEvent<{ pairCode?: string; url?: string }>).detail;
      const incoming = detail?.pairCode ?? detail?.url;
      if (!incoming) return;
      const extracted = extractPairingCode(incoming);
      if (!extracted) return;
      setCode(extracted);
      void submitCode(extracted);
    };
    window.addEventListener("ramulus:deep-link", onDeepLink);
    return () => window.removeEventListener("ramulus:deep-link", onDeepLink);
  }, [submitCode]);

  const canPaste = canReadClientClipboard();

  const pasteFromClipboard = async () => {
    const text = await readClientText();
    if (!text?.trim()) return;
    setCode(text.trim());
    if (err) setErr(null);
  };

  return (
    <Frame>
      <h1>{t("pair.title")}</h1>
      <p className="lead">{t("pair.lead")}</p>
      <ol className="pair-steps">
        <li className="pair-step-item">
          <span className="pair-step-num" aria-hidden="true">
            1
          </span>
          <div className="pair-step-copy">
            <b>{t("pair.step1Title")}</b>
            <span className="dim">{t("pair.step1Desc")}</span>
          </div>
        </li>
        <li className="pair-step-item">
          <span className="pair-step-num" aria-hidden="true">
            2
          </span>
          <div className="pair-step-copy">
            <span>{t("pair.step2")}</span>
          </div>
        </li>
      </ol>
      <form
        className="pair-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submitCode(code);
        }}
      >
        <div className="input-wrap">
          <Icon name="key" cls="sm" />
          <input
            value={code}
            placeholder={t("pair.codePlaceholder")}
            aria-label={t("pair.code")}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
            onChange={(e) => {
              setCode(e.target.value);
              if (err) setErr(null);
            }}
          />
          {canPaste && !code.trim() ? (
            <button type="button" className="btn sm ghost" onClick={() => void pasteFromClipboard()}>
              {t("pair.pasteCode")}
            </button>
          ) : null}
          <button type="submit" className="btn sm primary" disabled={busy || !code.trim()}>
            {busy ? <span className="spin" /> : null}
            {t("pair.submit")}
          </button>
        </div>
        {!canPaste ? <p className="dim pair-http-hint">{t("pair.httpPasteHint")}</p> : null}
      </form>
      <Disclosure variant="pill" className="pair-cli-disc" summary={t("pair.cliToggle")}>
        <div className="pair-cli-row">
          <span className="dim">{t("pair.step1")}</span>
          <code>ramulus host pair</code>
        </div>
      </Disclosure>
      {err ? (
        <div className="notice err" role="alert">
          <Icon name="info" cls="sm" />
          <div>{err}</div>
        </div>
      ) : error ? (
        <p className="dim pair-why">{t("pair.why", { message: formatUserError(error, t) })}</p>
      ) : null}
    </Frame>
  );
}

/** Shown while /pair#<code> is exchanged for a session cookie. */
export function PairRoute({
  client,
  code,
  onDone,
  onFallbackManual,
}: {
  client: HostClient;
  code: string;
  onDone: () => void;
  onFallbackManual?: () => void;
}) {
  const t = useT();
  const [err, setErr] = useState<string | null>(null);
  const exchange = useRef<{ client: HostClient; code: string; result: Promise<string | null> } | null>(null);
  useEffect(() => {
    if (exchange.current?.client !== client || exchange.current.code !== code) {
      exchange.current = { client, code, result: completePairing(client, code) };
    }
    let active = true;
    void exchange.current.result.then((error) => {
      if (!active) return;
      if (error) setErr(error);
      else onDone();
    });
    return () => {
      active = false;
    };
  }, [client, code, onDone]);
  return (
    <Frame>
      <h1>{err ? t("pair.failed") : t("pair.pairing")}</h1>
      {err ? (
        <>
          <div className="notice err" role="alert">
            <Icon name="info" cls="sm" />
            <div>{err}</div>
          </div>
          <p className="lead">{t("pair.retryHint")}</p>
          {onFallbackManual ? (
            <div className="pair-route-acts">
              <button type="button" className="btn primary" onClick={onFallbackManual}>
                <Icon name="key" cls="sm" />
                <span>{t("pair.fallbackManual")}</span>
              </button>
            </div>
          ) : null}
        </>
      ) : (
        <p className="lead">
          <span className="spin" /> {t("pair.wait")}
        </p>
      )}
    </Frame>
  );
}
