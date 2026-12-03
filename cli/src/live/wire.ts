import { isRuntimeTabId, MAX_LIVE_FRAME_BYTES, sanitizeLiveEvent, type LiveFrameHeader } from '../../../backend/live-wire'
export { LIVE_FRAME_HEADER_BYTES, MAX_LIVE_FRAME_BYTES } from '../../../backend/live-wire'
export function mediaURL(server: string): string {
  const url = new URL('/ws/browser/media', server)
  if (url.username || url.password || !['https:', 'http:'].includes(url.protocol)) throw new Error('Invalid server URL')
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.href
}
export function headerFrom(runtimeTabId: string, navSeq: number, frameSeq: number, m: { timestamp?: number; deviceWidth?: number; deviceHeight?: number; pageScaleFactor?: number; offsetTop?: number; scrollOffsetX?: number; scrollOffsetY?: number }): LiveFrameHeader {
  return { runtimeTabId, navSeq, frameSeq, timestamp: m.timestamp === undefined ? Date.now() : m.timestamp * 1000,
    deviceWidth: m.deviceWidth ?? 1, deviceHeight: m.deviceHeight ?? 1, pageScaleFactor: m.pageScaleFactor ?? 1,
    offsetTop: m.offsetTop ?? 0, scrollOffsetX: m.scrollOffsetX ?? 0, scrollOffsetY: m.scrollOffsetY ?? 0 }
}
export function encodeFrame(h: LiveFrameHeader, base64: string): Uint8Array {
  if (!isRuntimeTabId(h.runtimeTabId) || base64.length > Math.ceil(MAX_LIVE_FRAME_BYTES / 3) * 4) throw new Error('Invalid media frame')
  const image = Buffer.from(base64, 'base64')
  if (image.byteLength + 176 > MAX_LIVE_FRAME_BYTES) throw new Error('Media frame too large')
  const bytes = new Uint8Array(176 + image.length), v = new DataView(bytes.buffer)
  v.setUint8(0, 0xb7); v.setUint8(1, 2); v.setUint16(2, 176, true)
  v.setUint16(4, h.runtimeTabId.length, true); bytes.set(new TextEncoder().encode(h.runtimeTabId), 48)
  v.setUint32(8, h.navSeq, true); v.setUint32(12, h.frameSeq, true); v.setFloat64(16, h.timestamp, true)
  for (const [offset, value] of [[24,h.deviceWidth],[28,h.deviceHeight],[32,h.pageScaleFactor],[36,h.offsetTop],[40,h.scrollOffsetX],[44,h.scrollOffsetY]] as const) v.setFloat32(offset,value,true)
  bytes.set(image,176); return bytes
}
export function eventMessage(value: unknown, navSeq: number): string | null {
  if (!value || typeof value !== 'object') return null
  const e = value as Record<string, unknown>
  const event = sanitizeLiveEvent({ ...e, navSeq, ...(typeof e.tool === 'string' ? { tool: e.tool.replace(/^browser_/, '') } : {}) })
  return event ? JSON.stringify({ type: 'event', event }) : null
}
