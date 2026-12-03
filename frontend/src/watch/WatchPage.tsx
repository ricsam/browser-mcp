import { useEffect, useRef, useState } from "react";
import { api, browserPath } from "../api";
import type { Browser } from "../api";
import { Icon } from "../ui";
import { useResource } from "../useResource";
import { LiveViewer, type ViewerDisplayState } from "./viewer";
import { checkGrant } from "./wire";
import "./viewer.css";

/** Dashboard "Watch" page: the owner's live view of one browser (sign-in required). */
export function WatchPage({ browserId }: { browserId: string }) {
  const browsers = useResource<{ browsers: Browser[] }>("/api/browsers", 15000);
  const browser = browsers.data?.browsers.find((item) => item.id === browserId);
  const container = useRef<HTMLDivElement>(null);
  const [display, setDisplay] = useState<ViewerDisplayState | null>(null);
  useEffect(() => {
    const host = container.current;
    if (!host) return;
    const viewer = new LiveViewer(host, {
      // Same-origin, cookie-authenticated; a fresh single-use ticket per connection.
      getTicket: async () =>
        checkGrant(
          await api(`${browserPath(browserId)}/watch-ticket`, {
            method: "POST",
            body: {},
          }),
        ),
      onStateChange: setDisplay,
    });
    viewer.start();
    return () => viewer.destroy();
  }, [browserId]);
  const name = browser?.name ?? (browsers.data ? "Unknown browser" : "Browser");
  return (
    <div className="watch-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">LIVE VIEW</div>
          <h1>Watch {name}</h1>
          <p>
            See what your agent is doing in this browser, with its cursor,
            clicks, scrolls and current action. Take control to click, scroll
            and type in the tab yourself, then give it back to the agent.
          </p>
        </div>
        <div className="heading-actions">
          <a className="button secondary" href="/">
            <Icon name="grid" size={17} />
            <span>Back to browsers</span>
          </a>
        </div>
      </div>
      <div className="panel watch-panel">
        <div ref={container} className="watch-viewer" />
        {display?.streaming && (
          <p className="sr-only" role="status">
            {display.control === "user" ? "Streaming live. You control the tab." : "Streaming live."}
          </p>
        )}
      </div>
      <div className="page-security-note">
        <Icon name="shield" size={16} />
        <p>
          Live view is off by default and must be enabled in the browser’s
          native runtime. Pixels of the agent’s tab, and your input while you
          control it, are relayed through this server: they are not end-to-end
          encrypted, pixels cannot be redacted, and this relay records neither.
          Viewers can still capture pixels. Stop ends the stream for every viewer.
        </p>
      </div>
    </div>
  );
}
