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
  type FileState,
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
  /** Canonical owning facet name; may differ from the host package name. */
  readonly facet: string
  /** Host-native package name. */
  readonly package: string
  /** Native release version of the host variant. */
  readonly nativeVersion: string
  /** `sha256:` digest of this host variant's file paths, bytes and modes ({@link nativeReleaseDigest}). */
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
  facet: 'string > 0',
  package: 'string > 0',
  nativeVersion: 'string > 0',
  releaseDigest: /^sha256:[0-9a-f]{64}$/,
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

/**
 * Digest of one host variant: its verified file bytes and declared modes only.
 * Sibling targets and unrelated manifest fields never enter it. Order-independent.
 */
export function nativeReleaseDigest(files: readonly NativeFileReceipt[]): string {
  const rows = files
    .map((f) => [f.path, f.sha256, f.mode] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return `sha256:${sha256Hex(new TextEncoder().encode(JSON.stringify(rows)))}`
}

export function nativeReceiptPath(receiptsDir: string, checkout: string): string {
  const hash = createHash('sha256').update(checkout).digest('hex').slice(0, 12)
  return join(receiptsDir, `native-${basename(checkout)}-${hash}.json`)
}

/**
 * `observed` is the exact receipt-file state this load validated; it is the
 * write precondition. An `unusable` load carries `observed` only when the first
 * inspection saw an exact regular file whose bytes failed to parse; a symlink or
 * uninspectable path has no safe original snapshot and carries none. Nothing
 * re-reads a receipt to accept changed ownership.
 */
export type NativeReceiptLoad =
  | { readonly kind: 'loaded'; readonly receipt: NativeReceipt; readonly observed: FileState }
  | { readonly kind: 'missing'; readonly observed: FileState }
  | { readonly kind: 'unusable'; readonly reason: string; readonly observed?: FileState }

type ParsedReceipt =
  | { readonly kind: 'loaded'; readonly receipt: NativeReceipt }
  | { readonly kind: 'unusable'; readonly reason: string }

export interface ClaimConflict {
  readonly reason: string
  /** The claim that clashes, and the earlier claim it clashes with (the same claim for none). */
  readonly claim: NativeClaim
  readonly other: NativeClaim
}

/**
 * The ownership invariant shared by parse and the planner: adapter+facet and
 * adapter+package are each unique, and a facet name never equals a different
 * claim's package name on the same adapter. Null when the set holds.
 */
export function findClaimConflict(claims: readonly NativeClaim[]): ClaimConflict | null {
  const facets = new Map<string, NativeClaim>()
  const packages = new Map<string, NativeClaim>()
  for (const claim of claims) {
    const f = `${claim.adapter}\0${claim.facet}`
    const p = `${claim.adapter}\0${claim.package}`
    const sameFacet = facets.get(f)
    if (sameFacet) {
      return { reason: `duplicate facet claim: ${claim.adapter}/${claim.facet}`, claim, other: sameFacet }
    }
    const samePackage = packages.get(p)
    if (samePackage) {
      return { reason: `duplicate package claim: ${claim.adapter}/${claim.package}`, claim, other: samePackage }
    }
    facets.set(f, claim)
    packages.set(p, claim)
  }
  // A facet name equal to another claim's package name makes a name ambiguous.
  for (const claim of claims) {
    const other = packages.get(`${claim.adapter}\0${claim.facet}`)
    if (claim.facet !== claim.package && other !== undefined) {
      return { reason: `ambiguous ownership: ${claim.adapter}/${claim.facet}`, claim, other }
    }
  }
  return null
}

/** Parse and validate receipt text for `checkout`. Never throws. */
export function parseNativeReceipt(text: string, checkout: string): ParsedReceipt {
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
    const paths = new Set<string>()
    for (const file of claim.files) {
      if (!isSafeReceiptPath(file.path)) return { kind: 'unusable', reason: `invalid file path: ${file.path}` }
      if (paths.has(file.path)) return { kind: 'unusable', reason: `duplicate file path: ${file.path}` }
      paths.add(file.path)
    }
    if (claim.releaseDigest !== nativeReleaseDigest(claim.files)) {
      return { kind: 'unusable', reason: `release digest does not match files for ${claim.adapter}/${claim.facet}` }
    }
  }
  const clash = findClaimConflict(parsed.claims)
  if (clash !== null) return { kind: 'unusable', reason: clash.reason }
  return { kind: 'loaded', receipt: parsed as NativeReceipt }
}

/** Read the receipt at `path`. Absent is `missing`; anything unreadable is `unusable`. */
export function loadNativeReceipt(path: string, checkout: string, sys?: FileReadSyscalls): NativeReceiptLoad {
  const state = inspectFileState(path, sys)
  if (!state.ok) return { kind: 'unusable', reason: 'receipt could not be inspected' }
  if (state.state.kind === 'absent') return { kind: 'missing', observed: state.state }
  const parsed = parseNativeReceipt(new TextDecoder().decode(state.state.contents), checkout)
  return { ...parsed, observed: state.state }
}

/** Validate a receipt before it is persisted; throws on a malformed one. */
export function encodeNativeReceipt(receipt: NativeReceipt): string {
  const checked = parseNativeReceipt(JSON.stringify(receipt), receipt.checkout)
  if (checked.kind !== 'loaded') throw new Error(`refusing to write native receipt: ${checked.reason}`)
  return jsonFileText(receipt)
}

/**
 * The receipt write as a transaction mutation. Its precondition is the exact
 * state `load` validated, never a fresh re-read: a receipt changed after load
 * fails the precondition, aborts the batch and rolls everything back. An
 * unusable receipt supplies no precondition (adoption is a separate decision).
 */
export function nativeReceiptMutation(
  receipt: NativeReceipt,
  receiptsDir: string,
  load: NativeReceiptLoad,
): FileMutation {
  if (load.kind === 'unusable') throw new Error(`native receipt unusable, refusing to write: ${load.reason}`)
  return {
    kind: 'write',
    path: nativeReceiptPath(receiptsDir, receipt.checkout),
    boundary: receiptsDir,
    expected: load.observed,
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
export function authorizeNativeCleanup(load: NativeReceiptLoad, adapter: string, name: string): CleanupAuthority {
  if (load.kind === 'missing') return { allowed: false, reason: 'no native receipt: nothing authorizes cleanup' }
  if (load.kind === 'unusable') return { allowed: false, reason: `native receipt unusable: ${load.reason}` }
  const matches = load.receipt.claims.filter((c) => c.adapter === adapter && (c.facet === name || c.package === name))
  if (matches.length === 0) return { allowed: false, reason: 'no native claim for this adapter and facet or package' }
  const [claim] = matches
  if (matches.length > 1 || !claim) return { allowed: false, reason: 'ambiguous native ownership for this name' }
  return { allowed: true, claim }
}

export interface ClaimRef {
  readonly adapter: string
  readonly facet?: string
  readonly package?: string
}

/**
 * Next claims after a change. A previous claim whose adapter is unavailable is
 * kept exactly, even when `next` supplies a replacement for it; the replacement
 * is dropped and reported in `blockedUpdates`. Retiring such a claim is blocked
 * until the adapter returns. A ref matches a claim by adapter and facet or package.
 */
export function reconcileClaims(
  existing: readonly NativeClaim[],
  next: readonly NativeClaim[],
  availableAdapters: ReadonlySet<string>,
  retiring: readonly ClaimRef[] = [],
): {
  claims: readonly NativeClaim[]
  blockedRetirements: readonly ClaimRef[]
  blockedUpdates: readonly NativeClaim[]
} {
  const refers = (r: ClaimRef, c: NativeClaim) =>
    r.adapter === c.adapter &&
    ((r.facet !== undefined && r.facet === c.facet) || (r.package !== undefined && r.package === c.package))
  const blockedRetirements = retiring.filter((r) => !availableAdapters.has(r.adapter))
  const held = existing.filter((c) => !availableAdapters.has(c.adapter))
  const blockedUpdates = next.filter((n) => held.some((c) => refers(n, c)))
  const accepted = next.filter((n) => !blockedUpdates.includes(n))
  const kept = existing.filter((c) => {
    if (held.includes(c)) return true
    if (accepted.some((n) => refers(n, c))) return false
    return !retiring.some((r) => refers(r, c))
  })
  return { claims: [...kept, ...accepted], blockedRetirements, blockedUpdates }
}
