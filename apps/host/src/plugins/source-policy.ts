import { PluginPath, type PluginSourceBundle, pluginSourceLimits } from "@ramulus/core";
import { reject } from "../application/plugins/context.ts";
import { resolveDependencies } from "./dependencies.ts";

const hidden =
  /(^|[/. _-])(?:env|secrets?|credentials?|passwords?|tokens?|id_rsa|id_ed25519|kubeconfig|keychain|private[-_]?key|service[-_]?account|auth|netrc|npmrc)(?:[/. _-]|$)/i;
const tokenLike =
  /\b(?:github_pat_[a-zA-Z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|sk-(?:proj-)?[A-Za-z0-9_-]{24,}|xox[baprs]-[\w-]{20,}|Bearer\s+[a-zA-Z\d._-]{12,})\b/iu;
const unsafeText =
  /[\u202a-\u202e\u2066-\u2069]|-----BEGIN [\w ]*PRIVATE KEY-----|(?:^[-+]?|\s)(?:authorization|api[-_]?key|access[-_]?token|password)\s*[:=]\s*['"]?\S{6,}/im;
const sensitiveFile = /\.(?:key|pem|p12|pfx|keystore|der|crt|cer|kdbx|jks|ovpn|gpg|age|db|sqlite3?)$/i;
const allowedSource =
  /\.(?:[mc]?[jt]sx?|rs|py|go|md|css|html|kt|java|swift|c|cc|cpp|h|rb|txt|vue|svelte|dart|cs|sh|sql|php|scala|lua)$/i;

export function allowsStagedSource(path: string) {
  return (
    PluginPath.safeParse(path).success &&
    allowedSource.test(path) &&
    !hidden.test(path) &&
    safePluginText(path) &&
    !sensitiveFile.test(path) &&
    !/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(path) &&
    path.split("/").every((part) => !part.startsWith(".") && !/^(?:node_modules|vendor|keys?|certs?)$/i.test(part))
  );
}
export function safePluginText(text: string) {
  return safeText(text, 65536);
}
function safeText(text: string, max: number) {
  return (
    Buffer.byteLength(text) <= max &&
    !/(?![\r\n\t])\p{Cc}|[\u200b-\u200f\u061c]|\r(?!\n)/u.test(text) &&
    !unsafeText.test(text) &&
    !tokenLike.test(text) &&
    Buffer.from(text).toString("utf8") === text
  );
}

export function verifyPluginSource(bundle: PluginSourceBundle) {
  if (
    !safePluginText(bundle.title) ||
    bundle.files.some(
      (f) => hidden.test(f.path) || !safePluginText(f.path) || !safeText(f.source, pluginSourceLimits.fileBytes),
    )
  )
    reject("permission_denied");
  try {
    resolveDependencies(new Map(bundle.files.map((f) => [f.path, f.source])));
  } catch {
    reject("dependency_unsupported");
  }
}
