// The signed Apple silicon binary used for plugin children in Desktop Nightly.
// Pin its CodeDirectory as well as the publisher so Electron's own Node version
// has no bearing on which compiler and sandbox launcher can run.
const team = "HX7739G8FX";
const cdHash = "0176202689edbaeea82a736e9bae8f4d26eacc9f";
export const pluginNodeRelease = Object.freeze({
  version: "24.22.2",
  team,
  cdHash,
  digest: "b6fb419f0f43bb2fbca273700294dd2f3b685a64b60e8417c295f47646a70e4a",
  requirement: `=anchor apple generic and identifier "node" and certificate leaf[subject.OU] = "${team}" and cdhash H"${cdHash}"`,
});
