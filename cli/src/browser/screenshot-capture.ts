import type { BrowserContext, CDPSession, Page } from "playwright-core";
import type { ScreenshotState } from "./screenshot-coordinates";
import type { DocumentState } from "./page-state";

/** A rectangle in viewport CSS pixels, or in document CSS pixels for full-page capture. */
export type CaptureRegion =
  | { kind: "viewport"; x: number; y: number; width: number; height: number }
  | { kind: "document"; x: number; y: number; width: number; height: number; fitsViewport: boolean };

/** How Chrome encodes a capture. */
export type CaptureFormat = { format: "png" } | { format: "jpeg"; quality: number };

// Hard bounds for any capture, in CSS pixels, independent of what a page reports.
const MAX_CAPTURE_SIDE = 16_384;
const MAX_CAPTURE_AREA = 8_192 * 8_192;
// window.innerWidth/innerHeight include classic scrollbars; layout metrics exclude
// them. A 17 device-pixel scrollbar is at most 68 CSS pixels at Chrome's minimum
// 25% zoom, so this leaves room for honest viewports and nothing more.
const SCROLLBAR_SLACK = 128;
// A capture abandoned on timeout keeps its session until Chrome finishes it, so
// Chrome restores its own capture emulation (and any viewport override). Bounded.
const ABANDONED_CAPTURE_DETACH_MS = 120_000;

/**
 * A failure decided by the runtime itself (implausible geometry, region bounds,
 * capture timeout), not reported by Chrome. Raw CDP failures are normalized by the
 * caller's guard; these keep their message and classification.
 */
export class ObservationError extends Error {}

/** Settles raw CDP work early (for example when the tab crashes) and normalizes its errors. */
export type RawGuard = <T>(work: () => Promise<T>) => Promise<T>;

/** Private isolated world for observation geometry and document state. */
const OBSERVATION_WORLD = "r5d-observation";

/**
 * Evaluate a side-effect-free expression in a private isolated world of the main
 * frame, the way Playwright's screenshots measure the viewport. Page scripts share
 * the DOM but cannot replace this world's globals or getters (innerWidth = 50000,
 * a global var innerHeight, a redefined document.readyState). Chrome reuses the
 * named world for the session, so repeated calls do not accumulate worlds.
 * Exceptions are reported without page-derived text.
 */
export async function evaluateIsolated(cdp: CDPSession, expression: string, awaitPromise = false): Promise<unknown> {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: OBSERVATION_WORLD });
  const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
    expression,
    contextId: executionContextId,
    returnByValue: true,
    awaitPromise,
    silent: true,
  });
  if (exceptionDetails) throw new ObservationError("Isolated observation read failed.");
  return result.value;
}

/** Resolves once pending web fonts load, or after waitMs; never rejects in the page. */
export const fontsReadyExpression = (waitMs: number) =>
  `document.fonts && document.fonts.status === "loading" ? Promise.race([document.fonts.ready, new Promise((resolve) => setTimeout(resolve, ${waitMs}))]).then(() => undefined) : undefined`;

export const DOCUMENT_STATE_EXPRESSION = `({ readyState: document.readyState, visibilityState: document.visibilityState })`;

const VIEWPORT_EXPRESSION = `({ url: location.href, scrollX, scrollY, width: innerWidth, height: innerHeight, dpr: devicePixelRatio, readyState: document.readyState, visibilityState: document.visibilityState })`;

// Match Playwright's full-page bounds, which exclude scrollbar gutters.
const DOCUMENT_SIZE_EXPRESSION = `({
  docWidth: Math.max(document.documentElement.scrollWidth, document.documentElement.offsetWidth, document.documentElement.clientWidth,
    document.body ? document.body.scrollWidth : 0, document.body ? document.body.offsetWidth : 0, document.body ? document.body.clientWidth : 0),
  docHeight: Math.max(document.documentElement.scrollHeight, document.documentElement.offsetHeight, document.documentElement.clientHeight,
    document.body ? document.body.scrollHeight : 0, document.body ? document.body.offsetHeight : 0, document.body ? document.body.clientHeight : 0),
})`;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Viewport geometry and document state from the isolated world; throws if implausible. */
export async function readViewportGeometry(cdp: CDPSession): Promise<{ state: ScreenshotState; document: DocumentState }> {
  const v = (await evaluateIsolated(cdp, VIEWPORT_EXPRESSION)) as Record<string, unknown> | null;
  if (
    !v ||
    typeof v.url !== "string" ||
    ![v.scrollX, v.scrollY, v.width, v.height, v.dpr].every(finite) ||
    !((v.width as number) > 0 && (v.height as number) > 0 && (v.dpr as number) > 0)
  )
    throw new ObservationError("Viewport geometry is unavailable.");
  // Key order matters: screenshot coordinates compare serialized states.
  const state = { url: v.url, scrollX: v.scrollX as number, scrollY: v.scrollY as number, width: v.width as number, height: v.height as number, dpr: v.dpr as number };
  return { state, document: { readyState: v.readyState, visibilityState: v.visibilityState } };
}

/** Full document size in CSS pixels from the isolated world. */
export async function readDocumentSize(cdp: CDPSession): Promise<{ docWidth: number; docHeight: number }> {
  const v = (await evaluateIsolated(cdp, DOCUMENT_SIZE_EXPRESSION)) as Record<string, unknown> | null;
  if (!v || !finite(v.docWidth) || !finite(v.docHeight) || v.docWidth <= 0 || v.docHeight <= 0) throw new ObservationError("Document size is unavailable.");
  return { docWidth: v.docWidth, docHeight: v.docHeight };
}

function checkRegion(region: CaptureRegion, layout: { clientWidth: number; clientHeight: number }) {
  const { x, y, width, height } = region;
  if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width <= 0 || height <= 0)
    throw new ObservationError("Invalid screenshot region.");
  if (width > MAX_CAPTURE_SIDE || height > MAX_CAPTURE_SIDE || width * height > MAX_CAPTURE_AREA)
    throw new ObservationError("The screenshot region is too large to capture.");
  // Regions come from trusted geometry; this is a second, independent bound.
  if (region.kind === "viewport" && (x + width > layout.clientWidth + SCROLLBAR_SLACK || y + height > layout.clientHeight + SCROLLBAR_SLACK))
    throw new ObservationError("The screenshot region exceeds the current viewport. Take a new screenshot.");
}

/**
 * Delivered pixels per CSS pixel for a width×height CSS region, so that its
 * longer side is at most maxEdge pixels; 1 when it already fits. Chrome rounds
 * the scaled size to the nearest pixel, so the longer side is then exactly maxEdge.
 */
export function deliveryScale(width: number, height: number, maxEdge: number): number {
  return Math.min(1, maxEdge / Math.max(width, height));
}

/**
 * Delivered pixels per CSS pixel: a number (1 for CSS pixels, less to scale
 * down), or full resolution (Threadline !735): the tab's own device pixels per
 * CSS pixel, scaled down only so that the longer side fits maxEdge.
 */
export type CaptureScale = number | { device: true; maxEdge: number };

/** Pixel size from a PNG IHDR or JPEG SOF header; undefined when the bytes are not that format. */
export function imageSize(bytes: Buffer, format: CaptureFormat["format"]): { width: number; height: number } | undefined {
  if (format === "png") {
    if (bytes.length < 24 || bytes.readUInt32BE(0) !== 0x89504e47 || bytes.toString("latin1", 12, 16) !== "IHDR") return undefined;
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    const marker = bytes[offset + 1]!;
    // 0xFF fill bytes may precede a marker.
    if (marker === 0xff) { offset++; continue; }
    // Start of frame (baseline, progressive, ...), not DHT (C4), JPG (C8) or DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 9 > bytes.length) return undefined;
      return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
    }
    // Image data before a frame header, or a marker without a length.
    if (marker === 0xda || marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) return undefined;
    offset += 2 + bytes.readUInt16BE(offset + 2);
  }
  return undefined;
}

/**
 * Capture a region with one bounded Page.captureScreenshot on a short-lived
 * session, at output.scale delivered pixels per CSS pixel (1: CSS pixels,
 * independent of devicePixelRatio; device: the tab's device pixels, at most
 * maxEdge on the longer side); Chrome renders the scaled image itself. The
 * clip arithmetic matches Playwright 1.63's Chromium screenshots with scale
 * "css", times output.scale, but nothing runs in the page after Chrome's
 * capture: Playwright's post-capture cleanup evaluation waits for the renderer
 * main thread, so a long task starting right after capture delivered an older
 * frame seconds later (Threadline !554). capturedAt is when Chrome returned the
 * pixels; width and height are the delivered image's, read from its header;
 * scale is the one used and deviceScaleFactor the tab's device pixels per CSS
 * pixel. guard settles the capture when the tab crashes or closes.
 */
export async function captureScreenshot(
  context: BrowserContext,
  page: Page,
  region: CaptureRegion,
  output: CaptureFormat & { scale: CaptureScale },
  timeoutMs: number,
  guard: RawGuard = (work) => work(),
): Promise<{ bytes: Buffer; capturedAt: number; width: number; height: number; scale: number; deviceScaleFactor: number }> {
  const requested = output.scale;
  if (typeof requested === "number" ? !Number.isFinite(requested) || requested <= 0 : !Number.isFinite(requested.maxEdge) || requested.maxEdge < 1)
    throw new ObservationError("Invalid screenshot scale.");
  const session: Promise<CDPSession> = context.newCDPSession(page);
  const work = session.then(async (cdp) => {
    const { visualViewport, cssLayoutViewport, contentSize, cssContentSize } = await cdp.send("Page.getLayoutMetrics");
    checkRegion(region, cssLayoutViewport);
    const ratio = contentSize.width / cssContentSize.width;
    const deviceScaleFactor = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
    const scale = typeof requested === "number" ? requested : Math.min(deviceScaleFactor, requested.maxEdge / Math.max(region.width, region.height));
    // Never more pixels than the tab renders: CSS pixels, or its device pixels when there are more.
    if (!Number.isFinite(scale) || scale <= 0 || scale > Math.max(1, deviceScaleFactor) * (1 + 1e-9)) throw new ObservationError("Invalid screenshot scale.");
    const clip =
      region.kind === "document"
        ? { x: region.x, y: region.y, width: region.width, height: region.height, scale: scale / deviceScaleFactor }
        : {
            x: visualViewport.pageX + region.x,
            y: visualViewport.pageY + region.y,
            width: Math.floor(region.width / visualViewport.scale + 1e-3),
            height: Math.floor(region.height / visualViewport.scale + 1e-3),
            scale: (scale * visualViewport.scale) / deviceScaleFactor,
          };
    const { data } = await cdp.send("Page.captureScreenshot", {
      format: output.format,
      ...(output.format === "jpeg" ? { quality: output.quality } : {}),
      clip,
      captureBeyondViewport: region.kind === "document" && !region.fitsViewport,
    });
    const capturedAt = Date.now();
    const bytes = Buffer.from(data, "base64");
    const size = imageSize(bytes, output.format);
    if (!size || size.width <= 0 || size.height <= 0) throw new ObservationError("The captured image could not be read.");
    return { bytes, capturedAt, ...size, scale, deviceScaleFactor };
  });
  const settled = work.then(
    () => undefined,
    () => undefined,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await guard(() =>
      Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ObservationError(`Timeout ${timeoutMs}ms exceeded while capturing the screenshot.`)), timeoutMs);
        }),
      ]),
    );
  } finally {
    clearTimeout(timer);
    // Detach once Chrome has finished the capture (immediately unless it timed
    // out): detaching mid-capture skips Chrome's restoration of its capture
    // emulation and can clear a viewport override. Never delays the result.
    let bound: ReturnType<typeof setTimeout> | undefined;
    void Promise.race([settled, new Promise<void>((resolve) => { bound = setTimeout(resolve, ABANDONED_CAPTURE_DETACH_MS); bound.unref?.(); })])
      .then(() => {
        clearTimeout(bound);
        return session;
      })
      .then((cdp) => cdp.detach())
      .catch(() => undefined);
  }
}
