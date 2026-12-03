/**
 * Native plugin reconciler: plans (never applies) the local ownership change
 * and host registration for a set of verified native variants.
 *
 * Everything here is read-only. The result is one exact `FileMutationAction`
 * ordered packages, registrations, obsolete deletions, receipt, which the
 * caller runs in a single transaction. Every refusal returns before an action
 * exists, so a refusal can never leave a partial mutation behind.
 *
 * Contract:
 * R1. `desired` is the COMPLETE set of facets that carry native variants after
 *     the operation; a previous claim whose facet or variant is absent from it
 *     is a retirement. Variants must come from `readNativeVariants` (verified
 *     bytes, declared modes).
 * R2. A previous claim is the loaded receipt's. A missing or unusable receipt
 *     yields none, and when native files already exist under the namespace the
 *     plan is refused (`recovery-required`) unless `approval.recovery` is given.
 * R3. Activation approval (`approval.activation`) covers claims new to this
 *     machine only; it never authorizes recovery, and recovery never
 *     authorizes activation of a claim it did not recover.
 * E1. A variant for an adapter that is not available (not selected, or no
 *     `plugins` capability) is reported in `pending`, never claimed, and never
 *     causes a write for that host.
 * E2. A previous claim for an unavailable adapter is retained byte-for-byte
 *     (`retained: true`). A changed release or a retirement for it fails the
 *     whole plan (`blocked-by-unavailable-adapter`).
 * E3. Deletions are limited to the exact receipt-owned paths, and only while
 *     bytes and mode still equal the receipt; settings are removed only by the
 *     adapter, from ownership evidence that matches them exactly.
 * E4. Recovery succeeds only when, for every involved host, the on-disk package
 *     files equal the verified variants (bytes, modes, nothing extra) and the
 *     adapter finds its registration already exactly in place.
 * I1. Same inputs give the same plan; planning leaves the disk unchanged.
 * R4. An unusable receipt is never rewritten or deleted except by explicit,
 *     proven recovery, and then only against the exact regular-file bytes its
 *     load observed; a symlink or uninspectable receipt has no safe snapshot.
 * R5. The final reconciled claim set must satisfy the receipt's own ownership
 *     invariant; a clash is a `conflict` naming both owners, never a throw.
 * R6. Every desired selected package directory must hold exactly its declared
 *     files and their directories ({@link checkNativePackageInventory}); sibling
 *     versions, other packages and unavailable hosts are not scanned.
 * L1. {@link replanNativeRegistrations} re-asks each adapter against the
 *     current documents, so a document another planner (MCP) changed since is
 *     planned against its new state, not the stale one.
 */
import { lstatSync, readdirSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'
import {
  type Adapter,
  isStrictlyInside,
  type NativePluginTarget,
  type PlanNativeRegistrationRequest,
} from '@agent-facets/adapter'
import {
  bytesEqual,
  describeInspectFailure,
  errorMessage,
  type FileMutation,
  type FileMutationAction,
  type FileState,
  inspectFileState,
  isNoOpMutation,
} from '@agent-facets/common'
import { inspectAncestors, nodeFsSyscalls } from '../fs/index.ts'
import {
  type ClaimRef,
  encodeNativeReceipt,
  findClaimConflict,
  type NativeClaim,
  type NativeFileReceipt,
  type NativeReceipt,
  type NativeReceiptLoad,
  nativeReceiptPath,
  nativeReleaseDigest,
  reconcileClaims,
  sha256Hex,
} from './native-plugin-receipt.ts'
import type { NativeVariant, NativeVariants } from './native-plugin-source.ts'

const NAMESPACE = ['.facets', 'native-plugins'] as const

/** One facet and its verified variants. `version` is the facet version. */
export interface NativeFacetInput {
  readonly facet: string
  readonly version: string
  readonly variants: NativeVariants
}

/** The explicit authority to rebuild a lost receipt: every involved host and facet, by name. */
export interface NativeRecoveryScope {
  readonly adapters: readonly string[]
  readonly facets: readonly string[]
}

export interface PlanNativePluginsOptions {
  /** Absolute, resolved project root: the receipt's checkout. */
  readonly checkout: string
  readonly receiptsDir: string
  readonly load: NativeReceiptLoad
  /** Verified adapters available to this operation (the selected hosts). */
  readonly adapters: readonly Adapter[]
  readonly desired: readonly NativeFacetInput[]
  readonly approval: { readonly activation: boolean; readonly recovery?: NativeRecoveryScope }
  /** Source of the local marker for a new claim; defaults to a random UUID. */
  readonly newMarker?: () => string
}

export interface NativeCandidate {
  readonly facet: string
  readonly adapter: string
  readonly package: string
  readonly version: string
}

/** A variant with no available host: concrete and visible, never claimed (unless `retained`). */
export interface NativePending {
  readonly facet: string
  readonly adapter: string
  readonly version: string
  readonly reason: 'adapter-not-selected' | 'adapter-missing-plugin-support'
  /** True when an unchanged claim for it is kept in the receipt. */
  readonly retained: boolean
}

export type NativePluginFailure =
  | { readonly code: 'approval-required'; readonly candidates: readonly NativeCandidate[] }
  | { readonly code: 'conflict'; readonly detail: string; readonly facet?: string; readonly adapter?: string }
  | {
      readonly code: 'blocked-by-unavailable-adapter'
      readonly retirements: readonly ClaimRef[]
      readonly updates: readonly ClaimRef[]
    }
  | { readonly code: 'recovery-required'; readonly detail: string }
  | { readonly code: 'recovery-refused'; readonly detail: string; readonly adapter?: string }
  | { readonly code: 'registration-failed'; readonly adapter: string; readonly detail: string }
  | { readonly code: 'io-failed'; readonly detail: string }

export interface Registration {
  readonly adapter: string
  readonly request: PlanNativeRegistrationRequest
}

export interface NativePluginPlan {
  readonly action: FileMutationAction
  /** The claims the receipt will hold after the action. */
  readonly claims: readonly NativeClaim[]
  readonly pending: readonly NativePending[]
  readonly registrations: readonly Registration[]
  /** Everything {@link replanNativeRegistrations} needs; opaque to callers. */
  readonly parts: PlanParts
}

export interface PlanParts {
  readonly packages: readonly FileMutation[]
  readonly obsolete: readonly FileMutation[]
  readonly receipt: FileMutation | undefined
  readonly requireRegistered: boolean
  /** The checkout the package directories live in. */
  readonly checkout: string
  /** One observation per desired selected package directory, no-op leaves included. */
  readonly inventories: readonly PackageInventory[]
}

export interface PackageInventory {
  readonly adapter: string
  readonly facet: string
  /** Absolute package directory. */
  readonly root: string
  readonly files: readonly {
    readonly rel: string
    readonly path: string
    /** The exact state seen at planning. */
    readonly observed: FileState
    readonly contents: Uint8Array
    readonly mode: 0o644 | 0o755
  }[]
}

export type PlanNativePluginsResult =
  | { readonly ok: true; readonly plan: NativePluginPlan }
  | { readonly ok: false; readonly failure: NativePluginFailure }

type Failed = { readonly ok: false; readonly failure: NativePluginFailure }

const fail = (failure: NativePluginFailure): Failed => ({ ok: false, failure })
const conflict = (detail: string, facet?: string, adapter?: string): Failed =>
  fail({
    code: 'conflict',
    detail,
    ...(facet === undefined ? {} : { facet }),
    ...(adapter === undefined ? {} : { adapter }),
  })

/** Marketplace name generated for a checkout; stable and never user-chosen. */
export function nativeMarketplaceName(checkout: string): string {
  return `facets-${sha256Hex(new TextEncoder().encode(checkout)).slice(0, 20)}`
}

/** Checkout-relative marketplace root of one adapter. */
export function nativeMarketplaceRelativeRoot(adapter: string): string {
  return [...NAMESPACE, adapter].join('/')
}

/** Content-addressed package directory, relative to the marketplace root. */
function packageDirectory(pkg: string, files: readonly NativeFileReceipt[]): string {
  return `packages/${pkg}/${nativeReleaseDigest(files).slice(7, 27)}`
}

function receiptFiles(adapter: string, packagePath: string, variant: NativeVariant): NativeFileReceipt[] {
  return variant.files.map((file) => ({
    path: `${nativeMarketplaceRelativeRoot(adapter)}/${packagePath}/${file.path}`,
    sha256: sha256Hex(file.bytes),
    mode: file.mode,
  }))
}

function variantRelativeFiles(variant: NativeVariant): NativeFileReceipt[] {
  return variant.files.map((file) => ({ path: file.path, sha256: sha256Hex(file.bytes), mode: file.mode }))
}

/** The package directory a previous claim lives in, proven from its own file paths. */
function claimPackagePath(claim: NativeClaim): string | null {
  const prefix = `${nativeMarketplaceRelativeRoot(claim.adapter)}/packages/${claim.package}/`
  const first = claim.files[0]
  if (first === undefined || !first.path.startsWith(prefix)) return null
  const address = first.path.slice(prefix.length).split('/')[0]
  if (!address) return null
  const dir = `packages/${claim.package}/${address}`
  const root = `${nativeMarketplaceRelativeRoot(claim.adapter)}/${dir}/`
  if (!claim.files.every((file) => file.path.startsWith(root))) return null
  const relative = claim.files.map((file) => ({ ...file, path: file.path.slice(root.length) }))
  return packageDirectory(claim.package, relative) === dir ? dir : null
}

function toTarget(claim: Pick<NativeClaim, 'package'>, path: string): NativePluginTarget {
  return { name: claim.package, path }
}

function inspect(path: string, boundary: string): { ok: true; state: FileState } | Failed {
  const ancestors = inspectAncestors(path, boundary, nodeFsSyscalls)
  if (!ancestors.ok) return fail({ code: 'io-failed', detail: describeInspectFailure(ancestors.failure) })
  const result = inspectFileState(path)
  return result.ok ? result : fail({ code: 'io-failed', detail: describeInspectFailure(result.failure) })
}

/** Every entry below `dir` as a relative path (symlinks and special files included, never followed). */
function walk(dir: string, prefix = ''): string[] | null {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null
  }
  const out: string[] = []
  for (const name of names.sort()) {
    const rel = prefix ? `${prefix}/${name}` : name
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(join(dir, name))
    } catch {
      return null
    }
    if (stat.isDirectory()) {
      const inner = walk(join(dir, name), rel)
      if (inner === null) return null
      out.push(...inner)
    } else out.push(rel)
  }
  return out
}

/** Adapters with any file under the generated namespace, or null when it cannot be read. */
function namespaceAdapters(checkout: string): string[] | null {
  const root = join(checkout, ...NAMESPACE)
  const entries = walk(root)
  if (entries === null) return null
  return [...new Set(entries.map((entry) => entry.split('/')[0] as string))].sort()
}

interface Built {
  readonly claim: NativeClaim
  readonly packagePath: string
  readonly files: readonly { readonly path: string; readonly contents: Uint8Array; readonly mode: 0o644 | 0o755 }[]
  readonly reused: boolean
}

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Plan the native plugin change. See the module contract; never writes.
 */
export async function planNativePlugins(options: PlanNativePluginsOptions): Promise<PlanNativePluginsResult> {
  const { checkout, load, approval } = options
  const adapters = new Map(options.adapters.map((adapter) => [adapter.name, adapter]))
  const capable = new Map<string, NonNullable<Adapter['plugins']>>()
  for (const [name, adapter] of adapters) if (adapter.plugins) capable.set(name, adapter.plugins)
  const available = new Set(capable.keys())

  const lost = load.kind !== 'loaded'
  const previous: readonly NativeClaim[] = load.kind === 'loaded' ? load.receipt.claims : []
  const desired = [...options.desired].sort((a, b) => byName(a.facet, b.facet))

  // 1. Namespace evidence when ownership evidence is gone.
  let recovering = false
  let involved: string[] = []
  if (lost) {
    const present = namespaceAdapters(checkout)
    if (present === null) return fail({ code: 'io-failed', detail: 'native plugin namespace could not be read' })
    if (present.length > 0) {
      const why = load.kind === 'unusable' ? `receipt unusable: ${load.reason}` : 'no native receipt'
      const scope = approval.recovery
      if (scope === undefined) {
        return fail({
          code: 'recovery-required',
          detail: `${why}; native files exist for ${present.join(', ')}; cleanup and partial recovery are refused without explicit recovery approval`,
        })
      }
      const unavailable = present.find((adapter) => !available.has(adapter))
      if (unavailable !== undefined) {
        return fail({
          code: 'recovery-refused',
          detail: `recovery needs the "${unavailable}" adapter with native plugin support`,
          adapter: unavailable,
        })
      }
      if (!sameSet(scope.adapters, present)) {
        return fail({
          code: 'recovery-refused',
          detail: `recovery scope must name exactly the involved hosts: ${present.join(', ')}`,
        })
      }
      recovering = true
      involved = present
    }
  }

  // 2. Claims held for unavailable adapters: kept exactly, or the operation is blocked.
  const heldRefs: ClaimRef[] = []
  const blockedUpdates: ClaimRef[] = []
  const pending: NativePending[] = []
  for (const claim of previous) {
    if (available.has(claim.adapter)) continue
    const input = desired.find((candidate) => candidate.facet === claim.facet)
    const variant = input?.variants.get(claim.adapter)
    const ref = { adapter: claim.adapter, facet: claim.facet }
    if (input === undefined || variant === undefined) {
      heldRefs.push(ref)
      continue
    }
    const dir = packageDirectory(claim.package, variantRelativeFiles(variant))
    const same =
      input.version === claim.nativeVersion &&
      nativeReleaseDigest(receiptFiles(claim.adapter, dir, variant)) === claim.releaseDigest
    if (!same) blockedUpdates.push(ref)
  }
  if (heldRefs.length > 0 || blockedUpdates.length > 0) {
    return fail({ code: 'blocked-by-unavailable-adapter', retirements: heldRefs, updates: blockedUpdates })
  }

  // 3. Build claims for variants whose host is available; report the rest.
  const retiring: ClaimRef[] = []
  const built: Built[] = []
  const claimedPackages = new Map<string, string>()
  for (const input of desired) {
    for (const [adapter, variant] of [...input.variants].sort(([a], [b]) => byName(a, b))) {
      const capability = capable.get(adapter)
      if (!capability) {
        const held = previous.some((claim) => claim.adapter === adapter && claim.facet === input.facet)
        pending.push({
          facet: input.facet,
          adapter,
          version: input.version,
          reason: adapters.has(adapter) ? 'adapter-missing-plugin-support' : 'adapter-not-selected',
          retained: held,
        })
        continue
      }
      let manifest: ReturnType<typeof capability.readManifest>
      try {
        manifest = capability.readManifest(variant.files.map((file) => ({ path: file.path, contents: file.bytes })))
      } catch (error) {
        return conflict(`native manifest inspection failed: ${errorMessage(error)}`, input.facet, adapter)
      }
      if (!manifest.ok) {
        return conflict(manifest.errors.map((error) => error.message).join('; '), input.facet, adapter)
      }
      const { identity, version } = manifest.data
      if (version !== input.version) {
        return conflict(`native manifest version must equal facet version ${input.version}`, input.facet, adapter)
      }
      const key = `${adapter}\0${identity}`
      const owner = claimedPackages.get(key)
      if (owner !== undefined && owner !== input.facet) {
        return conflict(`two facets claim native plugin ${identity}`, input.facet, adapter)
      }
      claimedPackages.set(key, input.facet)
      const prior = previous.find((claim) => claim.adapter === adapter && claim.package === identity)
      if (prior !== undefined && prior.facet !== input.facet) {
        return conflict(`native plugin is owned by ${prior.facet}`, input.facet, adapter)
      }
      const packagePath = packageDirectory(identity, variantRelativeFiles(variant))
      const files = receiptFiles(adapter, packagePath, variant)
      const releaseDigest = nativeReleaseDigest(files)
      const sameFacet = previous.find((claim) => claim.adapter === adapter && claim.facet === input.facet)
      if (sameFacet && sameFacet.nativeVersion === version && sameFacet.releaseDigest !== releaseDigest) {
        return conflict('changed native bytes or modes require a new version', input.facet, adapter)
      }
      const reused =
        sameFacet !== undefined && sameFacet.releaseDigest === releaseDigest && sameFacet.package === identity
      const claim: NativeClaim = reused
        ? sameFacet
        : {
            adapter,
            facet: input.facet,
            package: identity,
            nativeVersion: version,
            releaseDigest,
            marker: (options.newMarker ?? (() => crypto.randomUUID()))(),
            files,
          }
      built.push({
        claim,
        packagePath,
        reused,
        files: variant.files.map((file) => ({ path: file.path, contents: file.bytes, mode: file.mode })),
      })
    }
  }
  for (const claim of previous) {
    if (!available.has(claim.adapter)) continue
    if (!built.some((entry) => entry.claim.adapter === claim.adapter && entry.claim.facet === claim.facet)) {
      retiring.push({ adapter: claim.adapter, facet: claim.facet })
    }
  }

  // 4. Next claim set; unchanged claims for unavailable hosts are already proven equal above.
  const next = built.filter((entry) => !entry.reused).map((entry) => entry.claim)
  const reconciled = reconcileClaims(previous, next, available, retiring)
  if (reconciled.blockedRetirements.length > 0 || reconciled.blockedUpdates.length > 0) {
    return fail({
      code: 'blocked-by-unavailable-adapter',
      retirements: reconciled.blockedRetirements,
      updates: reconciled.blockedUpdates.map((claim) => ({ adapter: claim.adapter, facet: claim.facet })),
    })
  }
  const claims = [...reconciled.claims].sort((a, b) => byName(`${a.adapter}\0${a.facet}`, `${b.adapter}\0${b.facet}`))
  const clash = findClaimConflict(claims)
  if (clash !== null) {
    return conflict(
      `native names collide on ${clash.claim.adapter}: facet ${clash.claim.facet} (package ${clash.claim.package}) and facet ${clash.other.facet} (package ${clash.other.package})`,
      clash.claim.facet,
      clash.claim.adapter,
    )
  }
  for (const entry of pending) {
    if (!entry.retained) continue
    if (!claims.some((claim) => claim.adapter === entry.adapter && claim.facet === entry.facet)) {
      return conflict('retained claim missing from the reconciled set', entry.facet, entry.adapter)
    }
  }

  // 5. Recovery proof, activation approval.
  const recovered = new Set<string>()
  if (recovering) {
    const involvedBuilt = built.filter((entry) => involved.includes(entry.claim.adapter))
    const facets = [...new Set(involvedBuilt.map((entry) => entry.claim.facet))]
    if (!sameSet(approval.recovery?.facets ?? [], facets)) {
      return fail({
        code: 'recovery-refused',
        detail: `recovery scope must name exactly the declared facets: ${facets.join(', ') || '(none)'}`,
      })
    }
    for (const adapter of involved) {
      if (!involvedBuilt.some((entry) => entry.claim.adapter === adapter)) {
        return fail({
          code: 'recovery-refused',
          detail: `no declared release proves the files present for "${adapter}"`,
          adapter,
        })
      }
      const proof = proveOnDisk(
        checkout,
        adapter,
        involvedBuilt.filter((entry) => entry.claim.adapter === adapter),
      )
      if (proof !== null) return proof
    }
    for (const entry of involvedBuilt) recovered.add(`${entry.claim.adapter}\0${entry.claim.facet}`)
  }
  const candidates: NativeCandidate[] = built
    .filter((entry) => !entry.reused && !recovered.has(`${entry.claim.adapter}\0${entry.claim.facet}`))
    .map(({ claim }) => ({
      facet: claim.facet,
      adapter: claim.adapter,
      package: claim.package,
      version: claim.nativeVersion,
    }))
  if (candidates.length > 0 && !approval.activation) return fail({ code: 'approval-required', candidates })

  // 6. Package file writes: only absent, receipt-owned or exactly-recovered paths.
  const packages: FileMutation[] = []
  const inventories: PackageInventory[] = []
  for (const entry of built) {
    const observations: Mutable<PackageInventory['files'][number]>[] = []
    const owned = new Set(
      entry.reused || recovered.has(`${entry.claim.adapter}\0${entry.claim.facet}`)
        ? entry.claim.files.map((file) => file.path)
        : [],
    )
    for (const file of entry.files) {
      const path = join(
        checkout,
        ...NAMESPACE,
        entry.claim.adapter,
        ...entry.packagePath.split('/'),
        ...file.path.split('/'),
      )
      const inspected = inspect(path, checkout)
      if (!inspected.ok) return inspected
      const relative = `${nativeMarketplaceRelativeRoot(entry.claim.adapter)}/${entry.packagePath}/${file.path}`
      if (inspected.state.kind !== 'absent' && !owned.has(relative)) {
        return conflict(`unowned file occupies package path: ${relative}`, entry.claim.facet, entry.claim.adapter)
      }
      const mutation: FileMutation = {
        kind: 'write',
        path,
        boundary: checkout,
        expected: inspected.state,
        contents: file.contents,
        mode: file.mode,
      }
      observations.push({
        rel: file.path,
        path,
        observed: inspected.state,
        contents: file.contents,
        mode: file.mode,
      })
      if (!isNoOpMutation(mutation)) packages.push(mutation)
    }
    const inventory: PackageInventory = {
      adapter: entry.claim.adapter,
      facet: entry.claim.facet,
      root: join(checkout, ...NAMESPACE, entry.claim.adapter, ...entry.packagePath.split('/')),
      files: observations,
    }
    const drift = checkInventory(inventory, checkout, 'planned')
    if (drift !== null) return fail(drift)
    inventories.push(inventory)
  }

  // 7. Obsolete deletions: exactly the receipt-owned bytes and modes.
  const obsolete: FileMutation[] = []
  for (const claim of previous) {
    if (!available.has(claim.adapter)) continue
    if (claims.includes(claim)) continue
    for (const file of claim.files) {
      const path = join(checkout, ...file.path.split('/'))
      const inspected = inspect(path, checkout)
      if (!inspected.ok) return inspected
      const { state } = inspected
      if (state.kind === 'absent') continue
      if (state.mode !== file.mode || sha256Hex(state.contents) !== file.sha256) {
        return conflict(`owned package file changed before removal: ${file.path}`, claim.facet, claim.adapter)
      }
      obsolete.push({ kind: 'delete', path, boundary: checkout, expected: state })
    }
  }

  // 8. Receipt record, in the same batch.
  const receipt = receiptMutation(options, claims, recovering)
  if (!receipt.ok) return receipt

  const registrations: Registration[] = []
  for (const adapter of [...new Set([...previous, ...claims].map((claim) => claim.adapter))].sort(byName)) {
    if (!available.has(adapter)) continue
    const desiredClaims = claims.filter((claim) => claim.adapter === adapter)
    const priorClaims = recovering ? desiredClaims : previous.filter((claim) => claim.adapter === adapter)
    const targets = (list: readonly NativeClaim[]) => {
      const out: NativePluginTarget[] = []
      for (const claim of list) {
        const path = built.find((entry) => entry.claim === claim)?.packagePath ?? claimPackagePath(claim)
        if (path === null || path === undefined) return null
        out.push(toTarget(claim, path))
      }
      return out
    }
    const desiredTargets = targets(desiredClaims)
    const previousTargets = targets(priorClaims)
    if (desiredTargets === null || previousTargets === null) {
      return conflict('receipt claim has no provable package location', undefined, adapter)
    }
    registrations.push({
      adapter,
      request: {
        projectRoot: checkout,
        scope: 'project',
        desiredPlugins: desiredTargets,
        previousPlugins: previousTargets,
        marketplaceName: nativeMarketplaceName(checkout),
        marketplaceRoot: join(checkout, ...NAMESPACE, adapter),
      },
    })
  }

  const parts: PlanParts = {
    packages,
    obsolete,
    receipt: receipt.mutation,
    requireRegistered: recovering,
    checkout,
    inventories,
  }
  const assembled = await assemble(parts, registrations, capable)
  if (!assembled.ok) return assembled
  return { ok: true, plan: { action: assembled.action, claims, pending, registrations, parts } }
}

/**
 * Re-ask every adapter to plan its registration against the CURRENT documents.
 * Call at apply time: an MCP change to the same document (for example a
 * shared settings file) after the first plan makes that plan's `expected`
 * state stale; this builds the registration mutations again from what is
 * there now, keeping packages, deletions and the receipt as they were.
 */
export async function replanNativeRegistrations(
  plan: NativePluginPlan,
  adapters: readonly Adapter[],
): Promise<PlanNativePluginsResult> {
  const capable = new Map<string, NonNullable<Adapter['plugins']>>()
  for (const adapter of adapters) if (adapter.plugins) capable.set(adapter.name, adapter.plugins)
  const assembled = await assemble(plan.parts, plan.registrations, capable)
  if (!assembled.ok) return assembled
  return { ok: true, plan: { ...plan, action: assembled.action } }
}

async function assemble(
  parts: PlanParts,
  registrations: readonly Registration[],
  capable: ReadonlyMap<string, NonNullable<Adapter['plugins']>>,
): Promise<{ ok: true; action: FileMutationAction } | Failed> {
  const registered: FileMutation[] = []
  for (const registration of registrations) {
    const capability = capable.get(registration.adapter)
    if (!capability) {
      return fail({
        code: 'registration-failed',
        adapter: registration.adapter,
        detail: 'adapter with native plugin support is unavailable',
      })
    }
    let result: Awaited<ReturnType<typeof capability.planRegistration>>
    try {
      result = await capability.planRegistration(registration.request)
    } catch (error) {
      return fail({ code: 'registration-failed', adapter: registration.adapter, detail: errorMessage(error) })
    }
    if (!result.ok) {
      return fail({
        code: 'registration-failed',
        adapter: registration.adapter,
        detail: JSON.stringify(result.failure),
      })
    }
    if (result.action.kind === 'mutate') {
      if (parts.requireRegistered) {
        return fail({
          code: 'recovery-refused',
          detail: `native registration evidence for "${registration.adapter}" is incomplete or differs`,
          adapter: registration.adapter,
        })
      }
      for (const mutation of result.action.mutations) {
        // Adapter output is untrusted here: the path must be an absolute, normalized
        // strict descendant of the checkout, and the checkout (not the adapter's
        // own boundary) is the boundary the transaction enforces.
        const { path } = mutation
        if (
          !isAbsolute(path) ||
          normalize(path) !== path ||
          !isStrictlyInside(path, registration.request.projectRoot)
        ) {
          return fail({
            code: 'registration-failed',
            adapter: registration.adapter,
            detail: 'mutation outside project',
          })
        }
        registered.push({ ...mutation, boundary: registration.request.projectRoot })
      }
    }
  }
  const all = [...parts.packages, ...registered, ...parts.obsolete, ...(parts.receipt ? [parts.receipt] : [])]
  const [head, ...rest] = all
  return { ok: true, action: head ? { kind: 'mutate', mutations: [head, ...rest] } : { kind: 'unchanged' } }
}

function receiptMutation(
  options: PlanNativePluginsOptions,
  claims: readonly NativeClaim[],
  recovering: boolean,
): { ok: true; mutation: FileMutation | undefined } | Failed {
  const { checkout, receiptsDir, load, approval } = options
  const path = nativeReceiptPath(receiptsDir, checkout)
  let expected: FileState
  if (load.kind === 'unusable') {
    // An unusable receipt grants no authority. With no native work it stays untouched.
    if (claims.length === 0) return { ok: true, mutation: undefined }
    if (!recovering && approval.recovery === undefined) {
      return fail({
        code: 'recovery-required',
        detail: `receipt unusable: ${load.reason}; it is never overwritten without explicit recovery approval`,
      })
    }
    // Explicit recovery adopts only the exact regular file the load observed; it is never re-read.
    if (load.observed === undefined) {
      return fail({
        code: 'recovery-refused',
        detail: 'native receipt has no safe original snapshot (symlink or uninspectable path)',
      })
    }
    const current = inspectFileState(path)
    if (!current.ok) return fail({ code: 'io-failed', detail: describeInspectFailure(current.failure) })
    if (!sameState(current.state, load.observed)) {
      return fail({ code: 'recovery-refused', detail: 'native receipt changed since it was loaded' })
    }
    expected = load.observed
  } else expected = load.observed
  // Retiring the last claim keeps a valid empty receipt, so a completed retirement
  // stays distinguishable from a lost receipt while unrelated files remain. It owns
  // nothing; a project with no receipt (never installed native assets) is untouched.
  if (claims.length === 0 && load.kind !== 'loaded') {
    return {
      ok: true,
      mutation:
        expected.kind === 'regular-file' ? { kind: 'delete', path, boundary: receiptsDir, expected } : undefined,
    }
  }
  const next: NativeReceipt = { version: 1, checkout, claims }
  let contents: Uint8Array
  try {
    contents = new TextEncoder().encode(encodeNativeReceipt(next))
  } catch (error) {
    return conflict(errorMessage(error))
  }
  const mutation: FileMutation = { kind: 'write', path, boundary: receiptsDir, expected, contents }
  return { ok: true, mutation: isNoOpMutation(mutation) ? undefined : mutation }
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

function sameState(a: FileState, b: FileState): boolean {
  if (a.kind === 'absent' || b.kind === 'absent') return a.kind === b.kind
  return a.mode === b.mode && bytesEqual(a.contents, b.contents)
}

/**
 * The first physical entry under a package directory that is not a declared
 * file or one of its parent directories. Symlinks and special files are never
 * followed and are always undeclared. `null` means the directory is exact (or
 * absent); `undefined` means it could not be read.
 */
function firstUndeclared(inventory: PackageInventory): string | null | undefined {
  const files = new Set(inventory.files.map((file) => file.rel))
  const dirs = new Set<string>()
  for (const rel of files) {
    const parts = rel.split('/')
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
  }
  const visit = (dir: string, prefix: string): string | null | undefined => {
    let names: string[]
    try {
      names = readdirSync(dir).sort()
    } catch {
      return undefined
    }
    for (const name of names) {
      const rel = prefix ? `${prefix}/${name}` : name
      let stat: ReturnType<typeof lstatSync>
      try {
        stat = lstatSync(join(dir, name))
      } catch {
        return undefined
      }
      if (stat.isDirectory()) {
        if (!dirs.has(rel)) return `${rel}/`
        const inner = visit(join(dir, name), rel)
        if (inner !== null) return inner
      } else if (!(stat.isFile() && files.has(rel))) return rel
    }
    return null
  }
  let root: ReturnType<typeof lstatSync>
  try {
    root = lstatSync(inventory.root)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined
  }
  return root.isDirectory() ? visit(inventory.root, '') : '.'
}

/** Compare one package directory with its observation (`planned`) or its declared final state (`written`). */
function checkInventory(
  inventory: PackageInventory,
  checkout: string,
  stage: 'planned' | 'written',
): NativePluginFailure | null {
  const refuse = (detail: string): NativePluginFailure => ({
    code: 'conflict',
    detail,
    facet: inventory.facet,
    adapter: inventory.adapter,
  })
  const extra = firstUndeclared(inventory)
  if (extra === undefined)
    return { code: 'io-failed', detail: `cannot read native package directory ${inventory.root}` }
  if (extra !== null) return refuse(`undeclared entry in native package directory: ${extra}`)
  for (const file of inventory.files) {
    const inspected = inspect(file.path, checkout)
    if (!inspected.ok) return inspected.failure
    const { state } = inspected
    if (stage === 'planned') {
      if (!sameState(state, file.observed)) return refuse(`native package file changed since planning: ${file.rel}`)
    } else if (
      state.kind !== 'regular-file' ||
      state.mode !== file.mode ||
      !bytesEqual(state.contents, file.contents)
    ) {
      return refuse(`native package file differs from the verified bytes or mode: ${file.rel}`)
    }
  }
  return null
}

/**
 * Re-verify every desired package directory. `planned` (before any native write,
 * including after the registration replan) requires each declared file to be
 * exactly as observed and nothing undeclared to exist; `written` (after the
 * package writes, before any registration is exposed) requires the exact
 * declared bytes and modes.
 */
export function checkNativePackageInventory(
  plan: NativePluginPlan,
  stage: 'planned' | 'written',
): NativePluginFailure | null {
  for (const inventory of plan.parts.inventories) {
    const failure = checkInventory(inventory, plan.parts.checkout, stage)
    if (failure !== null) return failure
  }
  return null
}

/** The plan's mutations after the package writes: registrations, obsolete deletions, receipt. */
export function nativeActionAfterPackages(plan: NativePluginPlan): FileMutationAction {
  const rest =
    plan.action.kind === 'mutate' ? plan.action.mutations.filter((m) => !plan.parts.packages.includes(m)) : []
  const [head, ...tail] = rest
  return head ? { kind: 'mutate', mutations: [head, ...tail] } : { kind: 'unchanged' }
}

/**
 * Prove that what is on disk under one adapter's packages is exactly the
 * verified variants: same paths, bytes and modes, and nothing extra.
 */
function proveOnDisk(checkout: string, adapter: string, entries: readonly Built[]): Failed | null {
  const root = join(checkout, ...NAMESPACE, adapter, 'packages')
  const onDisk = walk(root)
  if (onDisk === null)
    return fail({ code: 'io-failed', detail: `cannot read ${nativeMarketplaceRelativeRoot(adapter)}/packages` })
  const expected = new Map<string, Built['files'][number]>()
  for (const entry of entries) {
    for (const file of entry.files) expected.set(`${entry.packagePath.slice('packages/'.length)}/${file.path}`, file)
  }
  for (const path of onDisk) {
    if (!expected.has(path)) {
      return fail({ code: 'recovery-refused', detail: `unproven file under ${adapter} packages: ${path}`, adapter })
    }
  }
  for (const [path, file] of expected) {
    const inspected = inspect(join(root, ...path.split('/')), checkout)
    if (!inspected.ok) return inspected
    const { state } = inspected
    if (state.kind === 'absent') {
      return fail({ code: 'recovery-refused', detail: `owned file missing for ${adapter}: ${path}`, adapter })
    }
    if (state.mode !== file.mode || !bytesEqual(state.contents, file.contents)) {
      return fail({ code: 'recovery-refused', detail: `file bytes or mode differ for ${adapter}: ${path}`, adapter })
    }
  }
  return null
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a)
  return left.size === new Set(b).size && b.every((value) => left.has(value))
}
