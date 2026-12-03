import { createRequire } from 'node:module'
import type { Frame } from 'playwright-core'

/**
 * A frame's new documents, told apart from its same-document navigations (!832).
 *
 * Playwright reports both as framenavigated: a page's history.pushState, replaceState or fragment
 * change looks like a load, although the document, its file inputs and the page's File objects
 * stay. Its client keeps the difference on each frame's internal 'navigated' event, which carries
 * `newDocument` only when a new document committed (a load, a reload, a restore from the
 * back/forward cache) and `error` for a navigation that did not commit. The event comes just
 * before the page's framenavigated for the same commit, for every frame, cross-site ones included.
 * It is internal, so it is used only with the Playwright version it was checked with; with any
 * other, every navigation counts as a new document, as before.
 */

const requirePlaywright = createRequire(import.meta.url)
const SUPPORTED_PLAYWRIGHT_VERSION = '1.63.0'

type NavigatedEvent = { error?: unknown; newDocument?: unknown } | undefined
type FrameEvents = { on(event: 'navigated', listener: (event: NavigatedEvent) => void): unknown }

let supported: boolean | undefined
function playwrightSupported(): boolean {
  if (supported === undefined) {
    try {
      supported = requirePlaywright('playwright-core/package.json').version === SUPPORTED_PLAYWRIGHT_VERSION
    } catch {
      supported = false
    }
  }
  return supported
}

/**
 * Calls `onNewDocument` for each new document that `frame` commits from now on, before the page's
 * framenavigated for it. Returns false, following nothing, when the frame's navigations cannot be
 * told apart.
 */
export function followNewDocuments(frame: Frame, onNewDocument: () => void): boolean {
  if (!playwrightSupported()) return false
  const events = (frame as unknown as { _eventEmitter?: Partial<FrameEvents> })._eventEmitter
  if (typeof events?.on !== 'function') return false
  events.on('navigated', (event) => {
    if (event && !event.error && event.newDocument) onNewDocument()
  })
  return true
}
