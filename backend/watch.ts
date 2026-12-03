import type { ClientHello, EventFrame } from '../shared/protocol'
import type { LiveIssuer, LiveStatus, TakeoverStatus } from './live'

/**
 * The narrow live-view relay contract used by the MCP tools. The relay itself
 * is `createLiveRelay` in `backend/live.ts`; this file keeps the MCP layer
 * independent of it and provides the fallback used when `LIVE_VIEW=disabled`.
 */
export type { LiveIssuer, LiveStatus, TakeoverStatus }
/** A takeover request the relay cannot honor; `code` is a stable machine code. */
export class TakeoverError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}
export interface LiveRelayLike {
  issueTicket(input: { browserId: string; issuer: LiveIssuer; runtimeTabId?: string }): { ticket: string; expiresAt: string; relayUrl: string }
  onRuntimeHello(browserId: string, hello: ClientHello | undefined, binding: { instanceId: string; credentialEpoch: number; token: string }): void
  onRuntimeEvent(browserId: string, event: EventFrame): void
  onRuntimePong(browserId: string): void
  onRuntimeDisconnected(browserId: string): void
  followTab(browserId: string, runtimeTabId: string): void
  status(browserId: string): LiveStatus
  revokeBrowser(browserId: string): void
  takeoverStatus(browserId: string, runtimeTabId: string): TakeoverStatus
  giveControl(browserId: string, runtimeTabId: string, reason?: string): Promise<TakeoverStatus>
  reclaimControl(browserId: string, runtimeTabId: string, reason?: string): TakeoverStatus
  waitForControl(browserId: string, runtimeTabId: string, options: { waitMs: number; signal?: AbortSignal; untilReclaimSettled?: boolean }): Promise<TakeoverStatus>
  userControls(browserId: string, runtimeTabId: string): boolean
  close(): void
}

const disabledStatus = (): LiveStatus => ({ optedIn: false, capable: false, viewers: 0, streaming: false, state: 'disabled', controlCapable: false, takeover: false })
const agentControls = (): TakeoverStatus => ({ controller: 'agent', viewers: 0, liveView: disabledStatus() })

/** Live view turned off by the operator: `browser_watch` and takeover report it unavailable. */
export const disabledLiveRelay: LiveRelayLike = {
  issueTicket() { throw new Error('Live view is not available on this server.') },
  onRuntimeHello() {},
  onRuntimeEvent() {},
  onRuntimePong() {},
  onRuntimeDisconnected() {},
  followTab() {},
  status: disabledStatus,
  revokeBrowser() {},
  takeoverStatus: agentControls,
  async giveControl() { throw new TakeoverError('live_view_unavailable', 'Live view is turned off on this server, so the user cannot take control of a tab; nothing was changed.') },
  reclaimControl: agentControls,
  waitForControl: async () => agentControls(),
  userControls: () => false,
  close() {},
}
