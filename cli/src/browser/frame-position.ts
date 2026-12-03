import { createRequire } from "node:module";
import type { Page } from "playwright-core";

/**
 * Where Playwright places a cross-site frame's elements (!837).
 *
 * A cross-site (out-of-process) frame reports the quads and boxes of its elements from its own
 * viewport, which starts at its iframe's content box. Playwright 1.63's Chromium code adds the
 * iframe element's border box to them instead (FrameSession._framePosition), so every point and
 * box of such a frame's elements is off up and to the left by the iframe's border and padding,
 * once for each cross-site frame on the way. Its clicks and hovers, form_input checked, drags by
 * ref and the boxes of element screenshots miss by that much, and its own check of what a pointer
 * hits there looks at the wrong point: with a padded iframe a click misses a small button and
 * waits out its time. Playwright's WebKit and Firefox code adds the iframe's border and padding.
 *
 * This module wraps the Chromium method once per process, for playwright-core 1.63.0 only: the
 * position Playwright computes, plus the offset of the iframe's content box from its border box,
 * as Chrome reports the iframe's box model (DOM.getFrameOwner and DOM.getBoxModel on the parent
 * frame's session, as Playwright's own getFrameElement finds the iframe). Another Playwright
 * version, an unexpected shape, an iframe that a transform turns, or a read that fails keeps
 * Playwright's position, as before. Same-process frames are mapped by Chrome and are not touched.
 */

const requirePlaywright = createRequire(import.meta.url);
const SUPPORTED_PLAYWRIGHT_VERSION = "1.63.0";
/** Marks the wrapped prototype, also across copies of this module. */
const WRAPPED = Symbol.for("browser-mcp.cross-site-frame-position");

type Position = { x: number; y: number; width?: number; height?: number } | null;
type CRSession = { send(method: string, params?: Record<string, unknown>): Promise<any> };
type ServerFrame = { _id: string; parentFrame(): ServerFrame | null };
type FrameSession = {
  _targetId: string;
  _crPage: { _sessionForFrame(frame: ServerFrame): { _client: CRSession } };
  _page: { frameManager: { frame(id: string): ServerFrame | null } };
  _framePosition(): Promise<Position>;
};
type Prototype = { _framePosition?: (this: FrameSession) => Promise<Position>; [WRAPPED]?: true };

/**
 * The offset of an iframe's content box from its border box (its border and padding), from the
 * quads of Chrome's box model; undefined for a box that a transform turns, or an odd one.
 */
function contentOffset(model: { border?: unknown; content?: unknown } | undefined): { x: number; y: number } | undefined {
  const border = model?.border, content = model?.content;
  const quad = (value: unknown): value is number[] => Array.isArray(value) && value.length === 8 && value.every((n) => typeof n === "number" && Number.isFinite(n));
  if (!quad(border) || !quad(content)) return undefined;
  // Clockwise from the top left: an untransformed box keeps its left and right x and its top and bottom y.
  const upright = (q: number[]) => q[0] === q[6] && q[2] === q[4] && q[1] === q[3] && q[5] === q[7];
  if (!upright(border) || !upright(content)) return undefined;
  const x = content[0]! - border[0]!,
    y = content[1]! - border[1]!;
  return x >= 0 && y >= 0 ? { x, y } : undefined;
}

/** The position Playwright computed for a frame session, moved to its iframe's content box. */
async function contentBoxPosition(session: FrameSession, position: Position): Promise<Position> {
  if (!position) return position;
  try {
    const frame = session._page.frameManager.frame(session._targetId);
    const parent = frame?.parentFrame();
    // The page's main frame sits at 0, 0.
    if (!frame || !parent) return position;
    const { _client: client } = session._crPage._sessionForFrame(parent);
    const { backendNodeId } = await client.send("DOM.getFrameOwner", { frameId: frame._id });
    const { model } = await client.send("DOM.getBoxModel", { backendNodeId });
    const offset = contentOffset(model);
    return offset ? { ...position, x: position.x + offset.x, y: position.y + offset.y } : position;
  } catch {
    return position;
  }
}

/** Correct Playwright's positions of cross-site frames, once per process; `page` is any page the runtime drives. */
export function correctCrossSiteFramePositions(page: Page): void {
  try {
    if (requirePlaywright("playwright-core/package.json").version !== SUPPORTED_PLAYWRIGHT_VERSION) return;
    const connection = (page as unknown as { _connection?: { toImpl?: (value: unknown) => unknown } })._connection;
    const server = typeof connection?.toImpl === "function" ? (connection.toImpl(page) as { delegate?: { _mainFrameSession?: unknown } }) : undefined;
    const session = server?.delegate?._mainFrameSession as FrameSession | undefined;
    if (!session || typeof session._targetId !== "string" || typeof session._crPage?._sessionForFrame !== "function" || typeof session._page?.frameManager?.frame !== "function")
      return;
    const prototype = Object.getPrototypeOf(session) as Prototype;
    const original = prototype._framePosition;
    if (prototype[WRAPPED] || typeof original !== "function" || original.length !== 0) return;
    prototype._framePosition = async function (this: FrameSession) {
      return await contentBoxPosition(this, await original.call(this));
    };
    prototype[WRAPPED] = true;
  } catch {
    // Playwright's own positions, as before.
  }
}
