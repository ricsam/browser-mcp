import fs from "node:fs";
import type { BrowserContext, Page } from "playwright-core";

export type TabState = {
  tabId: string;
  ownerSessionId?: string;
  retention: "user" | "temporary" | "retained";
  viewport?: { width: number; height: number };
};
/** CDP target identity survives client reconnects while Chrome remains alive.
 * Persist only ownership/layout metadata, never cookies, URLs or page contents. */
export class BrowserTabState {
  private stored: Record<string, TabState> = {};
  private pages = new WeakMap<Page, Promise<{ targetId: string; state: TabState }>>();
  private suspended = false;
  constructor(
    private context: BrowserContext,
    private filename: string,
  ) {
    if (fs.existsSync(filename)) {
      const value = JSON.parse(fs.readFileSync(filename, "utf8"));
      if (value.version !== 1 || !value.targets || typeof value.targets !== "object") throw new Error("Invalid browser tab state.");
      this.stored = value.targets;
    }
  }
  private save() {
    const tmp = `${this.filename}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, targets: this.stored }), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, this.filename);
  }
  resolve(page: Page) {
    let pending = this.pages.get(page);
    if (!pending) {
      pending = (async () => {
        const cdp = await this.context.newCDPSession(page);
        try {
          const { targetInfo } = await cdp.send("Target.getTargetInfo"),
            targetId = targetInfo.targetId;
          const state = this.stored[targetId] ?? { tabId: crypto.randomUUID(), retention: "user" as const };
          this.stored[targetId] = state;
          this.save();
          return { targetId, state };
        } finally {
          // Not awaited: Chrome holds the detach of a session on a crashed renderer until the
          // tab is reloaded, and every operation waits for this tab's identity.
          void cdp.detach().catch(() => undefined);
        }
      })();
      this.pages.set(page, pending);
    }
    return pending;
  }
  async update(page: Page, patch: Partial<TabState>) {
    const { state } = await this.resolve(page);
    Object.assign(state, patch);
    this.save();
    return state;
  }
  suspend() {
    this.suspended = true;
  }
  async closed(page: Page) {
    const entry = await this.pages.get(page)?.catch(() => undefined);
    if (this.suspended || !this.context.browser()?.isConnected()) return; // Client disconnect is not tab closure.
    if (entry) {
      delete this.stored[entry.targetId];
      this.save();
    }
  }
}
