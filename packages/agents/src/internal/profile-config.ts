// A new login can reuse preferences, but must choose its own authentication.
// Parse before copying so comments, inline maps and arrays get the same treatment.
import type { ExecutorId } from "@ramulus/core";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import stripJsonComments from "strip-json-comments";
import { parseDocument, stringify as stringifyYaml } from "yaml";

const LOGIN_FIELDS = new Set([
  "auth",
  "oauth",
  "authorization",
  "credentials",
  "credential",
  "password",
  "cookie",
  "cookies",
  "apikeyhelper",
  "authprovidercommand",
  "awscredentialexport",
  "awsauthrefresh",
  "gcpauthrefresh",
  "env",
  "environment",
  "envkey",
  "envvars",
  "headers",
  "httpheaders",
  "envhttpheaders",
  "customheaders",
  "extraheaders",
  "authheaders",
  "bearertokenenvvar",
  "selectedauthtype",
  "loggedinusers",
  "lastloggedinuser",
  "oauthaccount",
  "authtokens",
  "tokens",
  "secrets",
  "privatekey",
  "accesskeyid",
  "awsaccesskeyid",
  "awssecretaccesskey",
  "googleapplicationcredentials",
]);

function parsePreferencesYaml(text: string) {
  const document = parseDocument(text, { prettyErrors: false });
  if (document.errors.length || document.warnings.length) return null;
  return document.toJS({ maxAliasCount: 0 });
}

function removeLoginFields(value: unknown, depth = 0, parent = "") {
  // An inline command or URL cannot be redacted reliably one argument at a
  // time. Omit the optional file rather than starting a different command.
  if (
    typeof value === "string" &&
    /(?:https?:\/\/[^/\s]+@|[?&](?:key|api[_-]?key|token|access_token)=|(?:^|\s)--(?:api[_-]?key|token|password|secret)\b|authorization:\s*(?:basic|bearer)\s)/i.test(
      value,
    )
  )
    throw new Error("Embedded login in profile configuration");
  if (!value || typeof value !== "object" || value instanceof Date) return;
  if (depth > 64) throw new Error("Nested profile configuration exceeds the copy limit");
  for (const [key, child] of Object.entries(value)) {
    const field = key.toLowerCase().replace(/[-_.\s]/g, "");
    if (
      LOGIN_FIELDS.has(field) ||
      (parent === "shellenvironmentpolicy" && field === "set") ||
      /(?:apikey|token|secret|password|credentials|accesskey)$/.test(field)
    ) {
      Reflect.deleteProperty(value, key);
    } else {
      removeLoginFields(child, depth + 1, field);
    }
  }
}

/** Invalid or ambiguous preferences are optional. Never fall back to the unparsed text. */
export function profileConfigText(name: string, raw: string, executor?: ExecutorId): string | null {
  try {
    const text = raw.trimStart();
    const yaml = /\.ya?ml$/i.test(name);
    const toml = /\.toml$/i.test(name);
    const parsed: unknown = yaml
      ? parsePreferencesYaml(text)
      : toml
        ? parseToml(text, { maxDepth: 64, unsafeKeyBehaviour: "throw", integersAsBigInt: "asNeeded" })
        : JSON.parse(stripJsonComments(text, { trailingCommas: true }));
    if (!parsed || typeof parsed !== "object") return null;
    if (name === "settings.json" && (executor === "agy" || executor === "claude")) {
      if (Array.isArray(parsed)) return null;
      if (executor === "agy") Reflect.deleteProperty(parsed, "modelProvider");
    }
    removeLoginFields(parsed);
    if (yaml) return stringifyYaml(parsed);
    if (toml) {
      const result = stringifyToml(parsed);
      return raw.endsWith("\n") ? result : result.trimEnd();
    }
    return JSON.stringify(parsed, null, 2);
  } catch {
    return null;
  }
}

export function stripYamlInlineApiKeys(raw: string): string {
  return profileConfigText("models.yml", raw) ?? "";
}

export function stripJsonProviderSecrets(raw: string): string {
  return profileConfigText("models.json", raw) ?? "";
}
