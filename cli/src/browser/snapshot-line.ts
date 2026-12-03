/** One line rendered by the pinned Playwright ARIA adapter, decoded:
 *  `- role "name" [state=value] [ref=e1] [cursor=pointer] [focusable] [box=x,y,w,h]: "text"`.
 * Names and text are JSON strings, so they can hold anything, ref-like text and
 * ": " included: neither a substring search nor the first ": " finds a ref. */
export type SnapshotLineParts = {
  /** Everything before the text value, as used for query rows. */
  key: string;
  role: string;
  name?: string;
  /** Bracketed attributes after the name, without brackets (`level=2`, `ref=e5`, `focusable`). */
  attributes: string[];
  ref?: string;
  /** The JSON-quoted text or value after the key, when there is one. */
  text?: string;
};

const REF = /^ref=((?:f\d+)?e\d+)$/;

/** Length of the JSON string literal at `start` (which holds `"`), or 0 when it is not one. */
function jsonStringLength(value: string, start: number): number {
  for (let index = start + 1; index < value.length; index++) {
    if (value[index] === "\\") index++;
    else if (value[index] === '"') return index - start + 1;
  }
  return 0;
}

export function snapshotLineParts(line: string): SnapshotLineParts {
  const value = line.trimStart().replace(/^- /, "");
  // Keys quoted as YAML scalars (Playwright's text renderer) carry no text value.
  if (value.startsWith("'")) {
    const key = /^'((?:[^']|'')*)'/.exec(value)?.[1]?.replaceAll("''", "'") ?? "";
    return { ...snapshotLineParts(key), key };
  }
  let index = /^[^\s:"[]*/.exec(value)![0].length;
  const role = value.slice(0, index);
  let name: string | undefined;
  if (value[index] === " " && value[index + 1] === '"') {
    const length = jsonStringLength(value, index + 1);
    if (length) {
      try {
        name = JSON.parse(value.slice(index + 1, index + 1 + length)) as string;
        index += 1 + length;
      } catch {
        // Not a JSON name: leave the rest to the attribute scan below.
      }
    }
  }
  const attributes: string[] = [];
  for (let match: RegExpExecArray | null; (match = /^ \[([^\]]*)\]/.exec(value.slice(index))); index += match[0].length)
    attributes.push(match[1]!);
  const key = value.slice(0, index);
  const rest = value.slice(index);
  const text = rest.startsWith(": ") ? rest.slice(2) : undefined;
  const ref = attributes.map((attribute) => REF.exec(attribute)?.[1]).find(Boolean);
  return { key, role, ...(name === undefined ? {} : { name }), attributes, ...(ref ? { ref } : {}), ...(text === undefined ? {} : { text }) };
}

/** Decode the key of a line rendered by the pinned Playwright ARIA adapter. */
export function snapshotLine(line: string): { key: string; ref?: string; role: string } {
  const { key, ref, role } = snapshotLineParts(line);
  return { key, ref, role };
}

/** A rendered line's box: the last attribute of its key, where the renderer puts it. */
const BOX = / \[box=(-?\d+),(-?\d+),(-?\d+),(-?\d+)\]$/;

/**
 * A rendered outline line with its box moved by `origin`, where its frame's viewport is in the
 * page's viewport (!835), or without its box when `origin` is null. The box is found as the key's
 * last attribute, never inside a name or text (JSON strings); a line without one is unchanged.
 */
export function moveLineBox(line: string, origin: { x: number; y: number } | null): string {
  const indent = line.length - line.trimStart().length;
  if (!line.startsWith("- ", indent)) return line;
  const { key } = snapshotLineParts(line);
  const box = BOX.exec(key);
  if (!box) return line;
  const start = indent + 2 + box.index;
  const moved = origin ? ` [box=${Math.round(Number(box[1]) + origin.x)},${Math.round(Number(box[2]) + origin.y)},${box[3]},${box[4]}]` : "";
  return line.slice(0, start) + moved + line.slice(indent + 2 + key.length);
}
