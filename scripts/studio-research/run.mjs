import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform, release, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { evaluatePresets, evaluateSharing } from "./collaboration.mjs";
import { fps, frameCount, height, sample, width } from "./fixture.mjs";
import { evaluateCodecs, evaluateDevice } from "./media.mjs";
import { benchmark, evaluatePrivacy } from "./privacy.mjs";
import { evaluateReview } from "./review.mjs";

function source() {
  const hash = createHash("sha256");
  const files = readdirSync(import.meta.dirname)
    .filter((name) => /\.(mjs|c)$/.test(name))
    .sort();
  for (const name of files)
    hash
      .update(name)
      .update("\0")
      .update(readFileSync(join(import.meta.dirname, name)));
  let base = null;
  try {
    base = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: import.meta.dirname,
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // Also support a standalone copy outside Git.
  }
  return {
    base,
    files,
    sha256: hash.digest("hex"),
    node: process.version,
    os: platform(),
    release: release(),
    arch: arch(),
  };
}

function measure(frames, energy) {
  if (!energy || platform() !== "darwin") return benchmark(frames);
  const scratch = mkdtempSync(join(tmpdir(), "studio-meter-"));
  const executable = join(scratch, "energy");
  const options = {
    env: { PATH: process.env.PATH, TMPDIR: scratch },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 10000,
  };
  try {
    const args = ["-fno-modules", "-O2", join(import.meta.dirname, "energy.c"), "-o", executable];
    execFileSync("/usr/bin/cc", args, options);
    return benchmark(frames, () => Number(execFileSync(executable, [], options)));
  } catch {
    return { ...benchmark(frames), energyError: "counter_unavailable" };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function run({ out, energy, codecs }) {
  if (!out || !isAbsolute(out)) throw Error("absolute_output_required");
  mkdirSync(out, { mode: 0o700 });
  const files = {};
  function save(name, data) {
    writeFileSync(join(out, name), data, { flag: "wx", mode: 0o600 });
    files[name] = { bytes: Buffer.byteLength(data), sha256: createHash("sha256").update(data).digest("hex") };
  }
  const frames = Array.from({ length: frameCount }, (_, index) => sample(index));
  const hash = createHash("sha256");
  for (const { screen, camera, pcm, label } of frames) {
    hash.update(JSON.stringify(label)).update(screen).update(camera);
    if (pcm) hash.update(pcm);
  }
  const performance = measure(frames, energy);
  const privacy = evaluatePrivacy(frames, save);
  const review = evaluateReview(save);
  const { report: device, media } = evaluateDevice(save);
  const receipt = {
    source: source(),
    fixture: { id: "garden-p2-v1", width, height, fps, frameCount, sha256: hash.digest("hex") },
    A31: { ...privacy, performance },
    A32: review,
    A33: {
      device,
      codecs: codecs ? evaluateCodecs(media) : { status: "unrun" },
      sharing: evaluateSharing(),
      presets: evaluatePresets(),
    },
    files,
  };
  writeFileSync(join(out, "receipt.json"), JSON.stringify(receipt, null, 2), { flag: "wx", mode: 0o600 });
  return receipt;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { out: { type: "string" }, energy: { type: "boolean" }, codecs: { type: "boolean" } },
  });
  const result = run(values);
  console.log(JSON.stringify({ source: result.source, fixture: result.fixture, evidence: Object.keys(result.files) }));
}
