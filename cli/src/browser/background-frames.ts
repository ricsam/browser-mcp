import type { CDPSession, Page } from "playwright-core";

/** How long attaching a session and starting its screencast may take before the work goes ahead without it. Both take milliseconds. */
const SETUP_MS = 1_000;

/**
 * A screencast that only draws: Chrome copies the tab's frames at 16 pixels and never encodes or
 * sends one, since its frame counter never reaches everyNthFrame (PageHandler::OnFrameFromVideoConsumer).
 */
const DRAW_ONLY = { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16, everyNthFrame: 2_147_483_647 } as const;

/**
 * Run a pointer action, a wait or a screenshot while the tab's frames are drawn, so that a tab nobody
 * sees answers as fast as a tab in front (!790, !795).
 *
 * Every tab the runtime drives renders as if it were in front: Playwright's session emulates focus,
 * which Chrome counts as a visible capture of the tab. But no display draws a tab behind another tab
 * or in a minimized window, and once a tab has submitted more than three frames that nothing drew,
 * Chrome's compositor sends it one animation frame a second (viz's ThrottleUndrawnFrames). Each step
 * that waits for a frame then waits up to a second: Playwright's check that the element holds still,
 * the pointer move, which Chrome delivers with the next frame, a scroll, a screenshot's capture, and
 * what a page finishes in animation frames, such as a CSS transition that a wait waits for. A click
 * took one to two seconds there, a hover three, a drag's ten moves ten, an element screenshot four.
 *
 * A screencast copies the frames the tab produces, which counts as drawing them, so the tab gets
 * frames at the display's rate for as long as the work runs. It runs on a session of its own and
 * stops with the work. The page sees no change of visibility or focus, the tab stays where it is,
 * and nothing comes to the front or shows that it is captured. If the screencast cannot start in
 * time, the work runs as it did before.
 */
export async function withFramesDrawn<T>(page: Page, work: () => Promise<T>): Promise<T> {
  const stop = await drawFrames(page);
  try {
    return await work();
  } finally {
    stop();
  }
}

/** Start drawing the tab's frames and return what stops it. Never fails: the work goes ahead either way. */
async function drawFrames(page: Page): Promise<() => void> {
  let session: CDPSession | undefined;
  let stopped = false;
  // Not awaited: Chrome stops a screencast at once, and holds only the detach of a session whose renderer crashed.
  const stop = () => {
    stopped = true;
    const cdp = session;
    session = undefined;
    if (cdp)
      void cdp
        .send("Page.stopScreencast")
        .catch(() => undefined)
        .finally(() => void cdp.detach().catch(() => undefined));
  };
  const started = (async () => {
    const cdp = await page.context().newCDPSession(page);
    session = cdp;
    // Work that ended before the session attached stops it now.
    if (stopped) return stop();
    await cdp.send("Page.startScreencast", DRAW_ONLY);
  })().catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([started, new Promise<void>((resolve) => (timer = setTimeout(resolve, SETUP_MS)))]);
  clearTimeout(timer);
  return stop;
}
