import type { BrowserContext, CDPSession, Page } from "playwright-core";

/** Correlate Page events with CDP identity, never event ordering or URL. */
export async function openBackgroundTab(
  context: BrowserContext,
  newWindow: boolean,
  timeoutMs = 10_000,
  /**
   * Creates the about:blank target and returns its target ID; createBackgroundTarget when omitted.
   * Either way it goes over a browser-level session, never over one on an existing page (!789).
   */
  createTarget?: () => Promise<string>,
): Promise<Page> {
  const deadline = Date.now() + timeoutMs;
  const sessions = new Set<CDPSession>();
  let stopped = false;
  const bounded = async <T>(operation: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("open_tab timed out identifying its created target. Inspect tabs before retrying.")),
            Math.max(0, deadline - Date.now()),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const attach = async (page: Page): Promise<CDPSession> => {
    const session = await context.newCDPSession(page);
    if (stopped) {
      await session.detach().catch(() => undefined);
      throw new Error("Tab creation observation ended.");
    }
    sessions.add(session);
    return session;
  };
  const detach = async (session: CDPSession) => {
    sessions.delete(session);
    await session.detach().catch(() => undefined);
  };
  let targetId: string | undefined;
  const candidates = new Map<string, Page>();
  let resolvePage!: (page: Page) => void, rejectPage!: (error: Error) => void;
  const found = new Promise<Page>((resolve, reject) => {
    resolvePage = resolve;
    rejectPage = reject;
  });
  // The close event may arrive while createTarget is pending.
  void found.catch(() => undefined);
  const select = () => {
    const page = targetId && candidates.get(targetId);
    if (page && !page.isClosed()) resolvePage(page);
  };
  const onPage = (page: Page) => {
    void (async () => {
      const session = await bounded(attach(page));
      try {
        const { targetInfo } = await bounded(session.send("Target.getTargetInfo"));
        if (!stopped && !page.isClosed()) {
          candidates.set(targetInfo.targetId, page);
          select();
        }
      } finally {
        await detach(session);
      }
    })().catch(() => undefined); // An unrelated popup can close during identification.
  };
  const onClose = () => rejectPage(new Error("Browser context closed while opening a tab."));
  context.on("page", onPage);
  context.on("close", onClose);
  try {
    // Playwright's newPage already correlates its own target. This also creates
    // the initial window when a context has no open pages.
    if (!createTarget && !context.pages().some((page) => !page.isClosed())) return await bounded(context.newPage());
    targetId = await bounded((createTarget ?? (() => createBackgroundTarget(context, newWindow)))());
    select(); // The Page event can precede the reply.
    return await bounded(found);
  } finally {
    stopped = true;
    context.off("page", onPage);
    context.off("close", onClose);
    // Late attachment completion also detaches itself in attach().
    await bounded(Promise.allSettled([...sessions].map(detach))).catch(() => undefined);
  }
}

/**
 * Open a blank tab in the background, or with newWindow a minimized window, over a browser-level
 * session and return its target ID (openBackgroundTab's default createTarget). Chrome puts the tab
 * in its last active window, as it does when a tab's own session asks. That session used to be the
 * most recent tab's: when that tab shows a JavaScript dialog, or its renderer is busy or crashed,
 * Chrome holds the session's detach until it is free again, which kept the open waiting for its
 * whole deadline (!789). Only for a Chrome's default context.
 */
export async function createBackgroundTarget(context: BrowserContext, newWindow: boolean): Promise<string> {
  const browser = context.browser();
  if (!browser) throw new Error("A browser connection is required to open a tab.");
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { defaultBrowserContextId } = await cdp.send("Target.getBrowserContexts");
    const { targetId } = await cdp.send("Target.createTarget", {
      url: "about:blank",
      background: true,
      newWindow,
      ...(defaultBrowserContextId ? { browserContextId: defaultBrowserContextId } : {}),
      ...(newWindow ? { windowState: "minimized" as const } : {}),
    });
    return targetId;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/**
 * Open a blank window, minimized and in the background, over a browser-level session and return
 * its target ID (for openBackgroundTab's createTarget). An isolated browser session's Chrome uses
 * it for its first page, and for a tab while it has no window: Playwright's newPage would open
 * a normal window in front. Only for a Chrome's default context.
 */
export async function createMinimizedWindow(context: BrowserContext): Promise<string> {
  const browser = context.browser();
  if (!browser) throw new Error("A browser connection is required to open a window.");
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", newWindow: true, windowState: "minimized", background: true });
    return targetId;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}
