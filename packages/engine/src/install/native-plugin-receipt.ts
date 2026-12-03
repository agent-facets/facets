/**
 * Machine-local native ownership receipt.
 *
 * A separate, versioned record from the soft asset receipt in `receipt.ts`,
 * which keeps governing loose assets and legacy receipts unchanged. One file
 * per checkout under `$FACET_DIR/receipts/`, named
 * `native-<basename>-<hash>.json` where `<hash>` is the first 12 hex
 * characters of `sha256(checkout)`.
 *
 * The receipt is written as a mutation inside the SAME file transaction batch
 * as the native files it claims ({@link withNativeReceipt}). If the receipt
 * write fails the batch aborts and every file rolls back, so a claim and the
 * files it describes are never persisted apart. The shared lockfile grants no
 * deletion authority; only a loaded, matching receipt does. A missing,
 * corrupt, mismatched or unsupported receipt authorizes neither cleanup nor
 * partial recovery ({@link authorizeNativeCleanup}); recovering later needs
 * exact bytes, native settings and explicit approval, none of which this
 * module grants.
 */
import { createHash } from 'node:crypto'
import { basename, isAbsolute, join, normalize } from 'node:path'
import {
  type FileMutation,
  type FileMutationAction,
  type FileReadSyscalls,
  inspectFileState,
  type NativeFileMode,
} from '@agent-facets/common'
import { type } from 'arktype'
import { jsonFileText } from '../json-file-text.ts'

export const NATIVE_RECEIPT_VERSION = 1

export interface NativeFileReceipt {
  /** Checkout-relative, normalized, never absolute or escaping. */
  readonly path: string
  /** sha256 hex of the exact bytes written. */
  readonly sha256: string
  readonly mode: NativeFileMode
}

export interface NativeClaim {
  readonly adapter: string
  readonly package: string
  readonly releaseDigest: string
  /** Local marker proving this machine made the claim. */
  readonly marker: string
  readonly files: readonly NativeFileReceipt[]
}

export interface NativeReceipt {
  readonly version: typeof NATIVE_RECEIPT_VERSION
  readonly checkout: string
  readonly claims: readonly NativeClaim[]
}

const FileSchema = type({ path: 'string', sha256: /^[0-9a-f]{64}$/, mode: '420 | 493' })
const ClaimSchema = type({
  adapter: 'string > 0',
  package: 'string > 0',
  releaseDigest: 'string > 0',
  marker: 'string > 0',
  files: FileSchema.array(),
})
const ReceiptSchema = type({ version: '1', checkout: 'string > 0', claims: ClaimSchema.array() })

/** A checkout-relative path that stays inside the checkout. */
export function isSafeReceiptPath(path: string): boolean {
  if (path === '' || path.includes('\0') || path.includes('\\') || isAbsolute(path)) return false
  const clean = normalize(path)
  return clean === path && clean !== '.' && clean !== '..' && !clean.startsWith('../') && !clean.endsWith('/')
}

export function sha256Hex(contents: Uint8Array): string {
  return createHash('sha256').update(contents).digest('hex')
}

export function nativeReceiptPath(receiptsDir: string, checkout: string): string {
  const hash = createHash('sha256').update(checkout).digest('hex').slice(0, 12)
  return join(receiptsDir, `native-${basename(checkout)}-${hash}.json`)
}

export type NativeReceiptLoad =
  | { readonly kind: 'loaded'; readonly receipt: NativeReceipt }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unusable'; readonly reason: string }

/** Parse and validate receipt text for `checkout`. Never throws. */
export function parseNativeReceipt(text: string, checkout: string): NativeReceiptLoad {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { kind: 'unusable', reason: 'receipt is not valid JSON' }
  }
  const parsed = ReceiptSchema(raw)
  if (parsed instanceof type.errors) return { kind: 'unusable', reason: parsed.summary }
  if (parsed.checkout !== checkout) {
    return { kind: 'unusable', reason: 'receipt belongs to a different checkout' }
  }
  for (const claim of parsed.claims) {
    for (const file of claim.files) {
      if (!isSafeReceiptPath(file.path)) return { kind: 'unusable', reason: `invalid file path: ${file.path}` }
    }
  }
  return { kind: 'loaded', receipt: parsed as NativeReceipt }
}

/** Read the receipt at `path`. Absent is `missing`; anything unreadable is `unusable`. */
export function loadNativeReceipt(path: string, checkout: string, sys?: FileReadSyscalls): NativeReceiptLoad {
  const state = inspectFileState(path, sys)
  if (!state.ok) return { kind: 'unusable', reason: 'receipt could not be inspected' }
  if (state.state.kind === 'absent') return { kind: 'missing' }
  return parseNativeReceipt(new TextDecoder().decode(state.state.contents), checkout)
}

/** Validate a receipt before it is persisted; throws on a malformed one. */
export function encodeNativeReceipt(receipt: NativeReceipt): string {
  const checked = parseNativeReceipt(JSON.stringify(receipt), receipt.checkout)
  if (checked.kind !== 'loaded') throw new Error(`refusing to write native receipt: ${checked.reason}`)
  return jsonFileText(receipt)
}

/** The receipt write as a transaction mutation (precondition: what is on disk now). */
export function nativeReceiptMutation(
  receipt: NativeReceipt,
  receiptsDir: string,
  sys?: FileReadSyscalls,
): FileMutation {
  const path = nativeReceiptPath(receiptsDir, receipt.checkout)
  const observed = inspectFileState(path, sys)
  if (!observed.ok) throw new Error(`cannot inspect native receipt at ${path}`)
  return {
    kind: 'write',
    path,
    boundary: receiptsDir,
    expected: observed.state,
    contents: new TextEncoder().encode(encodeNativeReceipt(receipt)),
  }
}

/**
 * Put the receipt write in the same batch as the native file mutations, after
 * them. Failure of the receipt write aborts the batch and rolls everything back.
 */
export function withNativeReceipt(action: FileMutationAction, receiptMutation: FileMutation): FileMutationAction {
  if (action.kind === 'unchanged') return { kind: 'mutate', mutations: [receiptMutation] }
  return { kind: 'mutate', mutations: [...action.mutations, receiptMutation] }
}

export type CleanupAuthority =
  | { readonly allowed: true; readonly claim: NativeClaim }
  | { readonly allowed: false; readonly reason: string }

/**
 * May this checkout's native files for `adapter`/`pkg` be deleted? Only a
 * loaded receipt with a matching claim says yes. Missing or unusable receipts
 * deny; the lockfile never decides.
 */
export function authorizeNativeCleanup(load: NativeReceiptLoad, adapter: string, pkg: string): CleanupAuthority {
  if (load.kind === 'missing') return { allowed: false, reason: 'no native receipt: nothing authorizes cleanup' }
  if (load.kind === 'unusable') return { allowed: false, reason: `native receipt unusable: ${load.reason}` }
  const claim = load.receipt.claims.find((c) => c.adapter === adapter && c.package === pkg)
  if (!claim) return { allowed: false, reason: 'no native claim for this adapter and package' }
  return { allowed: true, claim }
}

/**
 * Next claims after a change. Claims whose adapter is unavailable are kept
 * unchanged, and retirement of them is blocked until the adapter returns.
 */
export function reconcileClaims(
  existing: readonly NativeClaim[],
  next: readonly NativeClaim[],
  availableAdapters: ReadonlySet<string>,
  retiring: readonly { adapter: string; package: string }[] = [],
): { claims: readonly NativeClaim[]; blockedRetirements: readonly { adapter: string; package: string }[] } {
  const same = (a: { adapter: string; package: string }, b: { adapter: string; package: string }) =>
    a.adapter === b.adapter && a.package === b.package
  const blockedRetirements = retiring.filter((r) => !availableAdapters.has(r.adapter))
  const kept = existing.filter((c) => {
    if (next.some((n) => same(n, c))) return false
    if (!availableAdapters.has(c.adapter)) return true
    return !retiring.some((r) => same(r, c))
  })
  return { claims: [...kept, ...next], blockedRetirements }
}
