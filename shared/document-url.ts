/** Validate navigation syntax, not document authority. Chrome decides which
 * schemes it implements. javascript: is execution, not document navigation; use
 * the explicit run_js intent path instead. Keep inline credentials out of URLs. */
export function validateDocumentURL(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value || value.length > 8192 || /[\u0000-\u0020\u007f]/.test(value))
    throw new Error('url must be an absolute URL of at most 8192 characters; encode whitespace.')
  let url: URL
  try { url = new URL(value) } catch { throw new Error('url must be an absolute URL.') }
  if (url.username || url.password) throw new Error('url must not contain inline credentials.')
  if (url.protocol === 'javascript:') throw new Error('javascript: is script execution, not document navigation; use browser_run_js with explicit intent.')
}
