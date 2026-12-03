/**
 * The sign-in card of a takeover (Threadline !799): a site the user controls asks for a username
 * and password with HTTP Basic or Digest authentication, which Chrome would answer with a prompt of
 * its own, outside the page, that live view cannot show. The card names the site (and the realm, the
 * site's own text), takes the username and password, and sends them once, in the `dialog` input
 * the relay passes to the runtime without keeping or logging it. Cancel shows the site's 401 page.
 * Framework-free, like the rest of the viewer; the viewer decides when it shows (viewer.ts).
 */
import { icon } from "./icons";
import { MAX_SIGN_IN_PASSWORD, MAX_SIGN_IN_USERNAME, type LiveDialog } from "./wire";

export type SignInCardOptions = {
  /** Sign in with these values: the viewer sends them as the `dialog` input. */
  submit(username: string, password: string): void;
  /** Cancel the sign-in: the tab shows the site's 401 page. */
  cancel(): void;
};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
const hostOf = (origin: string | undefined) => {
  try {
    return origin ? new URL(origin).host : undefined;
  } catch {
    return undefined;
  }
};
/** Plain HTTP to a host other than this computer's loopback: Basic sends the password readable on the way. */
const unencrypted = (origin: string | undefined) => {
  try {
    const url = new URL(origin ?? "");
    return url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
};
// Control characters cannot travel in an HTTP header; the relay refuses them too.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export class SignInCard {
  readonly element: HTMLElement;
  private readonly title: HTMLElement;
  private readonly realm: HTMLElement;
  private readonly notes: HTMLElement;
  private readonly problem: HTMLElement;
  private readonly username: HTMLInputElement;
  private readonly password: HTMLInputElement;
  private readonly submitButton: HTMLButtonElement;
  private readonly cancelButton: HTMLButtonElement;
  /** Cancel and Sign in, which stay in view at the card's bottom edge when its fields scroll. */
  private readonly actions: HTMLElement;
  private readonly userField: HTMLElement;
  private readonly passwordField: HTMLElement;
  /** The sign-in shown now (its JSON), to tell a new one, or a new attempt, from a repeated status. */
  private key = "";
  /** Origin and realm of the sign-in shown, whose username a new attempt keeps. */
  private site = "";
  private dialog?: LiveDialog;
  /** The user sent an answer to the attempt shown: wait for the site's answer. */
  private sent = false;
  private sentTimer?: ReturnType<typeof setTimeout>;
  private enabled = false;
  private readonly options: SignInCardOptions;

  constructor(options: SignInCardOptions) {
    this.options = options;
    this.element = element("form", "lv-dialog lv-sign-in");
    this.element.dataset.type = "http_auth";
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-modal", "false");
    this.element.tabIndex = -1;
    this.element.hidden = true;
    (this.element as HTMLFormElement).noValidate = true;
    const head = element("div", "lv-dialog-head");
    const mark = icon("passkey", 18);
    mark.classList.add("lv-dialog-icon");
    this.title = element("strong", "lv-dialog-title");
    this.title.id = `lv-sign-in-${Math.random().toString(36).slice(2)}`;
    this.element.setAttribute("aria-labelledby", this.title.id);
    head.append(mark, this.title);
    // The realm is the site's own text: shown quoted, as data.
    this.realm = element("p", "lv-sign-in-realm");
    this.notes = element("div", "lv-sign-in-notes");
    this.problem = element("p", "lv-sign-in-problem");
    this.problem.setAttribute("role", "alert");
    this.problem.hidden = true;
    const field = (label: string, type: "text" | "password", max: number) => {
      const wrap = element("label", "lv-sign-in-field");
      const input = element("input", "lv-dialog-input");
      input.type = type;
      input.maxLength = max;
      input.required = type === "text";
      // Not for the browser's password manager: these are the site's credentials, not this page's.
      input.autocomplete = "off";
      input.spellcheck = false;
      input.setAttribute("autocapitalize", "off");
      input.setAttribute("autocorrect", "off");
      wrap.append(element("span", "lv-sign-in-label", label), input);
      return { wrap, input };
    };
    const user = field("Username", "text", MAX_SIGN_IN_USERNAME);
    const pass = field("Password", "password", MAX_SIGN_IN_PASSWORD);
    this.username = user.input;
    this.password = pass.input;
    this.userField = user.wrap;
    this.passwordField = pass.wrap;
    this.username.addEventListener("input", () => this.check(false));
    // A field the user moves to stays in view above the buttons (after the browser's own scroll).
    for (const [input, wrap] of [[this.username, user.wrap], [this.password, pass.wrap]] as const)
      input.addEventListener("focus", () => requestAnimationFrame(() => this.reveal(wrap)));
    const actions = element("div", "lv-dialog-actions");
    this.actions = actions;
    this.cancelButton = element("button", "lv-dialog-dismiss", "Cancel");
    this.cancelButton.type = "button";
    this.cancelButton.title = "Cancel the sign-in: the page shows the site's refusal (401)";
    this.cancelButton.addEventListener("click", () => this.answer(false));
    this.submitButton = element("button", "lv-dialog-accept", "Sign in");
    this.submitButton.type = "submit";
    actions.append(this.cancelButton, this.submitButton);
    this.element.addEventListener("submit", (event) => {
      event.preventDefault();
      this.answer(true);
    });
    this.element.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.shiftKey) {
        event.preventDefault();
        this.answer(false);
      }
    });
    this.element.append(head, this.realm, this.notes, this.problem, user.wrap, pass.wrap, actions);
  }

  /**
   * Show `dialog` (an HTTP sign-in of the tab the user controls), or hide the card. `enabled`:
   * the viewer may send input now.
   */
  render(dialog: LiveDialog | undefined, enabled: boolean) {
    this.enabled = enabled;
    if (!dialog) {
      this.element.hidden = true;
      this.key = "";
      this.dialog = undefined;
      this.sent = false;
      clearTimeout(this.sentTimer);
      this.password.value = "";
      return;
    }
    this.element.hidden = false;
    const key = JSON.stringify(dialog);
    const fresh = key !== this.key;
    if (fresh) {
      const site = `${dialog.origin ?? ""}\n${dialog.realm ?? ""}`;
      // A new attempt at the same site keeps the username; another site starts empty.
      if (site !== this.site) this.username.value = "";
      this.site = site;
      this.key = key;
      this.dialog = dialog;
      this.sent = false;
      clearTimeout(this.sentTimer);
      this.password.value = "";
      const host = hostOf(dialog.origin) ?? "this site";
      this.title.textContent = `Sign in to ${host}`;
      this.realm.textContent = dialog.realm ? `The site says: “${dialog.realm}”` : "";
      this.realm.hidden = !dialog.realm;
      const notes: string[] = [];
      if ((dialog.attempt ?? 1) > 1) notes.push("The site did not accept that username and password. Try again, or cancel.");
      if (dialog.frame === "iframe") notes.push(`A frame inside the page asks, for ${host}.`);
      if (dialog.scheme !== "digest" && unencrypted(dialog.origin)) notes.push("This connection is not encrypted: the password is sent readable.");
      this.notes.replaceChildren(...notes.map((text) => element("p", "lv-sign-in-note", text)));
      this.notes.hidden = !notes.length;
      this.problem.hidden = true;
    }
    for (const control of [this.username, this.password, this.submitButton, this.cancelButton]) control.disabled = !enabled || this.sent;
    // Once enabled: a disabled field takes no focus. Keyboard users answer at once; Escape cancels.
    if (fresh && enabled) {
      const [input, wrap] = this.username.value ? [this.password, this.passwordField] : [this.username, this.userField];
      input.focus({ preventScroll: true });
      this.reveal(wrap);
    }
  }

  /**
   * On a small picture (a phone) the card's fields scroll under its buttons, which stay at its
   * bottom edge: bring `wrap` (a label and its field) into view above them, scrolling the card only.
   */
  private reveal(wrap: HTMLElement) {
    if (this.element.hidden) return;
    const box = wrap.getBoundingClientRect();
    const top = this.element.getBoundingClientRect().top + 8;
    const bottom = this.actions.getBoundingClientRect().top - 4;
    if (box.bottom > bottom) this.element.scrollTop += box.bottom - bottom;
    else if (box.top < top) this.element.scrollTop -= top - box.top;
  }

  /** Why the values cannot be sent, or "" (and shows it when `show`). */
  private check(show: boolean): string {
    const username = this.username.value;
    const problem = !username
      ? "Enter the username."
      : CONTROL.test(username) || CONTROL.test(this.password.value)
        ? "The username and password cannot contain control characters."
        : this.dialog?.scheme !== "digest" && username.includes(":")
          ? "A username with a colon cannot be sent with this kind of sign-in (HTTP Basic)."
          : "";
    if (show || !problem) {
      this.problem.textContent = problem;
      this.problem.hidden = !problem;
    }
    return problem;
  }

  private answer(accept: boolean) {
    if (!this.dialog || this.sent) return;
    if (accept && this.check(true)) return;
    this.sent = true;
    if (accept) this.options.submit(this.username.value, this.password.value);
    else this.options.cancel();
    // The password leaves the page with its answer.
    this.password.value = "";
    for (const control of [this.username, this.password, this.submitButton, this.cancelButton]) control.disabled = true;
    // The sign-in closes at once when the browser takes the answer. If it is still the same one
    // a while later, the answer did not arrive: let the user answer again.
    const key = this.key;
    clearTimeout(this.sentTimer);
    this.sentTimer = setTimeout(() => {
      if (this.key !== key || !this.sent) return;
      this.sent = false;
      this.problem.textContent = "The browser did not take the answer. Try again.";
      this.problem.hidden = false;
      this.render(this.dialog, this.enabled);
    }, 8000);
  }
}
