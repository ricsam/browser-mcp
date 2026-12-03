/**
 * Icons and icon buttons for the live viewer (dashboard Watch page and MCP App).
 * Framework-free and built with DOM APIs only, so they work under the MCP App's CSP.
 * Every button keeps a text label: shown when there is room, otherwise it is the
 * accessible name and tooltip.
 */
type Shape = ["path", string] | ["rect", number, number, number, number, number] | ["circle", number, number, number];

const ICONS = {
  back: [["path", "M19 12H5m6-6-6 6 6 6"]],
  forward: [["path", "M5 12h14m-6-6 6 6-6 6"]],
  reload: [["path", "M20 7a9 9 0 1 0 1 8M20 3v5h-5"]],
  pointer: [["path", "M5 3.5 18.5 9l-5.7 2.2-2.3 5.8Z"], ["path", "m12.8 11.2 5.7 5.7"]],
  giveBack: [["path", "M9 14 4 9l5-5"], ["path", "M4 9h11a5 5 0 0 1 0 10h-3"]],
  fullscreen: [["path", "M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"]],
  exitFullscreen: [["path", "M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"]],
  popOut: [["rect", 3, 5, 18, 14, 2], ["rect", 12, 12, 7, 5, 1]],
  external: [["path", "M14 3h7v7m0-7L10 14M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5"]],
  stop: [["rect", 6, 6, 12, 12, 2]],
  passkey: [["circle", 8, 8, 5], ["path", "m12 12 9 9m-4-4 3-3m-6 0 3-3"]],
  /** The mouse pointer itself (pointer mode, and where it points); its tip is at (5, 3). */
  cursor: [["path", "M5 3v15.2l4.3-4 3 6.8 2.8-1.2-3-6.7H18Z"]],
  close: [["path", "M18 6 6 18M6 6l12 12"]],
  zoomOut: [["circle", 11, 11, 7], ["path", "m20 20-4.2-4.2M8 11h6"]],
  /** A phone: Fit lays the tab out at this screen's size. */
  fit: [["rect", 7, 2, 10, 20, 2], ["path", "M11 18h2"]],
} satisfies Record<string, Shape[]>;
export type IconName = keyof typeof ICONS;

const SVG = "http://www.w3.org/2000/svg";

export function icon(name: IconName, size = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  for (const [key, value] of Object.entries({
    width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false",
  })) svg.setAttribute(key, String(value));
  svg.classList.add("lv-icon");
  for (const shape of ICONS[name] as Shape[]) {
    const node = document.createElementNS(SVG, shape[0]);
    if (shape[0] === "path") node.setAttribute("d", shape[1]);
    else if (shape[0] === "rect") {
      const [, x, y, width, height, rx] = shape;
      for (const [key, value] of Object.entries({ x, y, width, height, rx })) node.setAttribute(key, String(value));
    } else {
      const [, cx, cy, r] = shape;
      for (const [key, value] of Object.entries({ cx, cy, r })) node.setAttribute(key, String(value));
    }
    svg.append(node);
  }
  return svg;
}

/**
 * A button with an icon and a label. `title` adds detail to the tooltip; the label is
 * the accessible name. Narrow viewers hide the label of `.lv-btn` buttons unless they
 * are marked `lv-keep-label` (see viewer.css).
 */
export function iconButton(className: string, name: IconName, label: string, title?: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `lv-btn ${className}`.trim();
  button.dataset.icon = name;
  const text = document.createElement("span");
  text.className = "lv-label";
  button.append(icon(name), text);
  setButton(button, { label, title });
  return button;
}

/** Change an icon button's label, tooltip and (optionally) icon. */
export function setButton(button: HTMLButtonElement, { label, title, icon: name }: { label: string; title?: string; icon?: IconName }) {
  const text = button.querySelector(".lv-label");
  if (text && text.textContent !== label) text.textContent = label;
  button.setAttribute("aria-label", label);
  button.title = title ? `${label}: ${title}` : label;
  if (name && button.dataset.icon !== name) {
    button.dataset.icon = name;
    button.querySelector("svg")?.replaceWith(icon(name));
  }
}
