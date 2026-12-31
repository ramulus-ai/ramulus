import { diffLineArrays } from "../../workbench/preview/diff.ts";
export interface DiffLine {
  key: string;
  kind: "same" | "add" | "del";
  text: string;
}

/** Line-level Myers diff between an older revision and the current entry content. */
export function computeLineDiff(beforeText: string, currentText: string): DiffLine[] {
  const a = beforeText.replace(/\r\n/g, "\n").split("\n");
  const b = currentText.replace(/\r\n/g, "\n").split("\n");
  let oldLine = 0;
  let newLine = 0;
  return diffLineArrays(a, b).map((op) => {
    if (op.kind === "equal") {
      oldLine += 1;
      newLine += 1;
      return { key: `same-${oldLine}-${newLine}`, kind: "same", text: op.text };
    }
    if (op.kind === "del") {
      oldLine += 1;
      return { key: `del-${oldLine}`, kind: "del", text: op.text };
    }
    newLine += 1;
    return { key: `add-${newLine}`, kind: "add", text: op.text };
  });
}

export function LibraryTextDiff({ lines }: { lines: DiffLine[] }) {
  return (
    <pre className="lib-rev-diff mono">
      {lines.map((line) => (
        <div key={line.key} className={`lib-diff-line is-${line.kind}`}>
          <span className="lib-diff-sig">{line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}</span>
          <span>{line.text || " "}</span>
        </div>
      ))}
    </pre>
  );
}
