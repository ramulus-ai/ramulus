export function releaseVersion(tag) {
  const numeric = "(?:0|[1-9][0-9]*)";
  const versionMatch = new RegExp(`^v(${numeric}\\.${numeric}\\.${numeric}(?:-beta\\.${numeric})?)$`).exec(tag);

  if (!versionMatch) throw new Error("Expected vMAJOR.MINOR.PATCH or vMAJOR.MINOR.PATCH-beta.N");
  return versionMatch[1];
}
