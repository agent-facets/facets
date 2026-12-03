import { dirname, join } from 'node:path'
import type { Adapter } from '@agent-facets/adapter'
import { fileStatesEqual, inspectFileState, isNonEmpty } from '@agent-facets/common'
import type { PlannedServerConfiguration, SupportedLockfile } from '@agent-facets/protocol'
import {
  CURRENT_LOCKFILE_VERSION,
  LOCKFILE_VERSION_0_2,
  LOCKFILE_VERSION_0_3,
  LOCKFILE_VERSION_0_4,
  preserveLockfileExtensions,
} from '@agent-facets/protocol'
import { type AdapterCompatibilityFailure, compatibilityFailureFor } from '../adapters/api-compatibility.ts'
import { batchResidue, FileTransaction, NO_ROLLBACK } from '../fs/index.ts'
import { FACETS_JSON_FILE, type NormalizedProjectManifest } from '../manifest/mutations.ts'
import { loadProjectManifest, manifestLoadFailure } from '../manifest/project-files.ts'
import type { AssetTakeoverResolver } from './asset-takeover.ts'
import { classifyOutcome, facetConfigurationWork, NO_CONFIGURATION_WORK } from './classify-outcome.ts'
import { type CollisionResolver, compose } from './commit/compose.ts'
import { applyManifestWritePolicy, mergeOperationIntoManifest } from './commit/delta.ts'
import { removedFacetOutcomes } from './commit/drift-removal.ts'
import { finalizeMaterializationIntent, type PrunedOverride } from './commit/finalize-intent.ts'
import { installFacets } from './commit/install-loop.ts'
import { buildPreviousOwnership, obsoleteOwnership } from './commit/ownership.ts'
import { resolveAll } from './commit/resolve-all.ts'
import {
  buildPreviousMcpOwnership,
  claimsByFacet,
  obsoleteMcpOwnership,
  previouslyOwnedServerNames,
} from './commit/server-ownership.ts'
import {
  buildUpdatedReceipt,
  commitProjectFiles,
  describeUnpersistedReceipt,
  type LockedSetCommit,
} from './commit/tri-write.ts'
import { checkFrozenConsistency } from './frozen-gates.ts'
import { acquireInstallLock } from './lockfile-guard.ts'
import { FACETS_LOCK_FILE, loadLockfile } from './lockfile-io.ts'
import { deleteObsoleteAssets } from './materialize.ts'
import { materializeFailureToRunInstall } from './materialize-failure.ts'
import { applyMcpServers } from './mcp/apply.ts'
import { deriveMcpConsent, type McpConsentPolicy, settleMcpConsent } from './mcp/consent.ts'
import {
  classifyMcpConfigurations,
  classifyMcpDispositions,
  type McpConfigurationOutcome,
  type McpConsentOutcome,
  type McpInstallOutcomes,
  mcpIntentBaseline,
  NO_MCP_OUTCOMES,
  type PrunedServerIntent,
  summarizeMcpConsentRequest,
} from './mcp/outcomes.ts'
import { prepareMcpServers } from './mcp/prepare.ts'
import {
  loadNativeReceipt,
  type NativeClaim,
  type NativeReceiptLoad,
  nativeReceiptPath,
  sha256Hex,
} from './native-plugin-receipt.ts'
import type { NativeVariant } from './native-plugin-source.ts'
import {
  checkNativePackageInventory,
  type NativeFacetInput,
  type NativePluginFailure,
  type NativePluginPlan,
  nativeActionAfterPackages,
  nativeMarketplaceRelativeRoot,
  planNativePlugins,
  replanNativeRegistrations,
} from './native-plugins.ts'
import { ownEntry } from './own-entry.ts'
import { readProjectReceipt } from './receipt.ts'
import { refineRemoval } from './remove/refine.ts'
import { rollbackAndFail, summarize } from './run-install-support.ts'
import type {
  FacetOutcome,
  InstallOperation,
  NativeInstallOutcome,
  NativePluginApproval,
  RemovalMigrationContext,
  RunInstallFailure,
  RunInstallOptions,
  RunInstallResult,
  StageEvent,
} from './types.ts'

/**
 * The interaction capabilities this operation may use.
 *
 * Frozen reproduction is the one arm that cannot carry a collision or
 * takeover resolver at all, so this is a read of the type rather than a
 * policy decision: there is nothing to ignore, because there was nothing
 * the caller could have supplied.
 */
function interactionsOf(operation: InstallOperation): {
  resolveCollisions: CollisionResolver | undefined
  mcpConsent: McpConsentPolicy
  resolveAssetTakeover: AssetTakeoverResolver | undefined
} {
  // Absent consent means "this caller cannot answer", which is what makes
  // failing with the complete request the default rather than a special case.
  if (operation.kind === 'reproduce' && operation.frozen) {
    return {
      resolveCollisions: undefined,
      mcpConsent: operation.mcpConsent ?? { kind: 'unavailable' },
      resolveAssetTakeover: undefined,
    }
  }
  return {
    resolveCollisions: operation.resolveCollisions,
    mcpConsent: operation.mcpConsent ?? { kind: 'unavailable' },
    resolveAssetTakeover: operation.resolveAssetTakeover,
  }
}

/**
 * Why a removal had to resolve its remaining facets, when the reason is that
 * their lockfile predates server inventory.
 *
 * Derived from the request and the loaded documents rather than from the
 * refinement's reason: a missing or pre-configuration receipt stops the
 * refinement before it ever reaches the inventory check, yet the removal
 * still needs verified content to write `0.4`.
 */
function removalMigrationOf(
  operation: InstallOperation,
  lockfileExisted: boolean,
  previousLockfile: SupportedLockfile,
  desiredFacets: Readonly<Record<string, unknown>>,
): RemovalMigrationContext | undefined {
  if (operation.kind !== 'remove' || !lockfileExisted) return undefined
  if (Object.keys(desiredFacets).length === 0) return undefined
  const { lockfileVersion } = previousLockfile
  if (lockfileVersion !== LOCKFILE_VERSION_0_2 && lockfileVersion !== LOCKFILE_VERSION_0_3) return undefined
  return { reason: 'remaining-server-inventory-unavailable', lockfileVersion, requiredVersion: LOCKFILE_VERSION_0_4 }
}

/**
 * Run the install pipeline for a project — the commit orchestrator.
 *
 * One orchestrator behind three front doors (add, remove, install). The
 * delta is merged in memory; then either
 *
 *   - a non-frozen removal-only delta that this machine's receipt already
 *     witnesses for every remaining facet is refined without resolution, or
 *   - every desired facet is resolved through the commit-phase machinery in
 *     `install/commit/`.
 *
 * Either way, drift is removed against the machine-local receipt and the
 * manifest + lockfile + receipt are written together at the end.
 *
 * Always returns; never throws. Failures are reported via
 * `result.failure`; rollback status via `result.rollback`.
 */
export async function runInstall(opts: RunInstallOptions): Promise<RunInstallResult> {
  const { projectRoot, adapters, signal, operation } = opts
  const onStage = opts.onStage ?? noopStage
  const onLog = opts.onLog ?? noopLog
  const frozenLockfile = operation.kind === 'reproduce' && operation.frozen
  const { resolveCollisions, mcpConsent, resolveAssetTakeover } = interactionsOf(operation)

  // 1. Acquire the install lock BEFORE reading anything a commit is derived
  //    from. Reading first left a window in which a concurrent operation
  //    could commit: this run would then merge against a snapshot taken
  //    before that commit existed and write it back over the top. Lock
  //    contention is therefore the only outcome that can precede the lock,
  //    which also keeps "another operation owns this project" distinct from
  //    "this project's state is unusable".
  const lockResult = acquireInstallLock(projectRoot)
  if (!lockResult.ok) {
    onStage({ kind: 'install-complete', outcome: 'failure' })
    return {
      ok: false,
      failure: { code: 'LOCK_HELD', path: lockResult.path, heldByPid: lockResult.heldByPid },
      rollback: { kind: 'not-needed', reason: 'pre-lock' },
    }
  }
  const installLock = lockResult.lock

  try {
    // 2. Load facets.json, now under the lock. When the delta carries
    //    additions and no manifest exists yet, start from an empty skeleton —
    //    the manifest will be created as part of the transactional write.
    //    Without a delta, a missing manifest is still a hard error (plain
    //    `facet install` with nothing to install).
    const manifestResult = loadProjectManifest(projectRoot)
    if (!manifestResult.ok) {
      // Routed through the shared classifier rather than re-branched here, so
      // the orchestrator and the two prepare phases cannot disagree about
      // which load failures are "repair the document" and which are "this CLI
      // is too old" — the distinction the CLI's remedy depends on.
      const loadFailure = manifestLoadFailure(projectRoot, manifestResult)
      if (loadFailure.reason === 'manifest-unsupported-version') {
        return failureNoMutation({
          code: 'FACETS_JSON_UNSUPPORTED_VERSION',
          path: loadFailure.path,
          observed: loadFailure.observed,
          supported: loadFailure.supported,
        })
      }
      return failureNoMutation({
        code: 'FACETS_JSON_INVALID',
        path: join(projectRoot, FACETS_JSON_FILE),
        error: loadFailure.error,
      })
    }
    if (!manifestResult.existed && operation.kind !== 'add') {
      return failureNoMutation({ code: 'FACETS_JSON_NOT_FOUND', path: join(projectRoot, FACETS_JSON_FILE) })
    }
    const projectManifest: NormalizedProjectManifest = manifestResult.manifest

    // 3. Load existing lockfile (or skeleton).
    const lockfileResult = loadLockfile(projectRoot)
    if (!lockfileResult.ok) {
      return failureNoMutation({
        code: 'LOCKFILE_INVALID',
        path: join(projectRoot, FACETS_LOCK_FILE),
        error: lockfileResult.error,
      })
    }
    // The loaded document, at whatever version it was written. Both arms
    // carry a validated lockfile; the `existed` tag only distinguishes "read
    // from disk" from "bootstrapped empty at the current version".
    const previousLockfile = lockfileResult.parsed.lockfile

    // 3a. Stale-plan gate. An update was reviewed against specific bytes
    //     while this process held no lock; if the project moved since, the
    //     plan describes something that no longer exists and applying it
    //     would merge a user's decision into state they never saw.
    //
    //     This is the earliest point the check can run — both files are now
    //     loaded — and it deliberately runs before everything observable
    //     that follows: the receipt anomaly warnings below, the
    //     `install-start` event, and every byte of network, cache, prompt,
    //     and transaction work after that. A withdrawn plan should cost the
    //     user a message, not a progress bar and a download.
    //
    //     The comparison is against the exact bytes, not the parsed meaning:
    //     the write preconditions later in this run are byte-level too, and
    //     a plan built from bytes someone has since replaced is stale even
    //     if the replacement happens to parse the same.
    if (operation.kind === 'update') {
      const moved: Array<'manifest' | 'lockfile'> = []
      if (!fileStatesEqual(operation.snapshot.manifestState, manifestResult.state)) moved.push('manifest')
      if (!fileStatesEqual(operation.snapshot.lockfileState, lockfileResult.state)) moved.push('lockfile')
      if (isNonEmpty(moved)) {
        return failureNoMutation({ code: 'UPDATE_PLAN_STALE', files: moved })
      }
    }

    // Load the machine-local receipt — the only thing that can witness what
    // THIS machine materialized, and therefore the only authority for
    // deletion. An unusable receipt claims nothing rather than borrowing the
    // lockfile's claims. Invalid asset entries (escape paths) are reported and
    // skipped — the rest of the receipt is still processed (W2 / design D6).
    const receiptRead = readProjectReceipt(projectRoot)
    if (!receiptRead.ok) {
      return failureNoMutation({ code: 'LOCKFILE_WRITE_FAILED', path: projectRoot, cause: receiptRead.cause })
    }
    const receiptState = receiptRead.state
    const receiptPath = receiptState.kind === 'loaded' ? receiptState.record.path : receiptRead.canonical
    const receiptTarget = { path: receiptRead.path, canonical: receiptRead.canonical, file: receiptRead.file }
    // The native ownership receipt is a separate record under the same
    // receipts directory. Loaded under the lock, so its observed bytes are the
    // precondition of the one batch that rewrites it.
    const nativeCheckout = receiptRead.canonical
    const nativeReceiptsDir = dirname(receiptRead.path)
    const nativeLoad = loadNativeReceipt(nativeReceiptPath(nativeReceiptsDir, nativeCheckout), nativeCheckout)
    const nativeApproval = approvalOf(operation.nativeApproval)
    if (receiptState.kind === 'loaded') {
      for (const invalid of receiptState.invalidEntries) {
        if (invalid.kind === 'asset') {
          onLog(
            () => `[warn] receipt asset entry rejected for ${invalid.facet}: "${invalid.asset}" (${invalid.reason})`,
          )
          onStage({ kind: 'receipt-invalid-asset', facet: invalid.facet, asset: invalid.asset, reason: invalid.reason })
          continue
        }
        onLog(
          () => `[warn] receipt server claim rejected for ${invalid.facet}: "${invalid.server}" (${invalid.reason})`,
        )
        onStage({
          kind: 'receipt-invalid-configuration',
          facet: invalid.facet,
          server: invalid.server,
          reason: invalid.reason,
        })
      }
    } else if (receiptState.reason !== 'missing') {
      // A receipt that exists but cannot be read is an anomaly with a large
      // consequence: every identity this machine had tracked is now untracked,
      // so nothing can be cleaned up and this run's record starts from scratch.
      // `missing` is silent by contrast — that is just a first operation.
      onLog(() => `[warn] install receipt unreadable (${receiptState.reason}); nothing on disk is tracked`)
      onStage({ kind: 'receipt-unavailable', reason: receiptState.reason })
    }

    // 3b. Adapter SDK API preflight — defense-in-depth behind the
    //     command-level fail-closed load. Runs on the no-mutation path
    //     before the per-facet loop, which also precedes any Git/local
    //     facet build, drift removal, and every materialization write.
    //     Collects every incompatible adapter, not just the first.
    const incompatibleAdapters: AdapterCompatibilityFailure[] = []
    for (const adapter of adapters) {
      const incompatibility = compatibilityFailureFor(adapter.name, adapter.apiVersion)
      if (incompatibility !== null) incompatibleAdapters.push(incompatibility)
    }
    if (incompatibleAdapters.length > 0) {
      return failureNoMutation({ code: 'ADAPTER_INCOMPATIBLE', failures: incompatibleAdapters })
    }

    // 4. Frozen-lockfile gate. A frozen run is only constructible as a
    //    reproduction, so there is nothing to check about the operation
    //    itself here. The drift preflight runs before any mutation/journal
    //    entry so drift leaves the project untouched: every manifest facet
    //    MUST have a lockfile entry whose version satisfies its specifier.
    //
    //    Frozen consistency BEFORE cleanup (design D10, task 9.5): this gate
    //    completes — on the no-mutation path — before the receipt-driven
    //    drift removal at step 6 runs. `detectLockfileDrift` surfaces an
    //    `orphaned` lockfile entry (pinned in the lockfile, absent from the
    //    manifest) as drift here, so a frozen install rejecting an orphan
    //    fails BEFORE cleanup deletes any materialized asset. Without this,
    //    the drift-removal loop would delete the orphan's assets while the
    //    frozen lockfile write is skipped, leaving adapter state mutated and
    //    the stale entry on disk. Receipt-only orphans (present in the
    //    receipt but not the lockfile) are not lockfile drift and are cleaned
    //    up normally under frozen — only the receipt is rewritten.
    const merged = mergeOperationIntoManifest(projectManifest.facets, operation)
    if (frozenLockfile) {
      const inconsistent = checkFrozenConsistency({
        facets: projectManifest.facets,
        previousLockfile,
        lockfileVersion: lockfileResult.parsed.lockfileVersion,
        lockfileExisted: lockfileResult.existed,
      })
      if (inconsistent !== null) {
        return failureNoMutation(inconsistent)
      }
    }

    // 5. Removal without resolution.
    //
    //    Removing a facet asks only about state this machine already has, so
    //    when local state answers it for every REMAINING facet, nothing is
    //    fetched, rebuilt, or reverified. That is what makes removal work with
    //    a cold cache and an unreachable registry — previously only the facet
    //    being removed enjoyed that guarantee, while an unrelated remaining
    //    facet being unavailable failed the whole operation.
    //
    //    "Local state" means the receipt, not the lockfile. Writing nothing is
    //    only safe when every remaining materialization is TRACKED — witnessed
    //    by this machine's own record. When it is not — a remaining facet was
    //    never locked or never recorded, its entry drifted, the locked set
    //    collides, or the manifest declares intent the lockfile does not
    //    record — the ordinary pipeline runs instead, materializes the
    //    remaining desired state, and only then claims it.
    //
    //    The route is chosen from the REQUEST: any delta that carries only
    //    removals may be answered locally. Gating on how many of those names
    //    still exist under the lock would send the fully-absent case — every
    //    requested name already gone, which is precisely the state a
    //    concurrent removal leaves behind — down the resolve path to fetch
    //    every unrelated facet in the project for an operation with nothing
    //    to do.
    //
    //    Which requested removals actually APPLY is a separate question,
    //    answered here from the manifest loaded under the lock and used only
    //    for reporting. A name absent under the lock removes nothing (the
    //    merge already treats it as a no-op), and a name a concurrent commit
    //    declared after a caller's pre-lock validation is still removed,
    //    because the request rather than a stale snapshot reached the delta.
    const effectiveRemovals =
      operation.kind === 'remove'
        ? operation.removals.filter((removal) => ownEntry(projectManifest.facets, removal.facetName) !== undefined)
        : []
    const refinement =
      operation.kind === 'remove'
        ? refineRemoval({
            desiredFacets: merged.desiredFacets,
            previousLockfile,
            lockfileExisted: lockfileResult.existed,
            receiptState,
          })
        : null
    if (refinement !== null && refinement.kind === 'not-applicable') {
      onLog(() => `[verbose] removal needs full resolution (${refinement.reason.code})`)
      onStage({ kind: 'removal-resolution-required', reason: refinement.reason.code })
    }

    // Remaining native claims must be provable from the bytes the receipt
    // owns, because a refined removal resolves nothing. When they are not,
    // the ordinary path re-resolves and re-verifies them instead.
    const carriedNative =
      refinement !== null && refinement.kind === 'refined'
        ? carriedNativeInputs(nativeLoad, nativeCheckout, new Set(Object.keys(merged.desiredFacets)))
        : null
    if (refinement !== null && refinement.kind === 'refined' && carriedNative === null) {
      onLog(() => '[verbose] removal needs full resolution (native-ownership-unverifiable)')
    }

    if (refinement !== null && refinement.kind === 'refined' && carriedNative !== null) {
      const refined = refinement.refinement
      onStage({ kind: 'install-start', totalFacets: effectiveRemovals.length })

      // Cancellation checkpoint, before the journal opens and before the
      // delete pass — the same boundary the resolve path checks at. Without
      // it this branch accepted `signal` and never read it, so Ctrl-C during
      // a removal still deleted assets and committed the manifest.
      if (signal?.aborted) {
        return failureNoMutation({ code: 'ABORTED' })
      }

      // Configuration cleanup is prepared here, on the no-mutation path, for
      // the same reason the resolve path prepares before its journal opens.
      //
      // The request is deliberately asymmetric: nothing is desired, and the
      // owned set is narrowed to exactly the identities this removal is
      // authorized to delete. A retained identity therefore appears in
      // neither list, which is how an adapter is told to leave it alone. No
      // consent is asked for either — removal withdraws authorization, it
      // never grants it.
      const refinedMcp = await prepareMcpServers({
        projectRoot,
        adapters,
        configurations: [],
        obsolete: refined.obsoleteConfigurations,
        previouslyOwnedNames: refined.obsoleteConfigurations.map((ownership) => ownership.effectiveName),
        onLog,
      })
      if (!refinedMcp.ok) {
        return failureNoMutation(refinedMcp.failure)
      }

      // Preparation is asynchronous and reads every selected adapter's native
      // configuration, so an interrupt can land inside it. Without this second
      // checkpoint the next observation is after the delete pass, which turns
      // "nothing was written" into "the project was restored" for a Ctrl-C
      // that arrived while the run was still read-only.
      if (signal?.aborted) {
        return failureNoMutation({ code: 'ABORTED' })
      }

      // Retire only what this machine's receipt claims for the removed
      // facets; every remaining claim is carried forward from its own owned
      // bytes. Removal never grants activation.
      const refinedNative = await planNativePlugins({
        checkout: nativeCheckout,
        receiptsDir: nativeReceiptsDir,
        load: nativeLoad,
        adapters,
        desired: carriedNative,
        approval: { activation: false, ...(nativeApproval.recovery ? { recovery: nativeApproval.recovery } : {}) },
      })
      if (!refinedNative.ok) {
        return failureNoMutation({ code: 'NATIVE_PLUGINS_REFUSED', failure: refinedNative.failure })
      }

      // The steps below mirror the resolve path's Apply and commit, minus the
      // write pass: nothing is materialized, because refinement has confirmed
      // every remaining asset is already on disk under the identity it keeps.
      // Keep the two in step.
      //
      // The ownership index comes back from the refinement rather than being
      // rebuilt here: the gates that authorized this path were checked against
      // that index, and a second build could only differ by disagreeing with
      // the decision already made.
      const transaction = new FileTransaction()
      const previousOwnership = refined.previousOwnership
      const removed = removedFacetOutcomes({ desiredFacets: merged.desiredFacets, receiptState, previousLockfile })
      for (const outcome of removed) {
        // Only a tracked removal has cleanup to announce; `removed-untracked`
        // deletes nothing, so reporting progress against it would be a lie.
        if (outcome.kind !== 'removed') continue
        onStage({ kind: 'drift-removal', facet: outcome.name, oldVersion: outcome.oldVersion })
      }

      const obsolete = obsoleteOwnership(previousOwnership, refined.materialized)
      const deletion = await deleteObsoleteAssets({
        projectRoot,
        adapters: [...adapters],
        obsolete,
        transaction,
        onLog,
      })
      if (!deletion.ok) {
        const failure = materializeFailureToRunInstall(deletion.facets[0] ?? '', deletion.failure)
        return rollbackAndFail(transaction, failure, onLog)
      }

      // Remove the obsolete native entries, journaled with their exact prior
      // bytes like every other configuration write.
      const refinedApplied = await applyMcpServers({
        prepared: refinedMcp.prepared,
        transaction,
        signal,
        onLog,
      })
      if (!refinedApplied.ok) {
        return rollbackAndFail(transaction, refinedApplied.failure, onLog)
      }
      const refinedNativeApplied = await applyNativePlugins(refinedNative.plan, adapters, transaction)
      if (!refinedNativeApplied.ok) {
        return rollbackAndFail(transaction, refinedNativeApplied.failure, onLog)
      }

      // Second checkpoint: the deletes are done and the tri-write is next, so
      // an abort arriving now must undo them rather than commit on top. The
      // last safe moment — the tri-write is the transaction boundary, and the
      // journal cannot undo a committed one.
      if (signal?.aborted) {
        return rollbackAndFail(transaction, { code: 'ABORTED' }, onLog)
      }

      const newLockfile = preserveLockfileExtensions(previousLockfile, {
        lockfileVersion: CURRENT_LOCKFILE_VERSION,
        facets: refined.facetEntries,
      })
      const prunedIntent = finalizeMaterializationIntent(
        merged.desiredFacets,
        refined.overrides,
        refined.staleOverrides,
      )
      const committed = commitProjectFiles({
        projectRoot,
        manifestDocument: projectManifest.document,
        desiredFacets: merged.desiredFacets,
        lockedSet: { kind: 'write', newLockfile },
        // Nothing was written, so the receipt can only be PRUNED — never
        // re-derived from lockfile entries this run did not apply.
        newReceipt: buildUpdatedReceipt(receiptPath, { kind: 'carried-forward', facets: refined.receiptFacets }),
        manifestState: manifestResult.state,
        lockfileState: lockfileResult.state,
        receipt: receiptTarget,
        transaction,
        onLog,
      })
      if (!committed.ok) {
        return rollbackAndFail(transaction, committed.failure, onLog)
      }
      onStage({ kind: 'lockfile-write', path: join(projectRoot, FACETS_LOCK_FILE) })
      for (const entry of prunedIntent) {
        onStage({
          kind: 'stale-override-pruned',
          facet: entry.facet,
          contribution: entry.contribution,
          authoredName: entry.authoredName,
        })
      }

      // Removal reconciles ownership without resolving anything, so it has no
      // declarations to report a disposition for and no approval to record.
      // What it does have is the native entries it just dropped.
      const refinedOutcomes: McpInstallOutcomes = {
        ...NO_MCP_OUTCOMES,
        configurations: classifyMcpConfigurations({
          configurations: [],
          previousOwnership: refined.previousMcpOwnership,
          prepared: refinedMcp.prepared,
        }),
        prunedIntent: prunedServerIntent(prunedIntent),
      }
      reportMcpConfigured(refinedOutcomes.configurations)
      onStage({ kind: 'install-complete', outcome: 'success' })

      const perFacetOutcomes = [...refined.outcomes, ...removed]
      return {
        ok: true,
        lockfile: newLockfile,
        summary: summarize(perFacetOutcomes, 0, deletion.deleted, refinedOutcomes),
        perFacet: perFacetOutcomes,
        mcp: refinedOutcomes,
        ...nativeOutcomeField(refinedNative.plan, nativeLoad, adapters),
      }
    }

    onStage({ kind: 'install-start', totalFacets: Object.keys(merged.desiredFacets).length })

    // 6. Resolve every desired facet. Nothing is written during this phase,
    //    so a failure here still leaves the project untouched — which is
    //    why it reports through the no-mutation helper and why no journal
    //    exists yet.
    const resolution = await resolveAll({
      desiredFacets: merged.desiredFacets,
      intents: merged.intents,
      previousLockfile,
      projectRoot,
      adapters,
      frozenLockfile,
      signal,
      onStage,
      onLog,
    })
    if (!resolution.ok) {
      const failed = await failureNoMutation(resolution.failure)
      // A removal sent here only because its remaining facets predate server
      // inventory would otherwise report, say, an unreachable registry with no
      // hint of why a removal needed one. The cause stays the failure; this
      // only says why resolution ran.
      const removalMigration = removalMigrationOf(
        operation,
        lockfileResult.existed,
        previousLockfile,
        merged.desiredFacets,
      )
      if (!failed.ok && removalMigration !== undefined) return { ...failed, removalMigration }
      return failed
    }
    const { resolved } = resolution.value

    // 7. Compose the global plan. Still no journal and still nothing
    //    written: a collision, an invalid alias, or a cancelled resolution
    //    leaves the project exactly as it was.
    const composed = await compose({
      resolved,
      desiredFacets: merged.desiredFacets,
      frozenLockfile,
      resolveCollisions,
      onStage,
    })
    if (!composed.ok) {
      return failureNoMutation(composed.failure)
    }
    const plan = composed.plan

    // Frozen server intent needs no check here. A `0.4` lockfile's stale,
    // colliding, and drifted server intent was refused before fetch from its
    // locked inventory, and resolution then reconciled that inventory against
    // the verified content. A legacy lockfile with any server override was
    // refused before fetch for format capability, and one without overrides
    // has no server intent to be stale.

    // 7a. The MCP configuration ownership index, built from the receipt
    //     STATE. Needed here — before the journal — because both remaining
    //     pre-mutation steps read it: preparation needs the exact set of
    //     effective names an adapter is authorized to remove, and consent
    //     needs the approval evidence recorded at each identity. A receipt
    //     that predates configuration claims yields an empty index, which is
    //     the safe answer in both directions: nothing is deletable, and every
    //     declaration needs approval.
    const previousMcpOwnership = buildPreviousMcpOwnership(receiptState)
    const obsoleteConfigurations = obsoleteMcpOwnership(previousMcpOwnership, plan.mcpServers.configurations)

    // 7b. Verify every selected adapter can do this project's MCP work, then
    //     ask each to prepare its complete native change read-only. Both run
    //     on the no-mutation path, before the journal and before any prompt:
    //     an unsupported adapter must not consume an approval it cannot
    //     honor, and a user cannot be asked to approve a change nothing has
    //     computed yet.
    const preparedMcp = await prepareMcpServers({
      projectRoot,
      adapters,
      configurations: plan.mcpServers.configurations,
      obsolete: obsoleteConfigurations,
      previouslyOwnedNames: previouslyOwnedServerNames(previousMcpOwnership),
      onLog,
    })
    if (!preparedMcp.ok) {
      return failureNoMutation(preparedMcp.failure)
    }

    // Same checkpoint as the refined path, and for the same reason. The
    // existing check below covers only an abort during the approval screen, so
    // an operation whose consent was already satisfied went from this
    // asynchronous read straight into the journal and the delete pass.
    if (signal?.aborted) {
      return failureNoMutation({ code: 'ABORTED' })
    }

    // 7b'. Native plugin planning, read-only and before any prompt: a refusal
    //      (missing approval, conflict, a claim held by an unavailable host)
    //      must cost nothing, and the user is not asked about MCP for an
    //      operation that cannot proceed.
    const nativePlanned = await planNativePlugins({
      checkout: nativeCheckout,
      receiptsDir: nativeReceiptsDir,
      load: nativeLoad,
      adapters,
      desired: resolved
        .filter((record) => record.native.size > 0)
        .map((record) => ({ facet: record.facet, version: record.version, variants: record.native })),
      approval: nativeApproval,
    })
    if (!nativePlanned.ok) {
      return failureNoMutation({ code: 'NATIVE_PLUGINS_REFUSED', failure: nativePlanned.failure })
    }
    if (signal?.aborted) {
      return failureNoMutation({ code: 'ABORTED' })
    }

    // 7c. MCP configuration consent. Approval authorizes execution — a
    //     command this machine will hand a tool to run, or an endpoint it
    //     will connect to — so it is asked per machine, from the receipt's
    //     own approval evidence, and never inherited from a teammate's
    //     commit. Still before the journal: declining costs nothing to undo.
    const consent = deriveMcpConsent({
      configurations: plan.mcpServers.configurations,
      previousOwnership: previousMcpOwnership,
      prepared: preparedMcp.prepared,
    })
    let mcpConsentOutcome: McpConsentOutcome = { kind: 'not-required' }
    if (consent.kind === 'required') {
      // Frozen mode reproduces recorded intent and must never collect a new
      // decision, not even from a human at a terminal. The CLI already
      // withholds the resolver; this is the defense-in-depth half, mirroring
      // the collision resolver's own frozen guard.
      const policy: McpConsentPolicy =
        frozenLockfile && mcpConsent.kind === 'interactive' ? { kind: 'unavailable' } : mcpConsent
      const summary = summarizeMcpConsentRequest(consent.request)
      onStage({ kind: 'mcp-consent-required', request: summary })
      const settled = await settleMcpConsent(policy, consent.request)
      if (settled.kind === 'unavailable') {
        return failureNoMutation({ code: 'MCP_CONSENT_REQUIRED', request: consent.request })
      }
      // An abort arriving while the screen was open settles it as declined;
      // the signal is the honest account of what happened, so it is read
      // first rather than adding a third decision arm for the same fact.
      if (signal?.aborted) {
        return failureNoMutation({ code: 'ABORTED' })
      }
      if (settled.kind === 'declined') {
        onStage({ kind: 'mcp-consent-declined' })
        return failureNoMutation({ code: 'MCP_CONSENT_DECLINED', request: summary })
      }
      // `preapproved` is the only arm that answers without asking, so it is
      // the only one that can report an approval nobody read.
      const via = policy.kind === 'preapproved' ? 'preapproved' : 'interactive'
      onStage({ kind: 'mcp-consent-accepted', via })
      mcpConsentOutcome = { kind: 'accepted', via, request: summary }
    }

    // 7. The first mutation is now imminent, so the rollback ledger opens
    //    here. Every entry it accumulates corresponds to a write that
    //    actually happened.
    const transaction = new FileTransaction()

    // 7a. Index what this machine can PROVE it has, keyed by EFFECTIVE adapter
    //     identity rather than by facet. Both halves of Apply read it: the
    //     delete pass to find owned identities nothing wants any more, the
    //     write pass to learn which owned companion paths a replacement may
    //     remove. Built from the receipt STATE alone — the desired set
    //     authorizes writes, but only this index authorizes deletion, and an
    //     unusable receipt yields an empty index by construction.
    const previousOwnership = buildPreviousOwnership(receiptState)

    // 7b. Facets being dropped, for the summary. Computed before the delete
    //     pass so the progress events precede the work they describe; the
    //     deletion itself is global, not per facet.
    const removedOutcomes = removedFacetOutcomes({
      desiredFacets: merged.desiredFacets,
      receiptState,
      previousLockfile,
    })
    for (const outcome of removedOutcomes) {
      // See the refined path: an untracked removal has no cleanup to report.
      if (outcome.kind !== 'removed') continue
      onStage({ kind: 'drift-removal', facet: outcome.name, oldVersion: outcome.oldVersion })
    }

    // 8. Apply, pass 1: delete every obsolete effective identity, once.
    //    Deletes precede writes globally so a name transferring between
    //    facets is never deleted after its new owner has written it, and an
    //    identity still claimed by any desired asset is retained outright.
    const obsolete = obsoleteOwnership(previousOwnership, plan.materialized)
    const deletion = await deleteObsoleteAssets({
      projectRoot,
      adapters: [...adapters],
      obsolete,
      transaction,
      onLog,
    })
    if (!deletion.ok) {
      const failure = materializeFailureToRunInstall(deletion.facets[0] ?? '', deletion.failure)
      return rollbackAndFail(transaction, failure, onLog)
    }

    if (signal?.aborted) {
      return rollbackAndFail(transaction, { code: 'ABORTED' }, onLog)
    }

    // 9. Apply, pass 2: write every desired asset under its effective name.
    const loop = await installFacets({
      resolved,
      plan,
      previousOwnership,
      projectRoot,
      adapters,
      transaction,
      // Frozen mode reproduces recorded intent and never collects a new
      // decision, so the gate is withheld and reconciliation continues
      // exactly as it did before — the same rule the collision resolver and
      // MCP consent follow.
      ...(resolveAssetTakeover && !frozenLockfile ? { resolveAssetTakeover } : {}),
      signal,
      onStage,
      onLog,
    })
    if (!loop.ok) {
      return rollbackAndFail(transaction, loop.failure, onLog)
    }
    const { newFacetEntries, assetWrites, totalAssets } = loop.value

    // 10. Apply every prepared native MCP plan, last of the mutations and
    //     immediately before the transaction commits. Each changed document
    //     is journaled with its exact prior bytes, so a tri-write failure or
    //     an abort arriving now walks configuration and assets back together
    //     in one LIFO replay.
    const appliedMcp = await applyMcpServers({
      prepared: preparedMcp.prepared,
      transaction,
      signal,
      onLog,
    })
    if (!appliedMcp.ok) {
      return rollbackAndFail(transaction, appliedMcp.failure, onLog)
    }

    // 10b. Native plugin packages, host registrations, obsolete deletions and
    //      the ownership receipt: one batch, applied after MCP so a document
    //      both domains touch is re-planned from what MCP just wrote. A
    //      failure anywhere in it, or in the project write that follows,
    //      walks every journaled change back together.
    const appliedNative = await applyNativePlugins(nativePlanned.plan, adapters, transaction)
    if (!appliedNative.ok) {
      return rollbackAndFail(transaction, appliedNative.failure, onLog)
    }

    // What this run actually reconciled. Every active configuration was —
    // each adapter either wrote it or proved the native state already matched
    // — and approval for all of them was obtained above, which is what makes
    // a claim assert two true things rather than one.
    //
    // Zero capable adapters with a non-empty desired set is not that: nothing
    // reconciled it, so nothing may claim it.
    const reconciledServerConfigurations: readonly PlannedServerConfiguration[] =
      preparedMcp.prepared.length > 0 ? plan.mcpServers.configurations : []

    if (signal?.aborted) {
      return rollbackAndFail(transaction, { code: 'ABORTED' }, onLog)
    }

    // 9. Transactional tri-write: manifest + lockfile + receipt (receipt
    //    only under frozen). The manifest-write policy (bare → pin,
    //    explicit → verbatim) is applied just before the write.
    //
    //    Version migration (design D10): a normal install always writes the
    //    current schema, migrating a `0.2` lockfile after every resolved
    //    artifact has passed verification. Frozen mode never rewrites the
    //    lockfile, so it retains the version the file was loaded under.
    //    Extension carry-through (`preserveLockfileExtensions`): the entries
    //    above are rebuilt from resolved state, so anything the previous
    //    document carried that this implementation does not model would be
    //    dropped by the rewrite — including across the migration. The
    //    published contract says unrecognized fields are preserved, and until
    //    now only LOADING honored it.
    const lockedSet: LockedSetCommit = frozenLockfile
      ? { kind: 'retain' }
      : {
          kind: 'write',
          newLockfile: preserveLockfileExtensions(previousLockfile, {
            lockfileVersion: CURRENT_LOCKFILE_VERSION,
            facets: newFacetEntries,
          }),
        }
    // A claim asserts BOTH that an identity was reconciled and that its
    // declaration was approved here, which is why it is derived from what the
    // apply step did rather than from the composed plan.
    const newReceipt = buildUpdatedReceipt(receiptPath, {
      kind: 'written',
      facetEntries: newFacetEntries,
      configurations: claimsByFacet(reconciledServerConfigurations),
    })
    if (!frozenLockfile && merged.additions.length > 0) {
      applyManifestWritePolicy(merged.desiredFacets, merged.additions, newFacetEntries)
    }

    // Finalize project intent. This is where a resolver's accepted choices
    // become durable and where a stale override is dropped — both in memory,
    // both reaching disk only through the write below. Frozen mode never
    // rewrites the manifest, so it neither persists nor prunes: a stale
    // override under frozen is drift, reported by the gate above.
    const pruned = frozenLockfile
      ? []
      : finalizeMaterializationIntent(merged.desiredFacets, plan.overrides, plan.staleOverrides)

    const written = commitProjectFiles({
      projectRoot,
      manifestDocument: projectManifest.document,
      desiredFacets: merged.desiredFacets,
      lockedSet,
      newReceipt,
      manifestState: manifestResult.state,
      lockfileState: lockfileResult.state,
      receipt: receiptTarget,
      transaction,
      onLog,
    })
    if (!written.ok) {
      return rollbackAndFail(transaction, written.failure, onLog)
    }
    if (written.receipt === 'unpersisted') {
      const cause = describeUnpersistedReceipt(written.cause)
      const residue = written.cause.kind === 'batch-failed' ? batchResidue(written.cause.batch) : NO_ROLLBACK
      onLog(() => `[warn] install receipt could not be written (${cause}); this run's assets stay untracked`)
      onStage({ kind: 'receipt-unpersisted', cause, residue })
    }
    if (!frozenLockfile) {
      onStage({ kind: 'lockfile-write', path: join(projectRoot, FACETS_LOCK_FILE) })
    }

    // Reported only now: before the write, the prune had not happened, and a
    // failed transaction leaves every override on disk untouched.
    for (const entry of pruned) {
      onStage({
        kind: 'stale-override-pruned',
        facet: entry.facet,
        contribution: entry.contribution,
        authoredName: entry.authoredName,
      })
    }

    // Same rule for configuration outcomes: the reconciliation is not real
    // until the tri-write above commits, so nothing is announced before it.
    const mcp: McpInstallOutcomes = {
      consent: mcpConsentOutcome,
      dispositions: classifyMcpDispositions(plan.mcpServers.planned, mcpIntentBaseline(receiptState)),
      configurations: classifyMcpConfigurations({
        configurations: reconciledServerConfigurations,
        previousOwnership: previousMcpOwnership,
        prepared: preparedMcp.prepared,
      }),
      prunedIntent: prunedServerIntent(pruned),
    }
    reportMcpConfigured(mcp.configurations)

    // Classified here rather than inside the write loop, because a facet's
    // outcome is not knowable until its configuration has been reconciled
    // too: a server-only facet writes no asset at all, and a declaration
    // whose native entry had drifted is a repair the loop cannot see.
    const configurationWork = facetConfigurationWork(mcp)
    const perFacet: FacetOutcome[] = []
    for (const record of resolved) {
      // Composed entries are the authority on what was locked, including the
      // dispositions this run applied. A facet the plan does not carry was
      // never composed and so has nothing to classify.
      const composedEntry = plan.facetEntries[record.facet]
      if (composedEntry === undefined) continue
      const outcome = classifyOutcome(
        record.facet,
        record.previousEntry,
        composedEntry,
        assetWrites.get(record.facet) ?? 0,
        configurationWork.get(record.facet) ?? NO_CONFIGURATION_WORK,
        record.previousServers,
      )
      perFacet.push(outcome)
      onStage({ kind: 'facet-success', facet: record.facet, outcome })
    }
    perFacet.push(...removedOutcomes)

    onStage({ kind: 'install-complete', outcome: 'success' })

    return {
      ok: true,
      // Frozen retained the file on disk, so the previous lockfile IS the
      // current one — reporting the composed set would claim a write that
      // never happened.
      lockfile: lockedSet.kind === 'write' ? lockedSet.newLockfile : previousLockfile,
      // `deletion.deleted` counts identities that actually existed on disk,
      // across every adapter — not a per-facet estimate multiplied out.
      summary: summarize(perFacet, totalAssets, deletion.deleted, mcp),
      perFacet,
      mcp,
      ...nativeOutcomeField(nativePlanned.plan, nativeLoad, adapters),
    }
  } finally {
    await installLock.release()
  }

  function noopStage(_event: StageEvent): void {}
  function noopLog(_build: () => string): void {}

  /**
   * The server half of what a successful commit pruned.
   *
   * Both domains prune through one pass over one override document, so the
   * split happens here rather than by running the prune twice. Assets already
   * have somewhere to be reported; servers did not until now.
   */
  function prunedServerIntent(pruned: readonly PrunedOverride[]): PrunedServerIntent[] {
    return pruned
      .filter((entry) => entry.contribution.kind === 'mcp-server')
      .map((entry) => ({ facet: entry.facet, authoredName: entry.authoredName }))
  }

  /**
   * Announce obsolete bundles whose cleanup was skipped because their primary
   * was already gone. Called only after the project files commit: before that
   * the removal can still roll back, and the files are still tracked.
   */

  /**
   * Announce every effective identity this operation reconciled, after the
   * transaction has committed. Same rule as the retained-bundle and
   * stale-override reports: until the tri-write succeeds, a configuration
   * write is still a candidate for rollback.
   */
  function reportMcpConfigured(outcomes: readonly McpConfigurationOutcome[]): void {
    for (const outcome of outcomes) {
      onStage({ kind: 'mcp-configured', outcome })
    }
  }

  /**
   * Failure path that runs before the install lock has been released
   * but after no journal entries have been recorded. No rollback is
   * needed because no disk state has been mutated.
   */
  async function failureNoMutation(failure: RunInstallFailure): Promise<RunInstallResult> {
    onStage({ kind: 'install-complete', outcome: 'failure' })
    return {
      ok: false,
      failure,
      rollback: {
        kind: 'not-needed',
        reason: 'post-lock-no-mutation',
      },
    }
  }
}

function approvalOf(approval: NativePluginApproval | undefined): {
  activation: boolean
  recovery?: NonNullable<NativePluginApproval['recovery']>
} {
  return { activation: approval?.activation === true, ...(approval?.recovery ? { recovery: approval.recovery } : {}) }
}

/**
 * Re-plan every host registration against the documents as they are now, then
 * apply the whole native batch through the run's journal.
 */
async function applyNativePlugins(
  plan: NativePluginPlan,
  adapters: ReadonlyArray<Adapter>,
  transaction: FileTransaction,
): Promise<{ ok: true } | { ok: false; failure: RunInstallFailure }> {
  const replanned = await replanNativeRegistrations(plan, adapters)
  if (!replanned.ok) return { ok: false, failure: { code: 'NATIVE_PLUGINS_REFUSED', failure: replanned.failure } }
  const refused = (failure: NativePluginFailure): { ok: false; failure: RunInstallFailure } => ({
    ok: false,
    failure: { code: 'NATIVE_PLUGINS_REFUSED', failure },
  })
  const failed = (batch: Extract<ReturnType<FileTransaction['apply']>, { ok: false }>) => ({
    ok: false as const,
    failure: { code: 'FILESYSTEM_TRANSACTION_FAILED' as const, subject: { kind: 'native-plugins' as const }, batch },
  })
  // The replan was asynchronous: re-observe every package directory just before the first native write.
  const drifted = checkNativePackageInventory(replanned.plan, 'planned')
  if (drifted !== null) return refused(drifted)
  // Packages first, verified exact, and only then the registrations that expose them.
  // A failure here is rolled back by the caller through the run's journal.
  const { packages } = replanned.plan.parts
  const [firstPackage, ...otherPackages] = packages
  if (firstPackage) {
    const staged = transaction.apply({ kind: 'mutate', mutations: [firstPackage, ...otherPackages] })
    if (!staged.ok) return failed(staged)
  }
  const written = checkNativePackageInventory(replanned.plan, 'written')
  if (written !== null) return refused(written)
  const exposed = transaction.apply(nativeActionAfterPackages(replanned.plan))
  if (!exposed.ok) return failed(exposed)
  return { ok: true }
}

/**
 * The verified-variant stand-ins for every claim whose facet remains, rebuilt
 * from the exact bytes and modes the receipt owns. Null when any owned file
 * is missing or differs: then nothing proves the remaining claims without
 * resolving them, and the caller takes the ordinary path.
 */
function carriedNativeInputs(
  load: NativeReceiptLoad,
  checkout: string,
  remaining: ReadonlySet<string>,
): NativeFacetInput[] | null {
  if (load.kind !== 'loaded') return []
  const byFacet = new Map<string, { version: string; variants: Map<string, NativeVariant> }>()
  for (const claim of load.receipt.claims) {
    if (!remaining.has(claim.facet)) continue
    const variant = variantFromClaim(claim, checkout)
    if (variant === null) return null
    const entry = byFacet.get(claim.facet) ?? { version: claim.nativeVersion, variants: new Map() }
    if (entry.version !== claim.nativeVersion) return null
    entry.variants.set(claim.adapter, variant)
    byFacet.set(claim.facet, entry)
  }
  return [...byFacet].map(([facet, entry]) => ({ facet, version: entry.version, variants: entry.variants }))
}

function variantFromClaim(claim: NativeClaim, checkout: string): NativeVariant | null {
  const first = claim.files[0]
  const base = `${nativeMarketplaceRelativeRoot(claim.adapter)}/packages/${claim.package}/`
  if (first === undefined || !first.path.startsWith(base)) return null
  const address = first.path.slice(base.length).split('/')[0]
  const root = `${base}${address}/`
  const files: NativeVariant['files'][number][] = []
  for (const file of claim.files) {
    if (!file.path.startsWith(root)) return null
    const inspected = inspectFileState(join(checkout, ...file.path.split('/')))
    if (!inspected.ok || inspected.state.kind !== 'regular-file') return null
    const { contents, mode } = inspected.state
    if (mode !== file.mode || sha256Hex(contents) !== file.sha256) return null
    files.push({
      path: file.path.slice(root.length),
      bytes: contents,
      mode: file.mode,
      hash: `sha256:${file.sha256}`,
    })
  }
  return { adapter: claim.adapter, files }
}

/** What the committed native plan means for the caller, or nothing when it involved no native work. */
function nativeOutcomeField(
  plan: NativePluginPlan,
  load: NativeReceiptLoad,
  adapters: ReadonlyArray<Adapter>,
): { native: NativeInstallOutcome } | Record<string, never> {
  const available = new Set(adapters.filter((adapter) => adapter.plugins).map((adapter) => adapter.name))
  const previous = load.kind === 'loaded' ? load.receipt.claims : []
  const registered = plan.claims
    .filter((claim) => available.has(claim.adapter))
    .map((claim) => {
      const prior = previous.find((entry) => entry.adapter === claim.adapter && entry.facet === claim.facet)
      const status: 'added' | 'updated' | 'unchanged' =
        prior === undefined ? 'added' : prior.releaseDigest === claim.releaseDigest ? 'unchanged' : 'updated'
      return {
        facet: claim.facet,
        adapter: claim.adapter,
        package: claim.package,
        version: claim.nativeVersion,
        status,
      }
    })
  const retired = previous
    .filter(
      (claim) =>
        available.has(claim.adapter) &&
        !plan.claims.some((next) => next.adapter === claim.adapter && next.facet === claim.facet),
    )
    .map((claim) => ({ facet: claim.facet, adapter: claim.adapter, package: claim.package }))
  if (registered.length === 0 && retired.length === 0 && plan.pending.length === 0) return {}
  return { native: { registered, retired, pending: plan.pending } }
}
