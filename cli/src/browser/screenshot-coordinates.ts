import { MAX_IMAGE_DIMENSION } from "../../../shared/protocol";
import { RuntimeFault } from "../runtime/failures";

export type ScreenshotState = { url: string; scrollX: number; scrollY: number; width: number; height: number; dpr: number };
/**
 * A delivered screenshot and the region it shows. originX/originY and
 * cssWidth/cssHeight are the captured rectangle in document CSS pixels;
 * width/height are the delivered image's pixels, fewer than the CSS size when
 * the capture was scaled down to fit the delivery bound.
 */
export type ScreenshotTransform = {
  id: string;
  state: ScreenshotState;
  width: number;
  height: number;
  cssWidth: number;
  cssHeight: number;
  originX: number;
  originY: number;
};

// Refusals happen before dispatch; their texts are constant (failures.ts).
const RETRY = "Nothing was dispatched; send the corrected call with a fresh idempotency key if you set one.";
const STALE_RECOVERY = `Take a new browser_screenshot and pass its screenshotId, or use a semantic ref from browser_read_page. ${RETRY}`;

/** The screenshotId is not the tab's current screenshot. */
export const staleScreenshot = () => new RuntimeFault("screenshot_stale", STALE_RECOVERY, true);

/**
 * Map a point in a delivered image to viewport CSS pixels. `delivered` is the
 * size of the image the point refers to: the transform's own size for a
 * screenshotId.
 */
export function screenshotPoint(
  transform: ScreenshotTransform,
  current: ScreenshotState,
  delivered: { width: number; height: number },
  point: { x: number; y: number },
) {
  if (JSON.stringify(transform.state) !== JSON.stringify(current)) throw staleScreenshot();
  if (![delivered.width, delivered.height].every((n) => Number.isInteger(n) && n > 0 && n <= MAX_IMAGE_DIMENSION))
    throw new RuntimeFault("screenshot_size_invalid", `Pass the exact screenshotId returned by browser_screenshot. ${RETRY}`, true);
  if (![point.x, point.y].every(Number.isFinite) || point.x < 0 || point.y < 0 || point.x >= delivered.width || point.y >= delivered.height)
    throw new RuntimeFault(
      "screenshot_point_outside",
      `Use a point inside the image, in its pixels: x below the width and y below the height that browser_screenshot reported. ${RETRY}`,
      true,
    );
  const x = transform.originX + (point.x * transform.cssWidth) / delivered.width - current.scrollX;
  const y = transform.originY + (point.y * transform.cssHeight) / delivered.height - current.scrollY;
  if (x < 0 || y < 0 || x >= current.width || y >= current.height)
    throw new RuntimeFault(
      "screenshot_target_outside_viewport",
      `Scroll to the target and take a new screenshot, or use a semantic ref from browser_read_page. ${RETRY}`,
      true,
    );
  return { x, y };
}
