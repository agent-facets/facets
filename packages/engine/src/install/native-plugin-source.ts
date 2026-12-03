/**
 * Verified native plugin payloads for one resolved facet.
 *
 * Every source kind (local build tree, git clone or slot, registry slot)
 * funnels through {@link readNativeVariants}. The directory it reads is
 * untrusted storage: a registry slot holds extracted bytes with no mode
 * guarantee, and a warm cache can be edited between runs. So nothing here
 * trusts the directory:
 *
 *   - Only the files the verified `facet.json` declares are read, by exact
 *     path. Undeclared files beside them are never listed, read or yielded.
 *   - Each path is walked component by component: the directory entry must be
 *     spelled exactly (a case-insensitive filesystem would otherwise accept
 *     `Bin/Run.sh`), every ancestor must be a real directory, and the leaf a
 *     regular file. A symlink anywhere on the path is refused.
 *   - Bytes are hashed and must equal the authenticated per-file hash, and
 *     `facet.json` itself must equal its authenticated hash and agree with
 *     the manifest passed in, so the `executables` declaration is verified
 *     bytes too.
 *   - The native digest is recomputed from the hashes of the bytes read and
 *     must equal the digest derived from the authenticated hashes (and the
 *     build's recorded `native.digest` when one is supplied).
 *   - Modes come only from the declaration (`0o755` for a declared
 *     executable, `0o644` otherwise). Stat bits are never consulted, and no
 *     payload is ever executed.
 *
 * Contract:
 * R1. `expected.hashes` maps canonical inner-archive paths to authenticated
 *     `sha256:` hashes and must cover `facet.json` and every declared file.
 * E1. A facet without `plugins` yields an empty map. When the authenticated
 *     hashes carry `plugins/` entries (or a native digest is recorded), the
 *     on-disk manifest must still be the authenticated bytes and equal the
 *     loaded manifest, so a native package swapped for a loose-only one is
 *     refused, never read as legacy. The prefix alone never makes a facet
 *     native: a loose release may ship a file named `plugins` or
 *     `plugins/reference.txt`; only authenticated declared plugins or a
 *     recorded native digest do.
 * E2. Success yields, per adapter, the declared files sorted by path with
 *     exact bytes and declared mode.
 * I1. The result is identical for local, git, cold and warm registry reads of
 *     the same release, whatever mode bits the extracted files carry.
 * L1. The recomputed native digest equals `computeNativeDigest` over the
 *     authenticated hashes.
 */
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { NativeFileMode, ValidationError } from '@agent-facets/common'
import {
  compareCodeUnits,
  computeContentHash,
  computeNativeDigest,
  FACET_MANIFEST_FILE,
  type FacetManifest,
  PLUGINS_DIRECTORY,
  planArchiveEntries,
  validateFacetManifest,
} from '@agent-facets/protocol'

/** One verified payload file, relative to `plugins/<adapter>/`. */
export interface NativePayloadFile {
  readonly path: string
  readonly bytes: Uint8Array
  /** `0o755` for a declared executable, `0o644` otherwise. */
  readonly mode: NativeFileMode
  /** Authenticated `sha256:` content hash. */
  readonly hash: string
}

/** One adapter's verified native payload. */
export interface NativeVariant {
  readonly adapter: string
  /** Files sorted by code-unit path order. */
  readonly files: readonly NativePayloadFile[]
}

/** adapter -> verified variant, in adapter code-unit order. */
export type NativeVariants = ReadonlyMap<string, NativeVariant>

export interface NativeSourceExpectation {
  /** Authenticated per-file hashes (build result, or audited cache sidecar). */
  readonly hashes: Readonly<Record<string, string>>
  /** The build's recorded `native.digest`, when one is available. */
  readonly nativeDigest?: string | undefined
}

export type ReadNativeVariantsResult =
  | { readonly ok: true; readonly variants: NativeVariants }
  | { readonly ok: false; readonly errors: ValidationError[] }

function fail(path: string, message: string, expected: string, actual: string): ReadNativeVariantsResult {
  return { ok: false, errors: [{ path, message, expected, actual }] }
}

type SafeRead = { ok: true; bytes: Uint8Array } | { ok: false; reason: string }

/**
 * Read `rel` under `root` without following links. Each component must be
 * listed under its exact spelling by its parent directory; every ancestor must
 * be a directory (never a symlink) and the leaf a regular file.
 */
function readRegularFileExact(root: string, rel: string): SafeRead {
  const parts = rel.split('/')
  let current = root
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as string
    if (part === '' || part === '.' || part === '..') return { ok: false, reason: 'unsafe path component' }
    let names: string[]
    try {
      names = readdirSync(current)
    } catch {
      return { ok: false, reason: `missing directory for "${part}"` }
    }
    if (!names.includes(part)) return { ok: false, reason: `no entry spelled exactly "${part}"` }
    current = join(current, part)
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(current)
    } catch {
      return { ok: false, reason: `"${part}" is unreadable` }
    }
    if (stat.isSymbolicLink()) return { ok: false, reason: `"${part}" is a symlink` }
    if (i < parts.length - 1) {
      if (!stat.isDirectory()) return { ok: false, reason: `ancestor "${part}" is not a directory` }
    } else if (!stat.isFile()) {
      return { ok: false, reason: `"${part}" is not a regular file` }
    }
  }
  try {
    return { ok: true, bytes: new Uint8Array(readFileSync(current)) }
  } catch {
    return { ok: false, reason: 'unreadable' }
  }
}

/** Key-order-independent JSON text, for comparing two parses of one declaration. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort(compareCodeUnits)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * Read and verify every declared native variant of `manifest` from `dir`.
 * Never throws; never reads an undeclared path.
 */
export function readNativeVariants(
  dir: string,
  manifest: FacetManifest,
  expected: NativeSourceExpectation,
): ReadNativeVariantsResult {
  const plugins = manifest.plugins
  // A `plugins/` hash prefix only says the facet.json bytes must be
  // authenticated; it never decides nativeness (a loose release may ship a
  // file named `plugins` or `plugins/reference.txt`).
  const prefixed = Object.keys(expected.hashes).some((path) => path.startsWith(`${PLUGINS_DIRECTORY}/`))
  // Legacy and loose-only loads acquire no native prerequisite.
  if (plugins === undefined && !prefixed && expected.nativeDigest === undefined)
    return { ok: true, variants: new Map() }

  if (plugins !== undefined) {
    const planned = planArchiveEntries(manifest)
    if (!planned.ok) return { ok: false, errors: planned.errors }
  }

  // The declaration (including `executables`) must be the authenticated bytes.
  const manifestHash = expected.hashes[FACET_MANIFEST_FILE]
  if (manifestHash === undefined) {
    return fail(FACET_MANIFEST_FILE, 'No authenticated hash for the manifest.', 'a hash for facet.json', 'missing')
  }
  const manifestRead = readRegularFileExact(dir, FACET_MANIFEST_FILE)
  if (!manifestRead.ok) {
    return fail(FACET_MANIFEST_FILE, `Manifest could not be read: ${manifestRead.reason}.`, 'a regular file', 'unsafe')
  }
  const observedManifestHash = computeContentHash(manifestRead.bytes)
  if (observedManifestHash !== manifestHash) {
    return fail(
      FACET_MANIFEST_FILE,
      'Manifest differs from its authenticated hash.',
      manifestHash,
      observedManifestHash,
    )
  }
  // The whole validated on-disk manifest (not just `plugins`) must be the
  // object loadFacetContent saw, so a different cache winner is refused.
  const onDisk = validateFacetManifest(manifestRead.bytes)
  if (!onDisk.ok) {
    return fail(FACET_MANIFEST_FILE, 'Manifest is not a valid facet manifest.', 'a valid manifest', 'invalid')
  }
  if (canonicalJson(onDisk.data) !== canonicalJson(manifest)) {
    return fail(FACET_MANIFEST_FILE, 'Loaded manifest differs from the verified manifest.', 'same', 'differs')
  }
  // Nativeness comes only from the authenticated declaration (equal to the
  // loaded manifest here) or an independently proved native digest.
  if (plugins === undefined) {
    if (expected.nativeDigest !== undefined) {
      return fail(
        FACET_MANIFEST_FILE,
        'A native digest is recorded but the authenticated manifest declares no plugins.',
        'plugins declared',
        'none',
      )
    }
    return { ok: true, variants: new Map() }
  }

  const authenticatedDigest = computeNativeDigest(plugins, expected.hashes)
  if (expected.nativeDigest !== undefined && expected.nativeDigest !== authenticatedDigest) {
    return fail(
      'native.digest',
      'Native digest does not match the authenticated hashes.',
      authenticatedDigest,
      expected.nativeDigest,
    )
  }

  const variants = new Map<string, NativeVariant>()
  const observedHashes: Record<string, string> = {}
  for (const adapter of Object.keys(plugins).sort(compareCodeUnits)) {
    const plugin = plugins[adapter]
    if (plugin === undefined) continue
    const executables = new Set(plugin.executables ?? [])
    const files: NativePayloadFile[] = []
    for (const path of [...plugin.files].sort(compareCodeUnits)) {
      const archivePath = `${PLUGINS_DIRECTORY}/${adapter}/${path}`
      const authenticated = expected.hashes[archivePath]
      if (authenticated === undefined) {
        return fail(archivePath, 'No authenticated hash for a declared plugin file.', 'a hash', 'missing')
      }
      const read = readRegularFileExact(dir, archivePath)
      if (!read.ok) {
        return fail(
          archivePath,
          `Plugin file rejected: ${read.reason}.`,
          'an exactly spelled regular file',
          read.reason,
        )
      }
      const hash = computeContentHash(read.bytes)
      if (hash !== authenticated) {
        return fail(archivePath, 'Plugin file differs from its authenticated hash.', authenticated, hash)
      }
      observedHashes[archivePath] = hash
      files.push({ path, bytes: read.bytes, mode: executables.has(path) ? 0o755 : 0o644, hash })
    }
    variants.set(adapter, { adapter, files })
  }

  const recomputed = computeNativeDigest(plugins, observedHashes)
  if (recomputed !== authenticatedDigest) {
    return fail('native.digest', 'Recomputed native digest differs.', authenticatedDigest, recomputed)
  }
  return { ok: true, variants }
}
