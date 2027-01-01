export function teamTab(id: string, workspace = "", item = "") {
  return `team:${id}:${workspace}:${item}`;
}
export function teamTarget(key: string | null) {
  const [, id = "", workspace = "", item = ""] = key?.startsWith("team:") ? key.split(":") : [];
  return { id, workspace, item, file: item.startsWith("~") };
}

export function isTeamConversation(key: string | null | undefined) {
  if (!key?.startsWith("team:")) return false;
  const { item, file } = teamTarget(key);
  return !!item && !file;
}
