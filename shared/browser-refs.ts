/**
 * Element refs, shared by the server's preflight and the native runtime (!734).
 *
 * Playwright's ARIA outline gives each element it represents a ref: `e12` in a
 * frame without a Playwright sequence number, `f1e3` in one with it (child
 * frames, and a main frame once it navigated to a new document). A visible
 * read_page query match that the outline does not represent, such as a text
 * span inside a table cell, gets a DOM-backed ref of the same shape with `d`
 * instead of `e`: `d12`, `f1d3`. It never collides with Playwright's refs.
 *
 * Both kinds name an element of the document they were read from. They work
 * with every ref-taking tool, stay valid across later reads while the element
 * stays in the page, and become stale (`ref_stale`) once it is removed or
 * replaced, or its frame navigates.
 */
export const REF_PATTERN = /^(f\d+)?[ed]\d+$/
const DOM_REF = /^(?:f(\d+))?d\d+$/

/** A DOM-backed ref (`d12`, `f1d3`), as opposed to a Playwright ARIA ref (`e12`, `f1e3`). */
export const isDomRef = (ref: string): boolean => DOM_REF.test(ref)

/** Constant guidance for a malformed ref. */
export const REF_FORMAT_PROBLEM = 'ref must look like "e12", "f1e3", "d4" or "f1d5", exactly as printed by browser_read_page ([ref=e12]).'

/**
 * Playwright resolves `aria-ref=f1e3` in the frame with sequence number 1, but
 * only for its own `f<n>e<n>` shape. The masked capture therefore registers,
 * in each numbered frame that holds DOM-backed refs, this entry for the
 * frame's root element (Playwright numbers its refs from e1, so `e0` is never
 * one of them). A numbered DOM-backed ref is looked up from that entry, which
 * makes Playwright resolve it in its own frame.
 */
export const DOM_REF_FRAME_ROOT = 'e0'

/** The Playwright selector that resolves a ref in its own frame. */
export function refSelector(ref: string): string {
  const frame = DOM_REF.exec(ref)?.[1]
  return frame ? `aria-ref=f${frame}${DOM_REF_FRAME_ROOT} >> aria-ref=${ref}` : `aria-ref=${ref}`
}

/** Actions that accept `target`, a locator resolved to one visible element when the action runs (!734). */
export const TARGET_ACTIONS: ReadonlySet<string> = new Set(['mouse_click', 'hover', 'form_input', 'scroll', 'edit_text', 'select_text'])

/**
 * Whether a call needs a runtime that resolves action targets and DOM-backed
 * refs (`action-targets.v1`). An older runtime ignores `target`, so its click
 * could land at the last pointer position, and refuses DOM-backed refs only
 * after admission.
 */
export function needsActionTargets(action: string, input: Readonly<Record<string, unknown>>): boolean {
  if (action === 'batch')
    return Array.isArray(input.steps) && input.steps.some(step => !!step && typeof step === 'object' && typeof step.action === 'string' && step.input && typeof step.input === 'object' && needsActionTargets(step.action, step.input))
  if (TARGET_ACTIONS.has(action) && input.target != null) return true
  const nested = (value: unknown, key = 'ref') => (value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined)
  return [input.ref, input.sourceRef, input.targetRef, nested(input.target), nested(input.scope), nested(input.query), nested(nested(input.expect, 'target'))]
    .some(ref => typeof ref === 'string' && isDomRef(ref))
}
