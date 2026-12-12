// Tiny URL host formatter shared by eager runtime session projections without pulling in the full browser model.
export function displayHost(url: string): string {
  const parsed = URL.parse(url);
  if (!parsed) return url;
  return parsed.host.replace(/^www\./i, "");
}
