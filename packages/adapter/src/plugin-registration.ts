/**
 * Shared planning helpers for host-native plugin registration.
 *
 * Published as the `@agent-facets/adapter/plugin-registration` subpath rather
 * than from the SDK root, so the contract-owned root barrel is unchanged.
 *
 * Everything here is read-only. A plan is built from the request's explicit
 * `desiredPlugins` and `previousPlugins`; the latter is the engine's ownership
 * evidence and is used ONLY to recognise entries already in the host's
 * settings as ours. Evidence that matches nothing in the settings plans
 * nothing, and an entry that does not match the evidence is foreign and refuses
 * the whole plan before any mutation is returned.
 */
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { FileMutation, FileState } from '@agent-facets/common'
import {
  encodeText,
  errorMessage,
  isStrictlyInside,
  readFileState,
  stateHoldsBytes,
  validateContainedRelativePath,
} from './asset-fs.ts'
import { isPlainObject } from './mcp-native-values.ts'
import type {
  NativeManifestFile,
  NativeManifestInfo,
  NativePlanFailure,
  NativePluginTarget,
  PlanNativeRegistrationRequest,
  PlanNativeRegistrationResult,
  Validated,
} from './types.ts'

export type FailedNativePlan = { ok: false; failure: NativePlanFailure }

/** A kebab-case slug of 1 to 64 characters, used for plugin and marketplace names. */
export function isSafePluginName(name: unknown): name is string {
  return typeof name === 'string' && /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(name)
}

/** A refusal that names the path and why; nothing has been mutated. */
export function refuseNativePlan(path: string, detail: string): FailedNativePlan {
  return { ok: false, failure: { code: 'unsupported-object', path, detail } }
}

/**
 * Read and validate one native manifest.
 *
 * The first of `manifestPaths` present among `files` is used. The result
 * requires both a safe name and a non-empty version: native releases are
 * compared against the facet's version, so an unversioned manifest is invalid
 * here rather than silently accepted.
 */
export function readNativeManifest(
  files: readonly NativeManifestFile[],
  manifestPaths: readonly [string, ...string[]],
): Validated<NativeManifestInfo> {
  const matching = files.filter((file) => manifestPaths.includes(file.path))
  const path = manifestPaths.find((candidate) => matching.some((file) => file.path === candidate)) ?? manifestPaths[0]
  const copies = matching.filter((file) => file.path === path)
  const fail = (at: string, expected: string, actual: string, message: string): Validated<NativeManifestInfo> => ({
    ok: false,
    errors: [{ path: at, expected, actual, message }],
  })
  const first = copies[0]
  if (first === undefined) {
    return fail(path, manifestPaths.join(' or '), 'absent', 'missing native plugin manifest')
  }
  if (copies.length > 1) return fail(path, 'one file per path', `${copies.length} files`, 'duplicate manifest path')

  let manifest: unknown
  try {
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(first.contents))
  } catch (error) {
    return fail(path, 'a JSON object', 'invalid JSON', errorMessage(error))
  }
  if (!isPlainObject(manifest)) {
    return fail(path, 'a JSON object', typeof manifest, 'invalid native plugin manifest')
  }
  const { name, version } = manifest
  if (!isSafePluginName(name)) {
    return fail(`${path}.name`, 'a kebab-case slug of 1-64 characters', typeof name, 'invalid native plugin name')
  }
  if (typeof version !== 'string' || version === '' || version.trim() !== version) {
    return fail(
      `${path}.version`,
      'a non-empty version string without surrounding whitespace',
      version === undefined ? 'absent' : typeof version,
      'invalid native plugin version',
    )
  }
  return { ok: true, data: { identity: name, version } }
}

/** Read a text file's exact state and decoded text (`null` when absent). */
export function readPluginText(path: string): { ok: true; state: FileState; text: string | null } | FailedNativePlan {
  const result = readFileState(path)
  if (!result.ok) {
    const { failure } = result
    if (failure.code === 'io-failed' || failure.code === 'unsupported-object') return { ok: false, failure }
    return refuseNativePlan(path, 'file cannot be read')
  }
  if (result.state.kind === 'absent') return { ...result, text: null }
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(result.state.contents)
    return { ...result, text }
  } catch (error) {
    return refuseNativePlan(path, errorMessage(error))
  }
}

/** One settings key: what ownership evidence says it was, and what it should become. */
export interface PluginConfigEdit {
  readonly table: string
  readonly key: string
  readonly previous: unknown
  readonly desired: unknown
  /** The exact value that means "owned but disabled"; kept while the entry stays desired. */
  readonly disabled?: false | { enabled: false }
}

/**
 * Check every key against the decoded settings the host will consume, and
 * return the edits that actually change something.
 *
 * An existing value must equal the evidence (`previous`) or its disabled form;
 * anything else is foreign or modified and refuses the plan. Evidence never
 * authorises a deletion by itself: it must match what the settings hold now.
 */
export function reconcilePluginKeys(
  path: string,
  root: Record<string, unknown>,
  edits: readonly PluginConfigEdit[],
): { ok: true; changed: readonly PluginConfigEdit[] } | FailedNativePlan {
  const changed: PluginConfigEdit[] = []
  for (const edit of edits) {
    const table = Object.hasOwn(root, edit.table) ? root[edit.table] : undefined
    if (table !== undefined && !isPlainObject(table)) {
      return refuseNativePlan(path, `"${edit.table}" must be an object of plugin entries`)
    }
    const current = table !== undefined && Object.hasOwn(table, edit.key) ? table[edit.key] : undefined
    const disabled =
      edit.previous !== undefined && edit.disabled !== undefined && isDeepStrictEqual(current, edit.disabled)
    if (disabled && edit.desired !== undefined) continue
    if (current !== undefined && !disabled && !isDeepStrictEqual(current, edit.previous)) {
      return refuseNativePlan(
        path,
        `"${edit.table}" entry "${edit.key}" is foreign or changed since this installation registered it`,
      )
    }
    if (!isDeepStrictEqual(current, edit.desired)) changed.push(edit)
  }
  return { ok: true, changed }
}

/** One edit per plugin named in either list, keyed `<name>@<marketplace>`. */
export function pluginTargetsAsEdits(
  request: PlanNativeRegistrationRequest,
  table: string,
  activation: true | { enabled: true },
): PluginConfigEdit[] {
  const previous = new Set(request.previousPlugins.map((target) => target.name))
  const desired = new Set(request.desiredPlugins.map((target) => target.name))
  return [...new Set([...previous, ...desired])].sort().map((name) => ({
    table,
    key: `${name}@${request.marketplaceName}`,
    previous: previous.has(name) ? activation : undefined,
    desired: desired.has(name) ? activation : undefined,
    disabled: activation === true ? false : { enabled: false },
  }))
}

/** The catalog entry source for a package-root-relative path. */
export function catalogSource(target: NativePluginTarget): string {
  return `./${target.path}`
}

type Catalog = (targets: readonly NativePluginTarget[]) => Record<string, unknown>

/** The host-specific settings step: its (optional) mutation, or a refusal. */
export type SettingsPlan = { ok: true; mutation?: FileMutation } | FailedNativePlan

/**
 * Validate the request, check the catalog's ownership, delegate the settings
 * edit, and order the exact mutations.
 *
 * The catalog is generated as a unit and belongs to exactly this installation:
 * an existing catalog must equal what the previous evidence would have
 * generated, or the plan is refused with nothing written.
 */
export function planNativeRegistration(
  request: PlanNativeRegistrationRequest,
  relativeCatalogPath: string,
  catalog: Catalog,
  planSettings: () => SettingsPlan,
): PlanNativeRegistrationResult {
  if (request.scope !== 'project') {
    return { ok: false, failure: { code: 'unsupported-scope', scope: request.scope } }
  }
  const { desiredPlugins: desired, previousPlugins: previous } = request
  if (desired.length === 0 && previous.length === 0) return { ok: true, action: { kind: 'unchanged' } }

  if (!isAbsolute(request.projectRoot)) {
    return { ok: false, failure: { code: 'outside-project', path: request.projectRoot } }
  }
  if (!isAbsolute(request.marketplaceRoot) || !isStrictlyInside(request.marketplaceRoot, request.projectRoot)) {
    return { ok: false, failure: { code: 'outside-project', path: request.marketplaceRoot } }
  }
  if (!isSafePluginName(request.marketplaceName)) {
    return refuseNativePlan(request.marketplaceRoot, 'invalid native marketplace name')
  }
  for (const targets of [desired, previous]) {
    const names = new Set<string>()
    const paths = new Set<string>()
    for (const target of targets) {
      if (!isSafePluginName(target.name) || names.has(target.name)) {
        return { ok: false, failure: { code: 'unknown-package', name: target.name } }
      }
      if (!validateContainedRelativePath(target.path).ok || paths.has(target.path)) {
        return { ok: false, failure: { code: 'invalid-plugin-path', name: target.name, path: target.path } }
      }
      names.add(target.name)
      paths.add(target.path)
    }
  }

  const path = join(request.marketplaceRoot, relativeCatalogPath)
  const currentCatalog = readPluginText(path)
  if (!currentCatalog.ok) return currentCatalog
  if (currentCatalog.text !== null) {
    let parsed: unknown
    try {
      parsed = JSON.parse(currentCatalog.text)
    } catch (error) {
      return refuseNativePlan(path, errorMessage(error))
    }
    if (previous.length === 0 || !isDeepStrictEqual(parsed, catalog(sortedTargets(previous)))) {
      return refuseNativePlan(path, 'marketplace catalog is foreign or changed since this installation registered it')
    }
  }

  const settings = planSettings()
  if (!settings.ok) return settings

  let catalogMutation: FileMutation | undefined
  const state = currentCatalog.state
  if (desired.length > 0) {
    const contents = encodeText(`${JSON.stringify(catalog(sortedTargets(desired)), null, 2)}\n`)
    if (!stateHoldsBytes(state, contents))
      catalogMutation = { kind: 'write', path, boundary: request.projectRoot, expected: state, contents }
  } else if (state.kind === 'regular-file') {
    catalogMutation = { kind: 'delete', path, boundary: request.projectRoot, expected: state }
  }

  // Publish the catalog before enabling it, and disable it before removing the catalog.
  const ordered = desired.length > 0 ? [catalogMutation, settings.mutation] : [settings.mutation, catalogMutation]
  const [head, ...rest] = ordered.filter((mutation) => mutation !== undefined)
  return head
    ? { ok: true, action: { kind: 'mutate', mutations: [head, ...rest] } }
    : { ok: true, action: { kind: 'unchanged' } }
}

function sortedTargets(targets: readonly NativePluginTarget[]): NativePluginTarget[] {
  return [...targets].sort((left, right) => (left.name < right.name ? -1 : Number(left.name > right.name)))
}
