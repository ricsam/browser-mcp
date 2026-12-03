import { createHash } from 'node:crypto'
import { pool } from './db'

/**
 * Durable receipts for exactly-once admission (`dev.r5d/idempotency`).
 * Keyed by (browser, MCP credential, idempotency key); the request hash binds a
 * key to exactly one tool name + arguments. A receipt is inserted in state
 * `running` at admission, before anything is dispatched, and finalized with the
 * outcome. Receipts left `running` by a previous server process are unknown.
 */
export const RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const FULL_RESULT_RETENTION_MS = Math.max(1_000, Number(process.env.RECEIPT_CONTENT_RETENTION_MS ?? 60 * 60 * 1000))
const MAX_FULL_RESULT_BYTES = 8 * 1024 * 1024
const MAX_COMPACT_RESULT_BYTES = 256 * 1024
export const BOOT_ID = crypto.randomUUID()

export type ReceiptOutcome = 'completed' | 'rejected_before_admission' | 'unknown'
export type ReceiptKey = { browserId: string; tokenId: string; key: string }
export type Receipt = { requestHash: string; tool: string; state: 'running' | 'completed' | 'rejected' | 'unknown'; outcome: ReceiptOutcome | null; result: any; fullResult: any; bootId: string }

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.keys(value as object).sort().filter(key => (value as Record<string, unknown>)[key] !== undefined).map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`
}
export const requestHash = (name: string, args: unknown) => createHash('sha256').update(canonicalJson({ name, arguments: args ?? {} })).digest('hex')
export const validIdempotencyKey = (value: unknown): value is string => typeof value === 'string' && value.length >= 1 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)

export async function findReceipt({ browserId, tokenId, key }: ReceiptKey): Promise<Receipt | null> {
  const { rows: [row] } = await pool.query(
    `SELECT request_hash AS "requestHash", tool, state, outcome, result, full_result AS "fullResult", boot_id AS "bootId"
     FROM mcp_receipts WHERE browser_id=$1 AND token_id=$2 AND idempotency_key=$3`, [browserId, tokenId, key])
  return row ?? null
}

/** Insert the admission record. Returns false when a receipt already exists (concurrent or earlier call). */
export async function admitReceipt(receipt: ReceiptKey & { requestHash: string; tool: string; sessionKey: string }): Promise<boolean> {
  const result = await pool.query(
    `INSERT INTO mcp_receipts(browser_id,token_id,idempotency_key,request_hash,tool,session_key,state,boot_id)
     VALUES ($1,$2,$3,$4,$5,$6,'running',$7) ON CONFLICT DO NOTHING`,
    [receipt.browserId, receipt.tokenId, receipt.key, receipt.requestHash, receipt.tool, receipt.sessionKey, BOOT_ID])
  return result.rowCount === 1
}

/** Store a pre-admission rejection so a re-issue returns the same outcome. */
export async function recordRejection(receipt: ReceiptKey & { requestHash: string; tool: string; sessionKey: string }, result: object): Promise<void> {
  await pool.query(
    `INSERT INTO mcp_receipts(browser_id,token_id,idempotency_key,request_hash,tool,session_key,state,outcome,result,boot_id,completed_at)
     VALUES ($1,$2,$3,$4,$5,$6,'rejected','rejected_before_admission',$7,$8,now()) ON CONFLICT DO NOTHING`,
    [receipt.browserId, receipt.tokenId, receipt.key, receipt.requestHash, receipt.tool, receipt.sessionKey, JSON.stringify(compactResult(result)), BOOT_ID])
}

export async function finishReceipt(key: ReceiptKey, outcome: ReceiptOutcome, result: object): Promise<void> {
  const full = JSON.stringify(result)
  await pool.query(
    `UPDATE mcp_receipts SET state=$4, outcome=$5, result=$6, full_result=$7, completed_at=now()
     WHERE browser_id=$1 AND token_id=$2 AND idempotency_key=$3 AND state='running'`,
    [key.browserId, key.tokenId, key.key, outcome === 'completed' ? 'completed' : outcome === 'unknown' ? 'unknown' : 'rejected', outcome,
      JSON.stringify(compactResult(result)), Buffer.byteLength(full) <= MAX_FULL_RESULT_BYTES ? full : null])
}

/** At startup: anything admitted by an earlier process and never finished has an unknown outcome. */
export async function markInterruptedReceipts(): Promise<number> {
  const result = await pool.query(
    `UPDATE mcp_receipts SET state='unknown', outcome='unknown', completed_at=now(), result=$2
     WHERE state='running' AND boot_id<>$1`,
    [BOOT_ID, JSON.stringify(unknownResult('server_restarted', 'The Browser MCP server restarted while this call was in progress. Its browser effect is unknown; inspect the page before deciding what to do. It is never retried automatically.'))])
  return result.rowCount ?? 0
}

/**
 * Bounded cleanup: receipts are kept 7 days, but page-derived content only for
 * about an hour. After that a receipt keeps its outcome, error flag and error
 * code/message (server- or extension-generated text) and nothing a page produced.
 */
export async function cleanupReceipts(limit = 1000, db: Pick<typeof pool, 'query'> = pool): Promise<void> {
  await db.query(`DELETE FROM mcp_receipts WHERE ctid IN (SELECT ctid FROM mcp_receipts WHERE created_at < now() - ($1::bigint * interval '1 millisecond') LIMIT $2)`, [RECEIPT_RETENTION_MS, limit])
  const { rows } = await db.query(
    `SELECT browser_id, token_id, idempotency_key, outcome, result FROM mcp_receipts
     WHERE state <> 'running' AND completed_at < now() - ($1::bigint * interval '1 millisecond')
       AND (full_result IS NOT NULL OR NOT COALESCE(result->'_meta' ? 'dev.r5d/resultExpired', false))
     LIMIT $2`, [FULL_RESULT_RETENTION_MS, limit])
  for (const row of rows) {
    await db.query(`UPDATE mcp_receipts SET full_result=NULL, result=$4 WHERE browser_id=$1 AND token_id=$2 AND idempotency_key=$3`,
      [row.browser_id, row.token_id, row.idempotency_key, JSON.stringify(summaryResult(row.outcome, row.result))])
  }
}

/**
 * Outcome-only receipt used after the content window: enough to never re-execute, nothing page-derived.
 * `keep` names scalar structuredContent fields (non-secret identifiers) to retain, for results whose
 * content must never be stored, such as capabilities.
 */
export function summaryResult(outcome: ReceiptOutcome | null, result: any, keep: readonly string[] = [], note = 'This call was already handled. Its detailed result is no longer retained; observe the page again instead of repeating the call.'): any {
  const structured = result?.structuredContent
  const object = !!structured && typeof structured === 'object'
  const error = result?.isError === true && object
    ? Object.fromEntries(['code', 'rejectedBeforeAdmission', 'retrySafe', 'outcome'].filter(key => key in structured).map(key => [key, structured[key]]))
    : {}
  const kept = object ? Object.fromEntries(keep.filter(key => ['string', 'number', 'boolean'].includes(typeof structured[key])).map(key => [key, structured[key]])) : {}
  const payload = { resultExpired: true, outcome: outcome ?? 'unknown', ...error, ...kept, note }
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(result?.isError ? { isError: true } : {}),
    _meta: { 'dev.r5d/outcome': outcome ?? 'unknown', 'dev.r5d/resultExpired': true },
  }
}

export function unknownResult(code: string, message: string) {
  return {
    content: [{ type: 'text', text: JSON.stringify({ outcome: 'unknown', code, error: message, retrySafe: false }) }],
    structuredContent: { outcome: 'unknown', code, error: message, retrySafe: false },
    isError: true,
    _meta: { 'dev.r5d/outcome': 'unknown' },
  }
}

/** Keep receipts bounded: drop images/embedded blobs and clip long text; keep metadata. */
export function compactResult(result: any): any {
  if (Buffer.byteLength(JSON.stringify(result)) <= MAX_COMPACT_RESULT_BYTES) return result
  const content = Array.isArray(result?.content) ? result.content.map((block: any) => {
    if (block?.type === 'image') return { type: 'text', text: '[image omitted from the stored receipt; take a new screenshot]' }
    if (block?.type === 'resource') return { type: 'text', text: '[embedded resource omitted from the stored receipt]' }
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 32_000) return { type: 'text', text: `${block.text.slice(0, 32_000)}\n[truncated in the stored receipt]` }
    return block
  }) : result?.content
  const structured = result?.structuredContent && Buffer.byteLength(JSON.stringify(result.structuredContent)) > 64_000 ? { receiptTruncated: true } : result?.structuredContent
  return { ...result, content, structuredContent: structured, _meta: { ...(result?._meta ?? {}), 'dev.r5d/receiptTruncated': true } }
}
