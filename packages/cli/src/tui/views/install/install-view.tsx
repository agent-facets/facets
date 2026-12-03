import type { AssetType } from '@agent-facets/common'
import type {
  AddPrepareFailure,
  AssetTakeoverDecision,
  AssetTakeoverRequest,
  AssetTakeoverResolver,
  CollisionResolution,
  CollisionResolutionRequest,
  CollisionResolver,
  InstallSummary,
  MaterializationOverrideRef,
  McpConsentDecision,
  McpConsentRequest,
  McpConsentResolver,
  RemovePrepareFailure,
  RunInstallResult,
  StageEvent,
  UpdateSelectionFailure,
} from '@agent-facets/engine'
import {
  LOCKFILE_VERSION_0_3,
  LOCKFILE_VERSION_0_4,
  type Lockfile03Facet,
  type Lockfile04Facet,
} from '@agent-facets/protocol'
import { Box, Text, useApp, useStderr } from 'ink'
import { useCallback, useEffect, useRef, useState } from 'react'
import { contributionKey, describeContribution } from '../../../util/contribution.ts'
import { ProgressBar } from '../../components/progress-bar.tsx'
import { ASSET_TYPE_COLORS, THEME } from '../../theme.ts'
import { AddPrepareFailureBlock } from './add-prepare-failure-block.tsx'
import { CollisionWorkspace } from './collision/workspace.tsx'
import { type FacetState, STAGE_LABELS } from './facet-state.ts'
import { FailureBlock } from './failure-block.tsx'
import { McpApprovalScreen } from './mcp/approval.tsx'
import { RemovePrepareFailureBlock } from './remove-prepare-failure-block.tsx'
import { AssetTakeoverScreen } from './takeover/screen.tsx'

/**
 * Driver result. The `install` flow returns a `RunInstallResult`. The
 * `add` and `remove` flows may instead fail in a pre-install (prepare)
 * phase — `add`: name resolution / manifest read; `remove`: manifest read
 * / undeclared facet — which has no `RunInstallResult` shape, so it
 * surfaces as a distinct `prepare-failure` arm. `update` adds a third:
 * the engine can refuse the selection before installing anything, which
 * likewise has no `RunInstallResult` to render. The arm is tagged by
 * which flow produced it so the view renders the matching block — and so
 * a driver can report any of them by returning, rather than by throwing
 * past a return type that could not describe them.
 */
export type InstallViewResult =
  | RunInstallResult
  | { ok: false; prepareFailure: AddPrepareFailure }
  | { ok: false; removePrepareFailure: RemovePrepareFailure }
  | { ok: false; updateSelectionFailure: UpdateSelectionFailure }

/**
 * Everything the view can lend a driver for one run.
 *
 * An object rather than a positional list because the list only grows —
 * MCP consent and asset takeover are two more resolvers on the same
 * mount — and a fourth and fifth positional callback of compatible type
 * is a swap waiting to happen that the compiler would accept.
 *
 * Every resolver here is OFFERED, not imposed. The view can always drive
 * a screen — it owns the mount — but only the command knows whether this
 * invocation may prompt at all (an interactive terminal, not frozen
 * mode, and for MCP not already pre-approved by flag). So the command
 * decides which of these to forward to the engine; one that is never
 * forwarded is simply never called.
 */
export interface InstallViewHooks {
  onStage: (event: StageEvent) => void
  /**
   * Verbose log sink. Always supplied; the command decides whether to
   * forward it, because whether `--verbose` was passed is its business
   * and not the view's.
   */
  onLog: (build: () => string) => void
  resolveCollisions: CollisionResolver
  resolveMcpConsent: McpConsentResolver
  resolveAssetTakeover: AssetTakeoverResolver
}

export interface InstallViewProps {
  /**
   * Driver: caller supplies a `runInstall`-equivalent closure. The view
   * runs it once on mount and surfaces its events / outcome. Verbose
   * lines routed through {@link InstallViewHooks.onLog} reach Ink's
   * stderr writer so they don't race the progress-bar repaint.
   */
  run: (hooks: InstallViewHooks) => Promise<InstallViewResult>
  /**
   * Header copy hint. `'add'` renders "Adding facets..."; `'install'`
   * renders "Installing facets..."; `'remove'` renders "Removing
   * facets..."; `'update'` renders "Updating facets...". Functional
   * behavior is identical — update in particular runs the same pipeline
   * as every other operation, which is why it gets a word rather than a
   * second progress renderer.
   */
  mode: 'add' | 'install' | 'remove' | 'update'
  /**
   * Fires once when the install completes, before Ink unmounts. Lets
   * the caller capture the result for exit-code mapping.
   */
  onComplete?: (result: InstallViewResult) => void
  /**
   * The command's interrupt signal. Watched only to settle a pending
   * prompt: an interrupt raised while the engine is blocked on a
   * resolver would otherwise leave the promise unsettled forever,
   * holding the project lock with nothing left to release it.
   */
  signal?: AbortSignal
}

/** What each mode calls the thing it is doing, in one table per surface. */
const HEADER_LABELS = {
  add: 'Adding facets:',
  install: 'Installing facets:',
  remove: 'Removing facets:',
  update: 'Updating facets:',
} as const satisfies Record<InstallViewProps['mode'], string>

/** Type guard: a driver result that is an add prepare-phase failure. */
function isPrepareFailure(r: InstallViewResult): r is { ok: false; prepareFailure: AddPrepareFailure } {
  return !r.ok && 'prepareFailure' in r
}

/** Type guard: a driver result that is a remove prepare-phase failure. */
function isRemovePrepareFailure(r: InstallViewResult): r is { ok: false; removePrepareFailure: RemovePrepareFailure } {
  return !r.ok && 'removePrepareFailure' in r
}

/**
 * Type guard: a driver result that is an update-selection refusal. The
 * view has nothing to draw for it — the remedy is a flag or a rerun, not
 * a report about files — so it exists to be excluded from the arms that
 * do render, and to be reported on stderr by the command afterwards.
 */
function isUpdateSelectionFailure(
  r: InstallViewResult,
): r is { ok: false; updateSelectionFailure: UpdateSelectionFailure } {
  return !r.ok && 'updateSelectionFailure' in r
}

/**
 * Type guard: a driver result that is an install-pipeline failure (a
 * `RunInstallResult` with `ok: false`), as opposed to a prepare-phase
 * failure. Narrows so `.failure` and `.rollback` are accessible.
 */
function isInstallFailure(r: InstallViewResult): r is Extract<RunInstallResult, { ok: false }> {
  return !r.ok && !isPrepareFailure(r) && !isRemovePrepareFailure(r) && !isUpdateSelectionFailure(r)
}

/** A materialization choice dropped because its contribution no longer exists. */
type PrunedOverride = MaterializationOverrideRef

/** A receipt claim that failed validation and can no longer be acted on. */
interface RejectedReceiptEntry {
  facet: string
  /** The asset name or server name the claim covered. */
  claimed: string
  reason: string
  /** What is left behind, phrased for the kind of claim that was lost. */
  consequence: string
}

/**
 * What the single Ink mount is currently showing.
 *
 * Tagged rather than a set of booleans because the resolution phase
 * carries data nothing else does — the request being answered and the
 * function that answers it — and those must not be reachable while the
 * view is drawing progress or a result. Before this, "am I finished?"
 * was `result === null` and "what do I tell Ink?" was a second
 * `exitState`; the two could disagree.
 */
type ViewPhase =
  | { kind: 'progress' }
  | {
      kind: 'collision'
      request: CollisionResolutionRequest
      /** Settles the engine's pending call. Idempotent. */
      settle: (resolution: CollisionResolution) => void
    }
  | {
      kind: 'mcp-consent'
      request: McpConsentRequest
      /** Settles the engine's pending call. Idempotent. */
      settle: (decision: McpConsentDecision) => void
    }
  | {
      kind: 'asset-takeover'
      request: AssetTakeoverRequest
      /** Settles the engine's pending call. Idempotent. */
      settle: (decision: AssetTakeoverDecision) => void
    }
  | { kind: 'result'; result: InstallViewResult }
  /** The driver threw rather than returning a structured failure. */
  | { kind: 'crashed'; error: Error }

/**
 * How an interrupt answers whatever prompt is open.
 *
 * Exhaustive rather than a `settle` field common to both prompt arms:
 * the answers are not the same value and not even the same idea — a
 * collision is *cancelled*, a consent request is *declined* — so a new
 * prompt phase should have to state its own, and this refuses to compile
 * until it does.
 */
function abortSettlerFor(phase: ViewPhase): (() => void) | null {
  switch (phase.kind) {
    case 'collision':
      return () => phase.settle({ kind: 'cancelled' })
    case 'mcp-consent':
      // Declining is the answer that mutates nothing. The engine reads the
      // signal before the decision anyway, so the run reports the abort
      // rather than a refusal the user never gave.
      return () => phase.settle({ kind: 'declined' })
    case 'asset-takeover':
      // Cancelling, not continuing: an interrupt is a request to stop, and
      // continuing would let the operation write one more file on the way
      // out. The engine rolls the journal back from here.
      return () => phase.settle({ kind: 'cancelled' })
    case 'progress':
    case 'result':
    case 'crashed':
      return null
  }
}

export function InstallView({ run, mode, onComplete, signal }: InstallViewProps) {
  const { exit } = useApp()
  const { write: writeToStderr } = useStderr()
  const [totalFacets, setTotalFacets] = useState(0)
  const [facetOrder, setFacetOrder] = useState<string[]>([])
  const [facets, setFacets] = useState<Record<string, FacetState>>({})

  /** Per-facet adapter completions: facetName → list of adapter names done. */
  const [adaptersByFacet, setAdaptersByFacet] = useState<Record<string, string[]>>({})
  const [phase, setPhase] = useState<ViewPhase>({ kind: 'progress' })
  const [checkingCollisions, setCheckingCollisions] = useState(false)
  const [prunedOverrides, setPrunedOverrides] = useState<PrunedOverride[]>([])
  const [receiptUnavailable, setReceiptUnavailable] = useState<'corrupt' | 'path-mismatch' | null>(null)
  const [receiptUnpersisted, setReceiptUnpersisted] = useState<{ cause: string; unresolved: string[] } | null>(null)
  const [removalResolutionReason, setRemovalResolutionReason] = useState<string | null>(null)
  const [rejectedReceiptEntries, setRejectedReceiptEntries] = useState<RejectedReceiptEntry[]>([])
  const [elapsedMs, setElapsedMs] = useState(0)
  const startedRef = useRef(false)
  const startTimeRef = useRef(Date.now())

  const result = phase.kind === 'result' ? phase.result : null

  const onStage = useCallback((event: StageEvent) => {
    switch (event.kind) {
      case 'install-start':
        setTotalFacets(event.totalFacets)
        return
      case 'collision-check':
        // Composition happens between the last fetch and the first write.
        // On a large project it is the one step with no per-facet event,
        // so without this it reads as a stall.
        setCheckingCollisions(true)
        return
      case 'stale-override-pruned':
        // A silent change to what `facets.json` says. It has to be
        // visible without `--verbose`, so it is state, not a log line.
        setPrunedOverrides((prev) => [
          ...prev,
          { facet: event.facet, contribution: event.contribution, authoredName: event.authoredName },
        ])
        return
      case 'facet-start':
        setFacetOrder((prev) => (prev.includes(event.facet) ? prev : [...prev, event.facet]))
        setFacets((prev) => ({
          ...prev,
          [event.facet]: {
            name: event.facet,
            specifier: event.specifier,
            stage: null,
            outcome: null,
            failure: null,
          },
        }))
        return
      case 'facet-stage':
        setCheckingCollisions(false)
        setFacets((prev) => {
          const existing = prev[event.facet]
          if (!existing) return prev
          return { ...prev, [event.facet]: { ...existing, stage: event.stage } }
        })
        return
      case 'facet-success':
        setFacets((prev) => {
          const existing = prev[event.facet]
          if (!existing) return prev
          return {
            ...prev,
            [event.facet]: { ...existing, outcome: event.outcome, stage: null },
          }
        })
        return
      case 'facet-failure':
        setFacets((prev) => {
          const existing = prev[event.facet] ?? {
            name: event.facet,
            specifier: '',
            stage: null,
            outcome: null,
            failure: null,
          }
          return {
            ...prev,
            [event.facet]: { ...existing, failure: event.failure, stage: null },
          }
        })
        setFacetOrder((prev) => (prev.includes(event.facet) ? prev : [...prev, event.facet]))
        return
      case 'adapter-complete':
        setAdaptersByFacet((prev) => {
          const existing = prev[event.facet] ?? []
          if (existing.includes(event.adapter)) return prev
          return { ...prev, [event.facet]: [...existing, event.adapter] }
        })
        return
      case 'receipt-unavailable':
        setReceiptUnavailable(event.reason)
        return
      case 'receipt-unpersisted':
        setReceiptUnpersisted({
          cause: event.cause,
          unresolved: event.residue.kind === 'incomplete' ? event.residue.issues.map((issue) => issue.path) : [],
        })
        return
      case 'removal-resolution-required':
        // Only interesting if the run then fails — see the render below.
        setRemovalResolutionReason(event.reason)
        return
      case 'receipt-invalid-asset':
        // A claim this machine can no longer act on. The files it covered
        // stay on disk and no longer have anything that could clean them up,
        // which is not something a user can deduce from a summary that says
        // the facet was removed.
        setRejectedReceiptEntries((prev) => [
          ...prev,
          {
            facet: event.facet,
            claimed: event.asset,
            reason: event.reason,
            consequence: 'that asset’s files are left in place and will not be cleaned up',
          },
        ])
        return
      case 'receipt-invalid-configuration':
        // Losing a server claim costs both of the things it carried: the
        // entry is no longer ours to remove, and the declaration behind it is
        // no longer recorded as approved on this machine.
        setRejectedReceiptEntries((prev) => [
          ...prev,
          {
            facet: event.facet,
            claimed: event.server,
            reason: event.reason,
            consequence:
              'that server’s configuration is no longer tracked, and its declaration will need approval again',
          },
        ])
        return
      case 'drift-removal':
      case 'asset-installed':
      case 'asset-deleted':
      case 'lockfile-write':
      case 'install-complete':
        // No per-event UI for these; the final result render covers them.
        // A drift removal in particular is already named in the summary,
        // where it can also say whether anything was actually cleaned up.
        return
      case 'mcp-consent-required':
      case 'mcp-consent-accepted':
      case 'mcp-consent-declined':
        // The approval screen is driven by the resolver, not by these
        // events: the resolver call carries the full request, while the
        // event carries only a declaration-free summary. Rendering both
        // would announce the prompt twice and, worse, invite the summary
        // to grow into a second display of something already on screen.
        return
      case 'asset-takeover-required':
      case 'asset-takeover-accepted':
      case 'asset-takeover-cancelled':
        // Same reason as the consent events: the resolver call carries the
        // request and drives the screen. The cancelled case is reported by
        // the failure block, which also knows what the rollback did.
        return
      case 'mcp-configured':
        // Still unrendered: the MCP half of the summary is its own change.
        return
      default: {
        // Exhaustiveness guard. Without it a newly added stage event
        // compiles as silently ignored — which is exactly how
        // `stale-override-pruned` reached the view unrendered.
        const _exhaustive: never = event
        return _exhaustive
      }
    }
  }, [])

  /**
   * Verbose-log writer coordinated with Ink's rendering. Callers thread
   * this into the engine's `onLog` so verbose lines reach stderr without
   * racing the progress-bar repaint. `useStderr().write()` is Ink's
   * equivalent of `<Static>` for strings: it writes once, in order,
   * above the live region, on the stderr stream.
   */
  const onLog = useCallback(
    (build: () => string) => {
      writeToStderr(`${build()}\n`)
    },
    [writeToStderr],
  )

  /**
   * Hand the engine a way to ask the user, without leaving this mount.
   *
   * The engine is holding the project lock and awaiting this promise, so
   * the promise MUST settle on every path — confirm, cancel, Ctrl-C, or
   * an interrupt. `settled` guards that it settles exactly once: a second
   * resolve would be ignored by the promise but would also flip the view
   * back to progress a second time, out from under whatever came next.
   */
  const resolveCollisions = useCallback<CollisionResolver>((request) => {
    return new Promise<CollisionResolution>((resolve) => {
      let settled = false
      const settle = (resolution: CollisionResolution) => {
        if (settled) return
        settled = true
        setCheckingCollisions(false)
        setPhase({ kind: 'progress' })
        resolve(resolution)
      }
      setPhase({ kind: 'collision', request, settle })
    })
  }, [])

  /**
   * The same contract as {@link resolveCollisions}, for MCP consent: the
   * engine is holding the project lock and awaiting this promise, so it
   * must settle on every path — approve, decline, Esc, Ctrl-C, or an
   * interrupt — and exactly once.
   */
  const resolveMcpConsent = useCallback<McpConsentResolver>((request) => {
    return new Promise<McpConsentDecision>((resolve) => {
      let settled = false
      const settle = (decision: McpConsentDecision) => {
        if (settled) return
        settled = true
        setPhase({ kind: 'progress' })
        resolve(decision)
      }
      setPhase({ kind: 'mcp-consent', request, settle })
    })
  }, [])

  /**
   * The same contract again, for asset takeover. This one opens with the
   * journal already open, so an unsettled promise strands a half-written
   * operation rather than merely a lock.
   */
  const resolveAssetTakeover = useCallback<AssetTakeoverResolver>((request) => {
    return new Promise<AssetTakeoverDecision>((resolve) => {
      let settled = false
      const settle = (decision: AssetTakeoverDecision) => {
        if (settled) return
        settled = true
        setPhase({ kind: 'progress' })
        resolve(decision)
      }
      setPhase({ kind: 'asset-takeover', request, settle })
    })
  }, [])

  const start = useCallback(async () => {
    if (startedRef.current) return
    startedRef.current = true
    try {
      const r = await run({ onStage, onLog, resolveCollisions, resolveMcpConsent, resolveAssetTakeover })
      setElapsedMs(Date.now() - startTimeRef.current)
      onComplete?.(r)
      // Defer exit so React paints the result state before Ink unmounts.
      setPhase({ kind: 'result', result: r })
    } catch (error) {
      setPhase({ kind: 'crashed', error: error instanceof Error ? error : new Error(String(error)) })
    }
  }, [run, onStage, onLog, onComplete, resolveCollisions, resolveMcpConsent, resolveAssetTakeover])

  useEffect(() => {
    if (phase.kind === 'result') {
      // A structured result — success or failure — is the view doing its
      // job. It unmounts cleanly, and the command reads the outcome from
      // the value it captured. Rejecting `waitUntilExit()` for an
      // ordinary failure is what forced every call site to wrap the wait
      // in a `catch {}`, and that `catch` then swallowed the crashes the
      // rejection channel exists for.
      exit()
      return
    }
    if (phase.kind === 'crashed') {
      // The driver threw instead of returning. Nothing captured a
      // result, so the rejection is the only remaining evidence — it
      // propagates to the command, which has no handling for it, and
      // out to the top-level as an unexpected failure.
      exit(phase.error)
      return
    }
    void start()
  }, [phase, exit, start])

  /**
   * An interrupt while a prompt is open answers it rather than killing
   * the process. The engine then returns a structured outcome, unwinds,
   * and releases the lock through its own `finally` — which a hard exit
   * here would have skipped.
   */
  useEffect(() => {
    if (signal === undefined) return
    const onAbort = abortSettlerFor(phase)
    if (onAbort === null) return
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    return () => signal.removeEventListener('abort', onAbort)
  }, [signal, phase])

  const headerLabel = HEADER_LABELS[mode]

  // Compute live counters: [done, remaining, failed].
  let doneCount = 0
  let failedCount = 0
  let currentFacet: FacetState | null = null
  for (const name of facetOrder) {
    const state = facets[name]
    if (!state) continue
    if (state.outcome) doneCount++
    else if (state.failure) failedCount++
    else currentFacet = state // last in-flight facet
  }
  const remainingCount = totalFacets - doneCount - failedCount

  // Current facet identity line (above the progress bar).
  const currentFacetInfo = currentFacet ? (
    <Text>
      <Text bold>{currentFacet.name}</Text>
      <Text color={THEME.hint}>@{currentFacet.specifier}</Text>
    </Text>
  ) : facetOrder.length > 0 ? (
    (() => {
      const last = facets[facetOrder[facetOrder.length - 1] ?? '']
      if (!last?.outcome) return null
      const version =
        last.outcome.kind === 'updated'
          ? last.outcome.newVersion
          : 'version' in last.outcome
            ? last.outcome.version
            : last.outcome.oldVersion
      return (
        <Text>
          <Text bold>{last.name}</Text>
          <Text color={THEME.hint}>@{version}</Text>
          <Text color={THEME.hint}> ({last.outcome.kind})</Text>
        </Text>
      )
    })()
  ) : null

  // Stage label for the progress bar line.
  const stageLabel = currentFacet ? (currentFacet.stage ? STAGE_LABELS[currentFacet.stage] : 'starting') : null

  // A prompt owns the screen while it is open: mixing a live progress bar
  // into a form the user is reading or typing into repaints under the
  // cursor. Progress resumes, in this same mount, once it closes.
  if (phase.kind === 'collision') {
    return <CollisionWorkspace request={phase.request} onComplete={phase.settle} />
  }
  if (phase.kind === 'mcp-consent') {
    return <McpApprovalScreen request={phase.request} onComplete={phase.settle} />
  }
  if (phase.kind === 'asset-takeover') {
    return <AssetTakeoverScreen request={phase.request} onComplete={phase.settle} />
  }

  return (
    <Box flexDirection="column">
      {result === null && (
        <Text bold color={THEME.brand}>
          {headerLabel}
        </Text>
      )}

      {result === null && (
        <Box flexDirection="column" marginLeft={2}>
          {checkingCollisions ? (
            <Text color={THEME.hint}>Checking for name collisions across all facets</Text>
          ) : currentFacetInfo ? (
            <Text>
              {currentFacetInfo}
              {stageLabel && <Text color={THEME.hint}> · {stageLabel}</Text>}
            </Text>
          ) : (
            <Text color={THEME.hint}>Preparing to {mode} facets</Text>
          )}
          <Box>
            <ProgressBar done={false} width={12} />
            {totalFacets > 0 && (
              <Text>
                {' '}
                <Text color={THEME.hint}>[</Text>
                <Text color={THEME.brand}>{remainingCount}</Text>
                <Text color={THEME.hint}>, </Text>
                <Text color={THEME.success}>{doneCount}</Text>
                <Text color={THEME.hint}>, </Text>
                <Text color={THEME.warning}>{failedCount}</Text>
                <Text color={THEME.hint}>]</Text>
              </Text>
            )}
          </Box>
        </Box>
      )}

      {prunedOverrides.length > 0 && (
        <Box flexDirection="column" marginLeft={2}>
          {prunedOverrides.map((pruned) => (
            <Text
              key={`${pruned.facet}:${contributionKey(pruned.contribution)}:${pruned.authoredName}`}
              color={THEME.caution}
            >
              ⚠ dropped the materialization choice for {describeContribution(pruned.contribution)} “
              {pruned.authoredName}” in {pruned.facet} — this version no longer contains it.
            </Text>
          ))}
        </Box>
      )}

      {/* A receipt that exists but cannot be used silently changes what this
          run is allowed to delete: nothing. Surfaced without --verbose,
          because the consequence outlives the command. */}
      {receiptUnavailable !== null && (
        <Box flexDirection="column" marginLeft={2}>
          <Text color={THEME.caution}>
            ⚠ this project’s install receipt is{' '}
            {receiptUnavailable === 'corrupt' ? 'unreadable' : 'recorded against a different project'} — nothing already
            on disk is tracked, so nothing will be cleaned up. This run records only what it writes.
          </Text>
        </Box>
      )}

      {/* A rejected claim is a cleanup that will never happen: the files it
          covered stay on disk, and nothing is left that could remove them. */}
      {rejectedReceiptEntries.length > 0 && (
        <Box flexDirection="column" marginLeft={2}>
          {rejectedReceiptEntries.map((entry) => (
            <Text key={`${entry.facet}:${entry.claimed}`} color={THEME.caution}>
              ⚠ this project’s install receipt records “{entry.claimed}” in {entry.facet} unusably ({entry.reason}) —{' '}
              {entry.consequence}.
            </Text>
          ))}
        </Box>
      )}

      {/* Frozen mode wrote assets it could not record. It succeeded — the
          locked set is intact — but nothing now knows those files are ours. */}
      {receiptUnpersisted !== null && (
        <Box flexDirection="column" marginLeft={2}>
          <Text color={THEME.caution}>
            ⚠ this project’s install receipt could not be written ({receiptUnpersisted.cause}) — the assets this run
            wrote are untracked, so a later removal will leave them in place.
          </Text>
          {receiptUnpersisted.unresolved.map((path) => (
            <Text key={path} color={THEME.caution}>
              {'   '}
              {path} could not be put back
            </Text>
          ))}
        </Box>
      )}

      {result?.ok && (
        <SuccessSummary
          result={result}
          mode={mode}
          adapterCount={new Set(Object.values(adaptersByFacet).flat()).size}
          elapsedMs={elapsedMs}
        />
      )}
      {result && isPrepareFailure(result) && <AddPrepareFailureBlock failure={result.prepareFailure} />}
      {result && isRemovePrepareFailure(result) && <RemovePrepareFailureBlock failure={result.removePrepareFailure} />}
      {/* The partial-rollback note used to live here as well, restating what
          the failure block already claimed. `FailureBlock` now renders the
          disk state once, for every failure code, from the shared helper. */}
      {/* A removal that fell back to resolution fails while naming a facet
          the user is KEEPING. Say why it was fetching that facet at all. */}
      {result && !result.ok && removalResolutionReason !== null && (
        <Box flexDirection="column" marginLeft={2}>
          <Text color={THEME.hint}>
            This removal could not be answered from local state ({removalResolutionReason}), so it had to resolve the
            facets you are keeping — which is the step that failed. Nothing was deleted.
          </Text>
        </Box>
      )}
      {result && isInstallFailure(result) && <FailureBlock result={result} />}
    </Box>
  )
}

function SuccessSummary({
  result,
  mode,
  adapterCount,
  elapsedMs,
}: {
  result: RunInstallResult & { ok: true }
  mode: 'add' | 'install' | 'remove' | 'update'
  adapterCount: number
  elapsedMs: number
}) {
  const { summary } = result
  // MCP configuration counts on its own: a run whose only work was removing a
  // receipt-owned server orphan leaves every facet `unchanged`, and reporting
  // "no changes" over a native file this run rewrote is exactly the lie the
  // separate counts exist to prevent.
  const configurationWork =
    summary.mcp.configurations.added +
    summary.mcp.configurations.updated +
    summary.mcp.configurations.repaired +
    summary.mcp.configurations.removed
  // Adopting an untracked entry writes nothing and still changes who owns
  // it. Counting only writes would report "no changes" over a takeover the
  // user was asked to approve moments earlier.
  const takeoverWork = summary.mcp.takeovers.accepted
  // Native plugins are their own change for the same reason: a run whose only
  // work was registering or retiring a host plugin leaves every facet
  // `unchanged`.
  const nativeWork =
    (result.native?.registered.filter((plugin) => plugin.status !== 'unchanged').length ?? 0) +
    (result.native?.retired.length ?? 0) +
    (result.native?.pending.length ?? 0)
  const isNoOp =
    nativeWork === 0 &&
    summary.facets.installed === 0 &&
    summary.facets.updated === 0 &&
    summary.facets.repaired === 0 &&
    summary.facets.removed === 0 &&
    configurationWork === 0 &&
    takeoverWork === 0
  const elapsed = `${(elapsedMs / 1000).toFixed(2)}s`

  if (isNoOp) {
    return (
      <Text>
        Checked <Text color={THEME.success}>{result.perFacet.length}</Text> facet
        {result.perFacet.length === 1 ? '' : 's'} across <Text color={THEME.success}>{adapterCount}</Text> adapter
        {adapterCount === 1 ? '' : 's'} <Text color={THEME.hint}>(no changes)</Text>{' '}
        <Text color={THEME.hint}>[{elapsed}]</Text>
      </Text>
    )
  }
  const touched = touchedFacetNames(result)
  const counts = countAssetsByType(result)
  const bundleVizNode = formatColoredBundleViz(counts)
  const notes = materializationNotes(result)
  const configurations = configurationNotes(result)

  const removedNames = result.perFacet
    .filter((o) => o.kind === 'removed' || o.kind === 'removed-untracked')
    .map((o) => o.name)
  // Dropped from the project's files while their assets stayed on disk. Worth
  // its own line: the headline says "removed", and for these the files are
  // still there because nothing proved this machine installed them.
  const untrackedNames = result.perFacet.filter((o) => o.kind === 'removed-untracked').map((o) => o.name)

  // Every version this run moved, oldest fact first. `updated` is the
  // only outcome that carries both halves, which is exactly why update
  // mode names them: "1 updated" does not tell a user what they now have.
  const transitions = result.perFacet.filter((outcome) => outcome.kind === 'updated')

  const actionLabel =
    mode === 'add'
      ? `${touched.join(', ')} installed.`
      : mode === 'remove'
        ? `${removedNames.join(', ')} removed.`
        : mode === 'update'
          ? 'Update complete.'
          : 'Install complete.'
  const registrationSuffix =
    adapterCount > 0 ? ` Updated facets via ${adapterCount} adapter${adapterCount === 1 ? '' : 's'}` : ''

  // Timer line: "Installed N facets", "Removed N facets", "Updated N facets"
  const timerVerb = mode === 'remove' ? 'Removed' : mode === 'update' ? 'Updated' : 'Installed'
  const timerCount = mode === 'remove' ? removedNames.length : mode === 'update' ? transitions.length : touched.length

  return (
    <Box flexDirection="column">
      <Text>
        <Text color={THEME.success} bold>
          {actionLabel}
        </Text>
        <Text color={THEME.hint}>{registrationSuffix}</Text>
        {adapterCount > 0 && (
          <Text>
            {'  '}
            <Text color={THEME.success}>✓</Text>
          </Text>
        )}
      </Text>
      <Box flexDirection="column" marginLeft={2}>
        <Text color={THEME.hint}>{summaryLine(summary)}</Text>
        {bundleVizNode}
        {/* The whole point of the command: which version each facet was
            on, and which one it is on now. */}
        {mode === 'update' &&
          transitions.map((outcome) => (
            <Text key={outcome.name}>
              <Text color={THEME.hint}>{outcome.name} </Text>
              <Text>{outcome.oldVersion}</Text>
              <Text color={THEME.hint}> → </Text>
              <Text color={THEME.success}>{outcome.newVersion}</Text>
            </Text>
          ))}
        {/* Aliases and omissions are the one thing a user cannot infer
            from the file tree: an asset is missing, or present under a
            name they did not publish. Naming both sides makes the
            outcome checkable. */}
        {notes.map((note) => (
          <Text key={note.key} color={THEME.hint}>
            {note.facet} {note.label} {note.authoredName}
            {note.effectiveName === null ? (
              <Text color={THEME.caution}> — omitted</Text>
            ) : (
              <Text>
                {' → '}
                <Text color={THEME.success}>{note.effectiveName}</Text>
              </Text>
            )}
          </Text>
        ))}
        {/* Per-identity, because the counts line cannot say WHICH server was
            repaired or which adapters a removal reached — and those are the
            two facts a user checks a native config file against. */}
        {configurations.map((note) => (
          <Text key={note.key} color={THEME.hint}>
            MCP server <Text color={THEME.success}>{note.effectiveName}</Text> {note.status} in{' '}
            {note.adapters.join(', ')}
            {note.takenOver && <Text color={THEME.caution}> (took over an existing entry)</Text>}
          </Text>
        ))}
        {/* Native plugins: what is registered, what was retired, and what no
            selected host could take yet. Pending is never hidden. */}
        {(result.native?.registered ?? [])
          .filter((plugin) => plugin.status !== 'unchanged')
          .map((plugin) => (
            <Text key={`native:${plugin.adapter}:${plugin.facet}`} color={THEME.hint}>
              Native plugin <Text color={THEME.success}>{plugin.package}</Text> {plugin.status} in {plugin.adapter} (
              {plugin.facet}@{plugin.version})
            </Text>
          ))}
        {(result.native?.retired ?? []).map((plugin) => (
          <Text key={`native-retired:${plugin.adapter}:${plugin.facet}`} color={THEME.hint}>
            Native plugin <Text color={THEME.success}>{plugin.package}</Text> removed from {plugin.adapter} (
            {plugin.facet})
          </Text>
        ))}
        {(result.native?.pending ?? []).map((entry) => (
          <Text key={`native-pending:${entry.adapter}:${entry.facet}`} color={THEME.caution}>
            Native plugin for {entry.facet}@{entry.version} pending: {entry.adapter}{' '}
            {entry.reason === 'adapter-not-selected' ? 'is not selected' : 'has no native plugin support'}
          </Text>
        ))}
        {/* The remedy has to be one the user can still act on. By the time
            this prints, the facet is already out of `facets.json`, so
            `facet install` has nothing left to take ownership of. */}
        {untrackedNames.length > 0 && (
          <Text color={THEME.caution}>
            {untrackedNames.join(', ')} — project records removed, but{' '}
            {untrackedNames.length === 1 ? 'its files were' : 'their files were'} left in place because this machine had
            no install receipt for {untrackedNames.length === 1 ? 'it' : 'them'}. Remove the retained files manually.
          </Text>
        )}
      </Box>
      <Text>
        {timerVerb} <Text color={THEME.success}>{timerCount}</Text> facet
        {timerCount === 1 ? '' : 's'} across <Text color={THEME.success}>{adapterCount}</Text> adapter
        {adapterCount === 1 ? '' : 's'} <Text color={THEME.hint}>[{elapsed}]</Text>
      </Text>
    </Box>
  )
}

interface AssetCounts {
  skill: number
  agent: number
  command: number
}

/**
 * How one contribution was materialized, for the summary.
 *
 * `effectiveName: null` means omitted. Carries its own `key` and `label`
 * because assets and servers now share this list and come from different
 * places: an asset's disposition is read from the lockfile, while a server's
 * comes from what this run planned and reconciled — a locked server record
 * says nothing about this machine — so keying by asset type alone let a
 * server named like a skill collide with it in the rendered list.
 */
interface MaterializationNote {
  key: string
  facet: string
  label: string
  authoredName: string
  effectiveName: string | null
}

/** Asset dispositions, which only a disposition-bearing lockfile can express. */
function assetMaterializationNotes(result: RunInstallResult & { ok: true }): AssetNote[] {
  // A `0.2` lockfile cannot express an alias or an omission, so there is
  // nothing to report — not "nothing happened", but "this format has no
  // opinion". Frozen mode returns the lockfile it read, so this branch is
  // reachable in normal use, not just during migration. Narrowed on the
  // exact version tag: `0.3` and `0.4` both record asset dispositions, and
  // "not the writer version" is not the same question.
  const lockfile = result.lockfile
  if (lockfile.lockfileVersion !== LOCKFILE_VERSION_0_3 && lockfile.lockfileVersion !== LOCKFILE_VERSION_0_4) {
    return []
  }

  const notes: AssetNote[] = []
  for (const [facet, entry] of Object.entries<Lockfile03Facet | Lockfile04Facet>(lockfile.facets)) {
    for (const asset of entry.assets) {
      if (asset.materialization.kind === 'authored') continue
      notes.push({
        facet,
        type: asset.type,
        authoredName: asset.name,
        effectiveName: asset.materialization.kind === 'aliased' ? asset.materialization.as : null,
      })
    }
  }
  return notes
}

/** An asset disposition before it is flattened for rendering. */
interface AssetNote {
  facet: string
  type: AssetType
  authoredName: string
  effectiveName: string | null
}

/**
 * Every alias and omission this run applied, assets and servers together.
 *
 * Servers cannot come from the lockfile — declarations and their
 * dispositions are deliberately absent from it — so they come from the
 * result's MCP outcomes instead. Rendering them in one list is the point:
 * to a user, "this name is not what the facet published" is one fact,
 * whatever kind of thing carries it.
 */
function materializationNotes(result: RunInstallResult & { ok: true }): MaterializationNote[] {
  const notes: MaterializationNote[] = assetMaterializationNotes(result).map((note) => ({
    key: `asset:${note.type}:${note.facet}:${note.authoredName}`,
    facet: note.facet,
    label: note.type,
    authoredName: note.authoredName,
    effectiveName: note.effectiveName,
  }))

  for (const disposition of result.mcp.dispositions) {
    // `authored` is the absence of a choice; there is nothing to tell.
    if (disposition.kind === 'authored') continue
    notes.push({
      key: `mcp-server:${disposition.facet}:${disposition.authoredName}`,
      facet: disposition.facet,
      label: describeContribution({ kind: 'mcp-server' }),
      authoredName: disposition.authoredName,
      effectiveName: disposition.kind === 'aliased' ? disposition.effectiveName : null,
    })
  }
  return notes
}

/**
 * What reconciling one effective server identity did, per identity rather
 * than per adapter.
 *
 * Collapsed across adapters because the identity is the thing a user
 * recognizes and the adapters are where it landed. One line per
 * adapter-identity pair would report the same server three times for a
 * project with three tools selected.
 */
interface ConfigurationNote {
  key: string
  effectiveName: string
  status: string
  adapters: string[]
  takenOver: boolean
}

function configurationNotes(result: RunInstallResult & { ok: true }): ConfigurationNote[] {
  const byKey = new Map<string, ConfigurationNote>()
  for (const outcome of result.mcp.configurations) {
    // `already-absent` is a claim dropped over an entry someone had already
    // deleted by hand. Reporting it as a removal would credit this run with
    // work it did not do.
    if (outcome.kind === 'obsolete' && outcome.status === 'already-absent') continue
    const status = outcome.kind === 'obsolete' ? 'removed' : outcome.status
    const takenOver = outcome.kind === 'active' && outcome.takenOver
    const key = `${outcome.effectiveName}\u0000${status}`
    const existing = byKey.get(key)
    if (existing === undefined) {
      byKey.set(key, { key, effectiveName: outcome.effectiveName, status, adapters: [outcome.adapter], takenOver })
      continue
    }
    existing.adapters.push(outcome.adapter)
    existing.takenOver ||= takenOver
  }
  return [...byKey.values()]
}

function countAssetsByType(result: RunInstallResult & { ok: true }): AssetCounts {
  const counts: AssetCounts = { skill: 0, agent: 0, command: 0 }
  const omitted = new Set(
    assetMaterializationNotes(result)
      .filter((note) => note.effectiveName === null)
      .map((note) => `${note.facet}\u0000${note.type}\u0000${note.authoredName}`),
  )
  for (const name of touchedFacetNames(result)) {
    const facet = result.lockfile.facets[name]
    if (facet === undefined) continue
    for (const asset of facet.assets) {
      // An omitted asset stays in the lockfile — it is part of the
      // resolved set — but nothing was written for it, so counting it
      // here would claim a file that does not exist on disk.
      if (omitted.has(`${name}\u0000${asset.type}\u0000${asset.name}`)) continue
      counts[asset.type]++
    }
  }
  return counts
}

/**
 * Names of facets actually written to disk in this run — installed,
 * updated, or repaired. `unchanged` contributes no new assets and
 * `removed` is rendered separately.
 */
function touchedFacetNames(result: RunInstallResult & { ok: true }): ReadonlyArray<string> {
  const names: string[] = []
  for (const outcome of result.perFacet) {
    if (outcome.kind === 'installed' || outcome.kind === 'updated' || outcome.kind === 'repaired') {
      names.push(outcome.name)
    }
  }
  return names
}

/**
 * Render a per-asset-type colored bundle viz. Returns null (no JSX)
 * when all counts are zero.
 */
function formatColoredBundleViz(counts: AssetCounts): React.ReactNode {
  const KINDS: ReadonlyArray<{ key: keyof AssetCounts; singular: string; plural: string; color: string }> = [
    { key: 'skill', singular: 'skill', plural: 'skills', color: ASSET_TYPE_COLORS.skill },
    { key: 'agent', singular: 'agent', plural: 'agents', color: ASSET_TYPE_COLORS.agent },
    { key: 'command', singular: 'command', plural: 'commands', color: ASSET_TYPE_COLORS.command },
  ]
  const parts: React.ReactNode[] = []
  for (const { key, singular, plural, color } of KINDS) {
    const n = counts[key]
    if (n > 0) {
      if (parts.length > 0)
        parts.push(
          <Text key={`sep-${key}`} color={THEME.hint}>
            {' · '}
          </Text>,
        )
      parts.push(
        <Text key={key} color={color}>
          {n} {n === 1 ? singular : plural}
        </Text>,
      )
    }
  }
  if (parts.length === 0) return null
  return (
    <Text>
      <Text color={THEME.hint}>+ </Text>
      {parts}
    </Text>
  )
}

/**
 * Takes the whole {@link InstallSummary} rather than the six fields it reads,
 * so a count added to the engine's shape is at least visible here instead of
 * being structurally invisible to this file.
 */
function summaryLine(summary: InstallSummary): string {
  const { facets, textAssets, mcp } = summary
  const parts: string[] = []
  if (facets.installed > 0) parts.push(`${facets.installed} installed`)
  if (facets.updated > 0) parts.push(`${facets.updated} updated`)
  if (facets.repaired > 0) parts.push(`${facets.repaired} repaired`)
  if (facets.unchanged > 0) parts.push(`${facets.unchanged} unchanged`)
  if (facets.removed > 0) parts.push(`${facets.removed} removed`)
  parts.push(`${textAssets.written} asset${textAssets.written === 1 ? '' : 's'} written`)

  // Counted separately from assets, because they are: a server-only facet
  // writes no file and would otherwise summarize as having done nothing.
  //
  // Each status is its own count rather than one "written" total. Repaired
  // in particular is a distinct fact — the declaration did not change, the
  // native file had drifted — and folding it into "written" tells a user
  // their project changed when what changed was someone's config file.
  const servers = [
    describeServerCount(mcp.configurations.added, 'added'),
    describeServerCount(mcp.configurations.updated, 'updated'),
    describeServerCount(mcp.configurations.repaired, 'repaired'),
    describeServerCount(mcp.configurations.unchanged, 'unchanged'),
    describeServerCount(mcp.configurations.removed, 'removed'),
  ].filter((part) => part !== null)
  parts.push(...servers)

  if (mcp.declarations.aliased > 0) parts.push(`${mcp.declarations.aliased} server aliased`)
  if (mcp.declarations.omitted > 0) parts.push(`${mcp.declarations.omitted} server omitted`)
  return parts.join(' · ')
}

function describeServerCount(count: number, status: string): string | null {
  if (count === 0) return null
  return `${count} server config${count === 1 ? '' : 's'} ${status}`
}
