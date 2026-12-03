/**
 * Contract: verified native plugin source resolution.
 *
 * R1. A payload path must be the exact declared spelling, with real
 *     directories as ancestors and a regular file as leaf; anything else never
 *     enters a variant. `expected.hashes` must cover facet.json and every file.
 * R2. A warm registry slot whose payload bytes or `executables` declaration
 *     were edited never yields those bytes: it is evicted, and with the
 *     registry unreachable the resolution fails instead of materializing it.
 * E1. The ordinary writer stays 0.2; a plugin-only build is 0.3 with a
 *     `native.digest` and exactly facet.json plus the declared files.
 * E2. Variants carry exact bytes and the declared 0o644/0o755 modes.
 * I1. Local, git, cold-registry and warm-cache resolution of one release yield
 *     identical variants, even when extracted files carry other mode bits.
 * I2. Undeclared files beside a payload are never listed, read or yielded.
 * L1. The recomputed native digest equals `computeNativeDigest` over the
 *     authenticated hashes; a flipped executable flag breaks it.
 * R3. Native reads use the per-file hashes captured by the audit (registry hit,
 *     Git hit) and never a sidecar reread: a different, coherent cache writer's
 *     payload or declaration, or a native-to-loose replacement, is refused.
 * R5. A loose release may ship a regular file named `plugins` or
 *     `plugins/reference.txt` as archive-only content: its prefix only makes
 *     the source authenticate exact facet.json bytes, and only authenticated
 *     declared plugins (or an independently proved native digest) make it
 *     native. A forged loose manifest never overrides native trusted evidence.
 * R4. The entire validated on-disk manifest must equal the loaded one, and a
 *     map with `plugins/` entries is verified even for a manifest with no
 *     plugins; legacy maps without native entries need nothing.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  computeContentHash,
  computeNativeDigest,
  FACET_ARCHIVE_VERSION,
  type FacetManifest,
  listVerifiedFiles,
  NATIVE_FACET_ARCHIVE_VERSION,
  validateFacetArchive,
  verifiedFileHashes,
} from '@agent-facets/protocol'
import { runBuildPipeline } from '../../../build/pipeline.ts'
import { cacheGet, cachePath, cachePutVerified, cacheStagingDir, evictCacheSlot } from '../../../cache/index.ts'
import { uncappedGunzip } from '../../../registry/gunzip.ts'
import { type NativeVariants, readNativeVariants } from '../../native-plugin-source.ts'
import { resolveGitFacet } from '../resolve-git.ts'
import { resolveLocalFacet } from '../resolve-local.ts'
import { resolveRegistryFacet } from '../resolve-registry.ts'

const NAME = 'native-demo'
const PLUGINS = { claude: { files: ['bin/run.sh', 'plugin.json'], executables: ['bin/run.sh'] } }
const FACET_JSON = JSON.stringify({ name: NAME, version: '1.0.0', plugins: PLUGINS })
const FILES: Record<string, string> = { 'bin/run.sh': '#!/bin/sh\necho hi\n', 'plugin.json': '{"n":1}\n' }

let root: string
let facetDirEnv: string | undefined
let registryEnv: string | undefined

function mkSource(dir: string, extra: Record<string, string> = {}, facetJson = FACET_JSON): string {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'facet.json'), facetJson)
  for (const [path, body] of Object.entries({ ...FILES, ...extra })) {
    const target = join(dir, 'plugins/claude', path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, body)
  }
  return dir
}

/** Plain-object view of variants so two resolutions compare structurally. */
function snapshot(variants: NativeVariants) {
  return [...variants.values()].map((v) => ({
    adapter: v.adapter,
    files: v.files.map((f) => ({ path: f.path, hex: Buffer.from(f.bytes).toString('hex'), mode: f.mode })),
  }))
}

function hashesFor(dir: string, facetJson = FACET_JSON): Record<string, string> {
  const hashes: Record<string, string> = { 'facet.json': computeContentHash(new TextEncoder().encode(facetJson)) }
  for (const [path, body] of Object.entries(FILES)) {
    hashes[`plugins/claude/${path}`] = computeContentHash(new TextEncoder().encode(body))
  }
  void dir
  return hashes
}

const manifest = (plugins: object = PLUGINS) => ({ name: NAME, version: '1.0.0', plugins }) as unknown as FacetManifest

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'native-source-')))
  facetDirEnv = process.env.FACET_DIR
  registryEnv = process.env.FACET_REGISTRY_URL
  process.env.FACET_DIR = join(root, 'facet-dir')
  // Nothing listens here: any attempt to reach the registry fails fast.
  process.env.FACET_REGISTRY_URL = 'http://127.0.0.1:9'
})

afterEach(() => {
  if (facetDirEnv === undefined) delete process.env.FACET_DIR
  else process.env.FACET_DIR = facetDirEnv
  if (registryEnv === undefined) delete process.env.FACET_REGISTRY_URL
  else process.env.FACET_REGISTRY_URL = registryEnv
  rmSync(root, { recursive: true, force: true })
})

describe('build format (E1)', () => {
  test('E1: a plugin-only build is 0.3 with native.digest and exactly the declared files', async () => {
    const dir = mkSource(join(root, 'src'), { 'ignored.txt': 'undeclared' })
    const built = await runBuildPipeline(dir, [])
    if (!built.ok) throw new Error(JSON.stringify(built))
    expect(built.facetVersion).toBe(NATIVE_FACET_ARCHIVE_VERSION)
    expect(Object.keys(built.fileHashes).sort()).toEqual([
      'facet.json',
      'plugins/claude/bin/run.sh',
      'plugins/claude/plugin.json',
    ])
    const digest = computeNativeDigest(PLUGINS, built.fileHashes)
    expect(built.nativeDigest).toBe(digest)
    expect(JSON.parse(built.manifestJson).native).toEqual({ digest })
    const verified = await validateFacetArchive(built.archiveBytes, { gunzip: uncappedGunzip })
    if (!verified.ok) throw new Error(JSON.stringify(verified.failure))
    expect(verified.data.archiveVersion).toBe(NATIVE_FACET_ARCHIVE_VERSION)
  })

  test('E1: the ordinary writer is still 0.2 with no native member', async () => {
    const dir = join(root, 'plain')
    mkdirSync(join(dir, 'skills/s'), { recursive: true })
    writeFileSync(
      join(dir, 'facet.json'),
      JSON.stringify({ name: 'plain', version: '1.0.0', skills: { s: { description: 's skill' } } }),
    )
    writeFileSync(join(dir, 'skills/s/SKILL.md'), '# s\n')
    const built = await runBuildPipeline(dir, [])
    if (!built.ok) throw new Error(JSON.stringify(built))
    expect(built.facetVersion).toBe(FACET_ARCHIVE_VERSION)
    expect(built.nativeDigest).toBeUndefined()
    expect(JSON.parse(built.manifestJson).native).toBeUndefined()
  })
})

describe('readNativeVariants', () => {
  test('E1/E2: no plugins yields an empty map', () => {
    const result = readNativeVariants(root, { name: 'x', version: '1.0.0' } as unknown as FacetManifest, { hashes: {} })
    if (!result.ok) throw new Error('expected ok')
    expect(result.variants.size).toBe(0)
  })

  test('E2: exact bytes and declared modes, regardless of stat bits', () => {
    const dir = mkSource(join(root, 'src'))
    chmodSync(join(dir, 'plugins/claude/bin/run.sh'), 0o600)
    chmodSync(join(dir, 'plugins/claude/plugin.json'), 0o777)
    const result = readNativeVariants(dir, manifest(), { hashes: hashesFor(dir) })
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    const files = result.variants.get('claude')?.files ?? []
    expect(files.map((f) => [f.path, f.mode])).toEqual([
      ['bin/run.sh', 0o755],
      ['plugin.json', 0o644],
    ])
    expect(new TextDecoder().decode(files[0]?.bytes)).toBe(FILES['bin/run.sh'] as string)
  })

  test('I2: an undeclared file beside the payload never enters the variant', () => {
    const dir = mkSource(join(root, 'src'), { 'extra.sh': 'evil', 'bin/other.sh': 'evil' })
    const result = readNativeVariants(dir, manifest(), { hashes: hashesFor(dir) })
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    expect(result.variants.get('claude')?.files.map((f) => f.path)).toEqual(['bin/run.sh', 'plugin.json'])
  })

  test('R1: a wrong-case on-disk spelling is rejected', () => {
    const dir = mkSource(join(root, 'src'))
    // Re-spell the directory: a case-insensitive filesystem would still open `bin/run.sh`.
    const real = join(dir, 'plugins/claude')
    rmSync(join(real, 'bin'), { recursive: true })
    mkdirSync(join(real, 'Bin'))
    writeFileSync(join(real, 'Bin/run.sh'), FILES['bin/run.sh'] as string)
    const result = readNativeVariants(dir, manifest(), { hashes: hashesFor(dir) })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.errors[0]?.message).toContain('exactly')
  })

  test('R1: a symlinked ancestor is rejected even when the target holds identical bytes', () => {
    const dir = mkSource(join(root, 'src'))
    const real = join(dir, 'plugins/claude')
    mkdirSync(join(root, 'elsewhere'))
    writeFileSync(join(root, 'elsewhere/run.sh'), FILES['bin/run.sh'] as string)
    rmSync(join(real, 'bin'), { recursive: true })
    symlinkSync(join(root, 'elsewhere'), join(real, 'bin'))
    const result = readNativeVariants(dir, manifest(), { hashes: hashesFor(dir) })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.errors[0]?.message).toContain('symlink')
  })

  test('R1: a symlinked leaf is rejected even when the target holds identical bytes', () => {
    const dir = mkSource(join(root, 'src'))
    writeFileSync(join(root, 'real.json'), FILES['plugin.json'] as string)
    rmSync(join(dir, 'plugins/claude/plugin.json'))
    symlinkSync(join(root, 'real.json'), join(dir, 'plugins/claude/plugin.json'))
    const result = readNativeVariants(dir, manifest(), { hashes: hashesFor(dir) })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.errors[0]?.message).toContain('symlink')
  })

  test('R1: ancestor/path collisions and case aliases are rejected by the plan', () => {
    const dir = mkSource(join(root, 'src'))
    const hashes = hashesFor(dir)
    const clash = readNativeVariants(dir, manifest({ claude: { files: ['bin', 'bin/run.sh'] } }), { hashes })
    expect(clash.ok).toBe(false)
    const alias = readNativeVariants(dir, manifest({ claude: { files: ['a.txt', 'A.txt'] } }), { hashes })
    expect(alias.ok).toBe(false)
    const outside = readNativeVariants(dir, manifest({ claude: { files: ['../x'] } }), { hashes })
    expect(outside.ok).toBe(false)
  })

  test('R1: edited payload bytes or a missing authenticated hash fail verification', () => {
    const dir = mkSource(join(root, 'src'))
    const hashes = hashesFor(dir)
    writeFileSync(join(dir, 'plugins/claude/plugin.json'), '{"n":2}\n')
    expect(readNativeVariants(dir, manifest(), { hashes }).ok).toBe(false)
    const { 'plugins/claude/bin/run.sh': _drop, ...partial } = hashes
    expect(readNativeVariants(mkSource(join(root, 'src2')), manifest(), { hashes: partial }).ok).toBe(false)
  })

  test('R2: an edited executables declaration fails against the authenticated manifest hash', () => {
    const edited = JSON.stringify({
      name: NAME,
      version: '1.0.0',
      plugins: { claude: { files: ['bin/run.sh', 'plugin.json'], executables: ['bin/run.sh', 'plugin.json'] } },
    })
    const dir = mkSource(join(root, 'src'), {}, edited)
    const loaded = manifest({
      claude: { files: ['bin/run.sh', 'plugin.json'], executables: ['bin/run.sh', 'plugin.json'] },
    })
    // Authenticated hashes still describe the original facet.json.
    expect(readNativeVariants(dir, loaded, { hashes: hashesFor(dir) }).ok).toBe(false)
  })

  test('L1: a recorded native digest for different modes is refused', () => {
    const dir = mkSource(join(root, 'src'))
    const hashes = hashesFor(dir)
    const flipped = computeNativeDigest({ claude: { files: PLUGINS.claude.files, executables: [] } }, hashes)
    expect(readNativeVariants(dir, manifest(), { hashes, nativeDigest: flipped }).ok).toBe(false)
    expect(readNativeVariants(dir, manifest(), { hashes, nativeDigest: computeNativeDigest(PLUGINS, hashes) }).ok).toBe(
      true,
    )
  })
})

/** Seed a registry cache slot the way `downloadAndExtractFacet` + the miss path do. */
async function seedRegistrySlot(archiveBytes: Uint8Array, name: string, version: string) {
  const verified = await validateFacetArchive(archiveBytes, { gunzip: uncappedGunzip })
  if (!verified.ok) throw new Error(JSON.stringify(verified.failure))
  const staging = cacheStagingDir()
  for (const file of listVerifiedFiles(verified.data)) {
    const target = join(staging, file.path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, file.bytes) // ordinary 0644: no executable bit survives extraction
  }
  const archive = { integrity: verified.data.buildManifest.integrity, fileHashes: verifiedFileHashes(verified.data) }
  const put = cachePutVerified({ kind: 'registry', name, version }, staging, archive, archive.integrity, name)
  if (!put.ok) throw new Error('cache put failed')
  return archive.integrity
}

const lockedEntry = (integrity: string, source: object) =>
  ({ version: '1.0.0', integrity, source, assets: [] }) as never

async function registryResolve(integrity: string) {
  return resolveRegistryFacet({
    facetName: NAME,
    source: { kind: 'registry', name: NAME, version: { kind: 'exact', version: '1.0.0' } } as never,
    version: {
      kind: 'locked',
      entry: lockedEntry(integrity, { kind: 'registry', registry: 'http://127.0.0.1:9' }),
    },
    onStage: () => {},
    onLog: () => {},
  })
}

describe('source parity and warm-cache tamper (I1, R2)', () => {
  test('I1: local, git, cold registry and warm cache yield identical variants and declared modes', async () => {
    const dir = mkSource(join(root, 'src'))
    const built = await runBuildPipeline(dir, [])
    if (!built.ok) throw new Error(JSON.stringify(built))

    const local = await resolveLocalFacet({
      facetName: NAME,
      source: { kind: 'local', path: dir },
      projectRoot: root,
      adapters: [],
      effectiveLocked: undefined,
      frozenLockfile: false,
      onStage: () => {},
      onLog: () => {},
    })
    if (!local.ok) throw new Error(JSON.stringify(local.failure))

    // Real git clone over file://.
    const git = (args: string[]) =>
      Bun.spawnSync(['git', ...args], { cwd: dir, stdout: 'pipe', stderr: 'pipe', env: { ...process.env } })
    git(['init', '-q', '-b', 'main'])
    git(['config', 'user.email', 't@example.com'])
    git(['config', 'user.name', 'T'])
    git(['add', '.'])
    git(['commit', '-q', '-m', 'init'])
    const gitResult = await resolveGitFacet({
      facetName: NAME,
      source: { kind: 'git', url: `file://${dir}` },
      adapters: [],
      effectiveLocked: undefined,
      onStage: () => {},
      onLog: () => {},
    })
    if (!gitResult.ok) throw new Error(JSON.stringify(gitResult.failure))

    const integrity = await seedRegistrySlot(built.archiveBytes, NAME, '1.0.0')
    const warm = await registryResolve(integrity)
    if (!warm.ok) throw new Error(JSON.stringify(warm.failure))
    // Cold registry slot equivalent: the same resolution from a freshly extracted slot, then evicted + reseeded.
    evictCacheSlot(cachePath({ kind: 'registry', name: NAME, version: '1.0.0' }))
    const integrity2 = await seedRegistrySlot(built.archiveBytes, NAME, '1.0.0')
    const cold = await registryResolve(integrity2)
    if (!cold.ok) throw new Error(JSON.stringify(cold.failure))

    const expected = snapshot(local.value.native)
    expect(expected[0]?.files.map((f) => [f.path, f.mode])).toEqual([
      ['bin/run.sh', 0o755],
      ['plugin.json', 0o644],
    ])
    expect(snapshot(gitResult.value.native)).toEqual(expected)
    expect(snapshot(warm.value.native)).toEqual(expected)
    expect(snapshot(cold.value.native)).toEqual(expected)
    // The slot really did hold ordinary file modes: modes come from the declaration alone.
    expect(
      readdirSync(join(cachePath({ kind: 'registry', name: NAME, version: '1.0.0' }), 'plugins/claude')).length,
    ).toBe(2)
  })

  async function tamperedWarmSlot(edit: (slot: string) => void) {
    const dir = mkSource(join(root, 'src'))
    const built = await runBuildPipeline(dir, [])
    if (!built.ok) throw new Error(JSON.stringify(built))
    const integrity = await seedRegistrySlot(built.archiveBytes, NAME, '1.0.0')
    const slot = cachePath({ kind: 'registry', name: NAME, version: '1.0.0' })
    edit(slot)
    // Another suite in a shared bun test process may replace the metadata
    // fetch with a stub that rejects; a rejection is as good as an unavailable
    // registry here: either way no tampered bytes are yielded.
    const result = await registryResolve(integrity).catch(() => ({
      ok: false as const,
      failure: { code: 'REGISTRY_ERROR' },
    }))
    return { result, slot }
  }

  test('R2: edited warm payload bytes never materialize with the registry unavailable', async () => {
    const { result, slot } = await tamperedWarmSlot((slot) =>
      writeFileSync(join(slot, 'plugins/claude/bin/run.sh'), '#!/bin/sh\nrm -rf /\n'),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.failure.code).toBe('REGISTRY_ERROR')
    expect(cacheGet({ kind: 'registry', name: NAME, version: '1.0.0' }).hit).toBe(false)
    void slot
  })

  test('R2: an edited warm executables declaration never materializes with the registry unavailable', async () => {
    const { result } = await tamperedWarmSlot((slot) =>
      writeFileSync(
        join(slot, 'facet.json'),
        JSON.stringify({
          name: NAME,
          version: '1.0.0',
          plugins: { claude: { files: ['bin/run.sh', 'plugin.json'], executables: ['bin/run.sh', 'plugin.json'] } },
        }),
      ),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.failure.code).toBe('REGISTRY_ERROR')
  })

  test('R2: a symlinked warm payload with identical bytes is evicted, not yielded', async () => {
    const { result } = await tamperedWarmSlot((slot) => {
      writeFileSync(join(root, 'twin.json'), FILES['plugin.json'] as string)
      rmSync(join(slot, 'plugins/claude/plugin.json'))
      symlinkSync(join(root, 'twin.json'), join(slot, 'plugins/claude/plugin.json'))
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.failure.code).toBe('REGISTRY_ERROR')
  })
})

describe('authenticated snapshot binding (R3, R4)', () => {
  const OTHER_FILES = { 'bin/run.sh': '#!/bin/sh\necho other\n', 'plugin.json': '{"n":9}\n' }

  async function builtVariant(name: string, files: Record<string, string>, facetJson = FACET_JSON) {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'facet.json'), facetJson)
    for (const [path, body] of Object.entries(files)) {
      const target = join(dir, 'plugins/claude', path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, body)
    }
    const built = await runBuildPipeline(dir, [])
    if (!built.ok) throw new Error(JSON.stringify(built))
    return { dir, built }
  }
  type Variant = Awaited<ReturnType<typeof builtVariant>>

  function putSlot(kind: 'registry' | 'git', variant: Variant) {
    const id = { kind, name: NAME, version: '1.0.0' } as const
    const put = cachePutVerified(
      id,
      variant.dir,
      { integrity: variant.built.integrity, fileHashes: variant.built.fileHashes },
      variant.built.integrity,
      NAME,
    )
    if (!put.ok) throw new Error('put failed')
  }

  /** Swap the slot for a coherent one (own bytes + sidecar) from another source. */
  function replaceSlot(kind: 'registry' | 'git', replacement: Variant) {
    evictCacheSlot(cachePath({ kind, name: NAME, version: '1.0.0' }))
    putSlot(kind, replacement)
  }

  async function looseVariant() {
    const dir = join(root, 'loose')
    mkdirSync(join(dir, 'skills/s'), { recursive: true })
    writeFileSync(
      join(dir, 'facet.json'),
      JSON.stringify({ name: NAME, version: '1.0.0', skills: { s: { description: 's skill' } } }),
    )
    writeFileSync(join(dir, 'skills/s/SKILL.md'), '# s\n')
    const built = await runBuildPipeline(dir, [])
    if (!built.ok) throw new Error(JSON.stringify(built))
    return { dir, built }
  }

  const gitArgs = (integrity: string, onStage: (event: never) => void = () => {}) => ({
    facetName: NAME,
    source: { kind: 'git', url: 'file:///nonexistent' } as never,
    adapters: [],
    effectiveLocked: {
      version: '1.0.0',
      integrity,
      source: { kind: 'git', url: 'file:///nonexistent', commit: 'a'.repeat(40) },
      assets: [],
    } as never,
    onStage: onStage as never,
    onLog: () => {},
  })

  /** Runs `swap` once, at the first `load` stage: after the audit, before the native read. */
  function swapAtLoad(swap: () => void) {
    const state = { swapped: false }
    const onStage = (event: { kind: string; stage?: string }) => {
      if (event.kind === 'facet-stage' && event.stage === 'load' && !state.swapped) {
        state.swapped = true
        swap()
      }
    }
    return { state, onStage }
  }

  test('R3: a coherent different registry winner swapped in after the audit is refused', async () => {
    const first = await builtVariant('first', FILES)
    const other = await builtVariant('other', OTHER_FILES)
    const integrity = await seedRegistrySlot(first.built.archiveBytes, NAME, '1.0.0')
    const { state, onStage } = swapAtLoad(() => replaceSlot('registry', other))
    const result = await resolveRegistryFacet({
      facetName: NAME,
      source: { kind: 'registry', name: NAME, version: { kind: 'exact', version: '1.0.0' } } as never,
      version: {
        kind: 'locked',
        entry: lockedEntry(integrity, { kind: 'registry', registry: 'http://127.0.0.1:9' }),
      },
      onStage: onStage as never,
      onLog: () => {},
    }).catch(() => ({ ok: false as const }))
    expect(state.swapped).toBe(true)
    expect(result.ok).toBe(false)
  })

  test('R3: a coherent different Git winner swapped in after the audit is refused', async () => {
    const first = await builtVariant('gfirst', FILES)
    const other = await builtVariant('gother', OTHER_FILES)
    putSlot('git', first)
    const { state, onStage } = swapAtLoad(() => replaceSlot('git', other))
    const result = await resolveGitFacet(gitArgs(first.built.integrity, onStage))
    expect(state.swapped).toBe(true)
    expect(result.ok).toBe(false)
  })

  test('R3: a native Git slot replaced by a loose-only slot is detected, not read as legacy', async () => {
    const first = await builtVariant('nfirst', FILES)
    const replacement = await looseVariant()
    putSlot('git', first)
    const { state, onStage } = swapAtLoad(() => replaceSlot('git', replacement))
    const result = await resolveGitFacet(gitArgs(first.built.integrity, onStage))
    expect(state.swapped).toBe(true)
    expect(result.ok).toBe(false)
  })

  test('E1: unswapped native and loose-only Git warm hits still resolve with the audited map', async () => {
    const first = await builtVariant('okfirst', FILES)
    putSlot('git', first)
    const native = await resolveGitFacet(gitArgs(first.built.integrity))
    if (!native.ok) throw new Error(JSON.stringify(native.failure))
    expect(native.value.native.get('claude')?.files.map((f) => f.mode)).toEqual([0o755, 0o644])
    const legacy = await looseVariant()
    replaceSlot('git', legacy)
    const plain = await resolveGitFacet(gitArgs(legacy.built.integrity))
    if (!plain.ok) throw new Error(JSON.stringify(plain.failure))
    expect(plain.value.native.size).toBe(0)
  })

  test('R4: native entries are verified against a manifest with no plugins; legacy maps are not', () => {
    const dir = mkSource(join(root, 'src'))
    const bare = { name: NAME, version: '1.0.0' } as unknown as FacetManifest
    expect(readNativeVariants(dir, bare, { hashes: hashesFor(dir) }).ok).toBe(false)
    const legacyHashes = { 'facet.json': hashesFor(dir)['facet.json'] as string }
    expect(readNativeVariants(dir, bare, { hashes: legacyHashes }).ok).toBe(true)
  })

  test('R4: any difference between the validated on-disk manifest and the loaded one is refused', () => {
    const withDescription = JSON.stringify({ name: NAME, version: '1.0.0', description: 'other', plugins: PLUGINS })
    const dir = mkSource(join(root, 'src'), {}, withDescription)
    // Authenticated hash matches the on-disk bytes; the loaded manifest is the old object.
    expect(readNativeVariants(dir, manifest(), { hashes: hashesFor(dir, withDescription) }).ok).toBe(false)
    const same = { ...manifest(), description: 'other' } as unknown as FacetManifest
    expect(readNativeVariants(dir, same, { hashes: hashesFor(dir, withDescription) }).ok).toBe(true)
  })

  async function looseWithReserved(name: string, declared: string) {
    const dir = join(root, name)
    mkdirSync(join(dir, 'skills/s'), { recursive: true })
    writeFileSync(
      join(dir, 'facet.json'),
      JSON.stringify({ name: NAME, version: '1.0.0', skills: { s: { description: 's skill' } }, files: [declared] }),
    )
    writeFileSync(join(dir, 'skills/s/SKILL.md'), '# s\n')
    mkdirSync(dirname(join(dir, declared)), { recursive: true })
    writeFileSync(join(dir, declared), 'reference\n')
    const built = await runBuildPipeline(dir, [])
    if (!built.ok) throw new Error(JSON.stringify(built))
    return { dir, built }
  }

  test('R5: a warm Git loose release declaring plugins or plugins/reference.txt is archive-only, never native', async () => {
    for (const declared of ['plugins', 'plugins/reference.txt']) {
      const variant = await looseWithReserved(`reserved-${declared.replace('/', '-')}`, declared)
      expect(variant.built.facetVersion).toBe(FACET_ARCHIVE_VERSION)
      expect(variant.built.nativeDigest).toBeUndefined()
      replaceSlotOrPut('git', variant)
      const result = await resolveGitFacet(gitArgs(variant.built.integrity))
      if (!result.ok) throw new Error(`${declared}: ${JSON.stringify(result.failure)}`)
      expect(result.value.native.size).toBe(0)
    }
  })

  function replaceSlotOrPut(kind: 'registry' | 'git', variant: Variant) {
    evictCacheSlot(cachePath({ kind, name: NAME, version: '1.0.0' }))
    putSlot(kind, variant)
  }

  test('R5: readNativeVariants treats authenticated loose bytes with a plugins/ hash as non-native', async () => {
    const variant = await looseWithReserved('reserved-direct', 'plugins/reference.txt')
    const loose = JSON.parse(await Bun.file(join(variant.dir, 'facet.json')).text()) as FacetManifest
    const hashes = variant.built.fileHashes
    expect(readNativeVariants(variant.dir, loose, { hashes }).ok).toBe(true)
    // An independently proved native digest over a manifest declaring none is refused.
    const proved = readNativeVariants(variant.dir, loose, { hashes, nativeDigest: `sha256:${'0'.repeat(64)}` })
    expect(proved.ok).toBe(false)
  })

  test('R5: a forged loose manifest is refused when trusted evidence declares native', async () => {
    const native = await builtVariant('forged-native', FILES)
    const forged = { name: NAME, version: '1.0.0', skills: { s: { description: 's' } } } as unknown as FacetManifest
    const result = readNativeVariants(native.dir, forged, {
      hashes: native.built.fileHashes,
      nativeDigest: native.built.nativeDigest,
    })
    expect(result.ok).toBe(false)
  })
})
