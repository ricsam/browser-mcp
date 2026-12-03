/**
 * Passkey (WebAuthn) prompts. Chrome draws them outside the page, so neither live view nor
 * screenshots show them; while one is pending Chrome drops every mouse, keyboard and wheel
 * event sent to the tab (DevTools input still reports success), and it never ends the
 * request by itself. A reload or navigation ends it, and so does aborting the request.
 *
 * This main-world script runs in every document of a tracked tab before the page's own
 * scripts. It reports requests that can open the prompt (`navigator.credentials.get` or
 * `create` with `publicKey`, except conditional "autofill" requests, which show none) through
 * a DevTools binding, and adds its own abort signal to each request so the runtime can cancel
 * it: the runtime dispatches `cancelEvent` on the window from an isolated world. The binding
 * is removed from the page's global object before page scripts run. A page can still bypass
 * or imitate the report (it runs in the page's own world), so it is advisory: it serves
 * ordinary sign-in pages and never grants anything.
 */
export type PasskeyRequest = "get" | "create";
export type PasskeyReport = { state: "open"; id: number; request: PasskeyRequest } | { state: "closed"; id: number };

/** Most requests one tab may report as pending at once; more are ignored. */
export const MAX_PASSKEY_REQUESTS = 16;

export function passkeyGuardSource(binding: string, cancelEvent: string): string {
  const name = JSON.stringify(binding), cancel = JSON.stringify(cancelEvent);
  return `(() => {
  const report = globalThis[${name}];
  try { delete globalThis[${name}]; } catch {}
  const C = globalThis.CredentialsContainer;
  if (typeof report !== "function" || !C || !C.prototype || typeof AbortController !== "function") return;
  const send = (message) => { try { report(JSON.stringify(message)); } catch {} };
  const pending = new Map();
  let seq = 0;
  addEventListener(${cancel}, () => {
    for (const controller of pending.values()) controller.abort(new DOMException("The passkey prompt was cancelled.", "AbortError"));
  });
  for (const name of ["get", "create"]) {
    const descriptor = Object.getOwnPropertyDescriptor(C.prototype, name);
    const original = descriptor && descriptor.value;
    if (typeof original !== "function") continue;
    const wrapped = { [name](options) {
      if (!options || typeof options !== "object" || !options.publicKey || options.mediation === "conditional") return original.apply(this, arguments);
      const id = ++seq, controller = new AbortController();
      let request;
      try {
        let signal = controller.signal;
        const own = options.signal;
        if (own && typeof AbortSignal.any === "function") signal = AbortSignal.any([own, controller.signal]);
        else if (own) {
          if (own.aborted) controller.abort(own.reason);
          else own.addEventListener("abort", () => controller.abort(own.reason), { once: true });
        }
        // The page's own options, with the combined signal in place of theirs: members on their
        // prototype chain included, and their getters still run on them. A signal property
        // the page made non-configurable cannot be replaced that way; it is shadowed instead.
        const fixed = Object.getOwnPropertyDescriptor(options, "signal");
        request = fixed && !fixed.configurable
          ? Object.create(options, { signal: { value: signal, enumerable: true } })
          : new Proxy(options, { get: (target, key) => (key === "signal" ? signal : Reflect.get(target, key, target)) });
      } catch {
        // Not an AbortSignal: Chrome rejects the request itself, as without this script.
        return original.apply(this, arguments);
      }
      const result = original.call(this, request);
      pending.set(id, controller);
      send({ state: "open", id, request: name });
      const done = () => { if (pending.delete(id)) send({ state: "closed", id }); };
      Promise.resolve(result).then(done, done);
      return result;
    } }[name];
    try { Object.defineProperty(wrapped, "length", { value: original.length }); } catch {}
    Object.defineProperty(C.prototype, name, Object.assign({}, descriptor, { value: wrapped }));
  }
})();`;
}

/** Validate a report from the page (page-controlled JSON). */
export function parsePasskeyReport(payload: string): PasskeyReport | null {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "number" || !Number.isSafeInteger(v.id) || v.id < 1) return null;
  if (v.state === "closed") return { state: "closed", id: v.id };
  if (v.state === "open" && (v.request === "get" || v.request === "create")) return { state: "open", id: v.id, request: v.request };
  return null;
}

/** What tools and observations tell an agent while a passkey prompt is open. */
export const PASSKEY_PROMPT_RECOVERY =
  "Chrome is showing a passkey prompt for this tab. Chrome draws it outside the page, so screenshots and live view don't show it, and it ignores mouse, keyboard and scroll input to the tab until the prompt is completed or cancelled. Only the user can complete it, at the computer that runs this browser (Touch ID or Windows Hello, a security key, or a phone that scans its QR code); Chrome shows it there only while this tab is the active tab of its window (browser_present {mode: \"focus\"} makes it so). Hand the tab to the user with browser_takeover so they can complete or cancel it, or cancel it with browser_handle_dialog {dialogId, decision: \"dismiss\"} when choosing another sign-in method is within the user's authorized task. Reloading or navigating the tab also cancels it.";
