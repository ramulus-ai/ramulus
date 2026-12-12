// Shared by npm and the standalone Cargo check, which runs without node_modules.
// Parse all branches (including rejected alternatives) before making a decision.
// WITH binds to a single license. AND binds more tightly than OR.
export function isExpressionAllowed(expression, allowed) {
  // Legacy Cargo metadata uses slash for these specific dual grants.
  const normalized = expression.replace(/^((?:Apache-2\.0|Unlicense)\s*\/\s*MIT|MIT\s*\/\s*Apache-2\.0)$/, (pair) =>
    pair.replace("/", " OR "),
  );
  const tokens = normalized.match(/[()]|[^()\s]+/g) ?? [];
  let cursor = 0;
  function consume(token) {
    if (tokens[cursor] !== token) return false;
    cursor++;
    return true;
  }
  function identifier() {
    const id = tokens[cursor++];
    if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9.+-]*$/.test(id) || ["AND", "OR", "WITH"].includes(id)) throw new SyntaxError();
    return id;
  }
  function primary() {
    if (consume("(")) {
      const result = alternatives();
      if (!consume(")")) throw new SyntaxError();
      return result;
    }
    const license = identifier();
    return allowed.has(consume("WITH") ? `${license} WITH ${identifier()}` : license);
  }
  function requirements() {
    let result = primary();
    while (consume("AND")) result = primary() && result;
    return result;
  }
  function alternatives() {
    let result = requirements();
    while (consume("OR")) result = requirements() || result;
    return result;
  }
  try {
    return alternatives() && cursor === tokens.length;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

export function reviewedException(id, license) {
  if (id === "elkjs@0.12.2" && license === "EPL-2.0 OR GPL-3.0-or-later") return "EPL-2.0 (via Mermaid)";
  if (id === "khroma@2.1.0" && license === null) return "MIT (missing license field in npm manifest)";
  return null;
}
