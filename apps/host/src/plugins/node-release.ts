// SHA-256 of bin/node (node.exe on Windows) from the official Node release.
// Check each archive against v24.22.2/SHASUMS256.txt before updating these pins.
// On macOS also pin the upstream publisher and architecture's CodeDirectory.
const version = "24.22.2";
const team = "HX7739G8FX";

function pin(digest: string, cdHash = "") {
  return Object.freeze({
    version,
    digest,
    team: cdHash ? team : "",
    cdHash,
    requirement: cdHash
      ? `=anchor apple generic and identifier "node" and certificate leaf[subject.OU] = "${team}" and cdhash H"${cdHash}"`
      : "",
  });
}

const releases = new Map([
  [
    "darwin-arm64",
    pin("b6fb419f0f43bb2fbca273700294dd2f3b685a64b60e8417c295f47646a70e4a", "0176202689edbaeea82a736e9bae8f4d26eacc9f"),
  ],
  [
    "darwin-x64",
    pin("bdcd4500054d48c9ec6058706795d91cac83e3e3eaced218434294d8f2fbf7fa", "25a8ab5294320477be6858e3d6f22e2a9d3f9912"),
  ],
  ["linux-arm64", pin("b4855de8c4781130b722ceaec9718fed77cca3eed2e5cfc5455e267c0b9ee3b0")],
  ["linux-x64", pin("904a6d3484241d466989f9df9ba3aab822b1496191bdb28230eb491a55c32a52")],
  ["win32-x64", pin("1c331340fa6cac5e4294725959070a143fa0507195a78ad77eed7943f719aac9")],
]);

export function getPluginNodeRelease(platform: string, arch: string) {
  return releases.get(`${platform}-${arch}`);
}

// Importing the module must not prevent a built-in-only Host from starting.
// No binary can match the empty digest on an unqualified target.
export const pluginNodeRelease = getPluginNodeRelease(process.platform, process.arch) ?? pin("");
