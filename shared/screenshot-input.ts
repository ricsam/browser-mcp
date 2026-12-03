/**
 * browser_screenshot's element target and delivery arguments (Threadline !735). The server checks
 * them before admission and the runtime again before it captures. No browser or Node imports.
 */
import { REF_FORMAT_PROBLEM, REF_PATTERN } from './browser-refs'

export const SCREENSHOT_DELIVERIES = ['image', 'file', 'both'] as const
export type ScreenshotDelivery = (typeof SCREENSHOT_DELIVERIES)[number]

/** Where the capture goes: an image in the result (default), a file behind a link, or both. */
export const screenshotDelivery = (input: Readonly<Record<string, unknown>>): ScreenshotDelivery =>
  input.deliver === 'file' || input.deliver === 'both' ? input.deliver : 'image'

/**
 * Arguments that need a runtime with screenshot-delivery.v1. An older runtime ignores them and
 * would capture the viewport as an image instead of the element or file that was asked for.
 */
export const usesScreenshotDelivery = (input: Readonly<Record<string, unknown>>) =>
  input.ref !== undefined || input.selector !== undefined || screenshotDelivery(input) !== 'image'

/** The problem with these arguments, or undefined. Optional nulls must already be normalized away. */
export function screenshotInputProblem(input: Readonly<Record<string, unknown>>): string | undefined {
  const targets = ['ref', 'selector', 'crop'].filter(key => input[key] !== undefined)
  if (input.fullPage === true) targets.push('fullPage')
  if (targets.length > 1) return `browser_screenshot captures one of ref, selector, crop or fullPage; omit all but one of ${targets.join(', ')}.`
  // Outline refs and DOM-backed refs (d12, f1d3) alike, as for every ref-taking tool (!734).
  if (input.ref !== undefined && (typeof input.ref !== 'string' || !REF_PATTERN.test(input.ref))) return REF_FORMAT_PROBLEM
  if (input.selector !== undefined && (typeof input.selector !== 'string' || !input.selector.trim() || input.selector.length > 2000))
    return 'selector must be a nonempty selector of at most 2000 characters.'
  if (input.deliver !== undefined && !(SCREENSHOT_DELIVERIES as readonly unknown[]).includes(input.deliver)) return 'deliver must be "image", "file" or "both".'
  return undefined
}
