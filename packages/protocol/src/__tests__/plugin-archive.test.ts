/**
 * Contract: native-bearing archive format 0.3.
 *
 * R1. `plugins[adapter] = { files, executables? }`; paths are relative to the
 *     implicit `plugins/<adapter>/`; `executables` is a subset of `files`.
 *     Paths outside the portable grammar, unknown executables, and empty
 *     plugins are rejected.
 * R2. Tag 0.3 is accepted only with a `native` member; a 0.3 document without
 *     it is unsupported (not reinterpreted).
 * E1. A plugin-only release verifies as 0.3; plugin files are `archive-only`
 *     entries (membership comes from the embedded facet.json).
 * E2. A 0.2 or 0.1 archive that claims `plugins` fails (no silent loss).
 * I1. 0.1 and 0.2 behavior is unchanged: SUPPORTED_FACET_VERSIONS stays
 *     [0.1, 0.2] and a plugin-free archive still verifies as 0.2.
 * R3. Only a manifest declaring a nonempty `plugins` reserves the root
 *     `plugins` path: a loose 0.2 archive may declare a regular file named
 *     `plugins` or `plugins/reference.txt` as archive-only content, and
 *     `assets/plugins/...` is never reserved. An explicit empty `plugins: {}`
 *     is invalid authoring even beside a valid loose asset.
 * L1. The native digest binds descriptor, path/mode facts and bytes: flipping
 *     an executable bit, a path, or a byte changes it.
 */
import { describe, expect, test } from 'bun:test'
import {
  computeContentHash,
  computeNativeDigest,
  FACET_ARCHIVE_VERSION,
  NATIVE_FACET_ARCHIVE_VERSION,
  parseBuildManifestDocument,
  planArchiveEntries,
  SUPPORTED_FACET_VERSIONS,
  validateFacetArchive,
  validateFacetManifest,
} from '@agent-facets/protocol'
import { buildCurrentArchive, okGunzip } from './archive-helpers.ts'

type Plugins = Record<string, { files: string[]; executables?: string[] }>

const PLUGINS: Plugins = { claude: { files: ['bin/run.sh', 'plugin.json'], executables: ['bin/run.sh'] } }

function manifestJson(plugins: Plugins | undefined = PLUGINS, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ name: 'native-facet', version: '1.0.0', ...(plugins && { plugins }), ...extra })
}

function innerFor(plugins: Plugins = PLUGINS): Record<string, string> {
  const inner: Record<string, string> = { 'facet.json': manifestJson(plugins) }
  for (const [adapter, plugin] of Object.entries(plugins)) {
    for (const file of plugin.files) inner[`plugins/${adapter}/${file}`] = `content:${file}`
  }
  return inner
}

/** Build a 0.3 archive; `digestPlugins` lets tests record a digest for a different descriptor. */
function buildNative(inner = innerFor(), digestPlugins: Plugins = PLUGINS) {
  return buildCurrentArchive(inner, (bm) => ({
    ...bm,
    facetVersion: 0.3,
    native: { digest: computeNativeDigest(digestPlugins, bm.files) },
  }))
}

async function verify(bytes: Uint8Array) {
  return validateFacetArchive(bytes, { gunzip: okGunzip })
}

describe('plugin archive 0.3', () => {
  test('E1: a minimal plugin-only release builds and verifies as 0.3', async () => {
    const result = await verify(buildNative().outerBytes)
    if (!result.ok) throw new Error(JSON.stringify(result.failure))
    expect(result.data.archiveVersion).toBe(NATIVE_FACET_ARCHIVE_VERSION)
    if (result.data.archiveVersion !== NATIVE_FACET_ARCHIVE_VERSION) throw new Error('expected a native 0.3 archive')
    const kinds = Object.fromEntries(result.data.entries.map((e) => [e.path, e.kind]))
    expect(kinds).toEqual({
      'facet.json': 'manifest',
      'plugins/claude/bin/run.sh': 'archive-only',
      'plugins/claude/plugin.json': 'archive-only',
    })
  })

  test('E1: the plan classifies plugin files as archive-only', () => {
    const plan = planArchiveEntries({ plugins: PLUGINS })
    if (!plan.ok) throw new Error('plan failed')
    expect(plan.data.filter((e) => e.kind === 'archive-only').map((e) => e.path)).toEqual([
      'plugins/claude/bin/run.sh',
      'plugins/claude/plugin.json',
    ])
  })

  test('R1: path, executable, adapter and empty-plugin violations are rejected', () => {
    const bad: Plugins[] = [
      { claude: { files: ['../escape.sh'] } },
      { claude: { files: ['/abs.sh'] } },
      { claude: { files: ['a.sh'], executables: ['b.sh'] } },
      { claude: { files: ['a.sh'], executables: ['a.sh', 'a.sh'] } },
      { claude: { files: [] } },
      { 'Bad/Name': { files: ['a.sh'] } },
      { claude: { files: ['a.sh', 'a.sh'] } },
    ]
    for (const plugins of bad) {
      expect(validateFacetManifest(manifestJson(plugins)).ok).toBe(false)
    }
    expect(validateFacetManifest(manifestJson(PLUGINS)).ok).toBe(true)
  })

  test('R1: a top-level file cannot reach into plugins/', () => {
    const result = validateFacetManifest(manifestJson(PLUGINS, { files: ['plugins/claude/extra.sh'] }))
    expect(result.ok).toBe(false)
  })

  test('E1: tampering with a plugin file byte fails verification', async () => {
    const original = JSON.parse(buildNative().buildManifestJson)
    const tampered = buildNative({ ...innerFor(), 'plugins/claude/bin/run.sh': 'evil' })
    // Same digest recorded for original bytes, different bytes shipped.
    const mixed = buildCurrentArchive({ ...innerFor(), 'plugins/claude/bin/run.sh': 'evil' }, (bm) => ({
      ...bm,
      facetVersion: 0.3,
      native: {
        digest: original.native.digest,
      },
    }))
    expect((await verify(tampered.outerBytes)).ok).toBe(true) // self-consistent different release
    const result = await verify(mixed.outerBytes)
    expect(result.ok).toBe(false)
  })

  test('L1: executable tampering (mode fact) fails even with a recomputed integrity', async () => {
    // Producer recorded executables [bin/run.sh]; attacker rewrites facet.json
    // to also mark plugin.json executable and recomputes integrity + hashes.
    const forged: Plugins = {
      claude: { files: ['bin/run.sh', 'plugin.json'], executables: ['bin/run.sh', 'plugin.json'] },
    }
    const archive = buildNative(innerFor(forged), PLUGINS)
    const result = await verify(archive.outerBytes)
    if (result.ok) expect.unreachable()
    if (result.failure.code !== 'validation') expect.unreachable()
    expect(result.failure.errors[0]?.path).toBe('build-manifest.json.native.digest')
  })

  test('L1: digest changes with mode, path and bytes', () => {
    const hashes = (v: string) => ({
      'plugins/claude/bin/run.sh': computeContentHash(v),
      'plugins/claude/plugin.json': computeContentHash('p'),
    })
    const base = computeNativeDigest(PLUGINS, hashes('a'))
    expect(computeNativeDigest(PLUGINS, hashes('a'))).toBe(base)
    expect(computeNativeDigest(PLUGINS, hashes('b'))).not.toBe(base)
    expect(
      computeNativeDigest({ claude: { files: ['bin/run.sh', 'plugin.json'], executables: [] } }, hashes('a')),
    ).not.toBe(base)
    expect(computeNativeDigest({ claude: { files: ['bin/x.sh', 'plugin.json'] } }, hashes('a'))).not.toBe(base)
    // declaration order is not significant
    expect(
      computeNativeDigest(
        { claude: { files: ['plugin.json', 'bin/run.sh'], executables: ['bin/run.sh'] } },
        hashes('a'),
      ),
    ).toBe(base)
  })

  test('R2: a 0.3 document without a native member is unsupported', () => {
    const doc = JSON.parse(buildNative().buildManifestJson)
    delete doc.native
    const result = parseBuildManifestDocument(JSON.stringify(doc))
    if (result.ok) expect.unreachable()
    expect(result.failure.code).toBe('unsupported-facet-version')
  })

  test('R2: a malformed native member is a 0.3 schema violation', () => {
    const doc = JSON.parse(buildNative().buildManifestJson)
    doc.native = { digest: 'nope' }
    const result = parseBuildManifestDocument(JSON.stringify(doc))
    if (result.ok) expect.unreachable()
    expect(result.failure.code).toBe('schema-violation')
  })

  test('0.3 requires plugins in the embedded manifest', async () => {
    const inner = {
      'facet.json': JSON.stringify({ name: 'x', version: '1.0.0', agents: { a: { description: 'd' } } }),
      'agents/a.md': '# a',
    }
    const archive = buildCurrentArchive(inner, (bm) => ({
      ...bm,
      facetVersion: 0.3,
      native: { digest: `sha256:${'0'.repeat(64)}` },
    }))
    expect((await verify(archive.outerBytes)).ok).toBe(false)
  })

  test('E2: a 0.2 archive claiming plugins fails instead of losing them', async () => {
    const archive = buildCurrentArchive(innerFor())
    const result = await verify(archive.outerBytes)
    if (result.ok) expect.unreachable()
    if (result.failure.code !== 'validation') expect.unreachable()
    expect(result.failure.errors[0]?.path).toBe('facet.json.plugins')
  })

  test('E2: a legacy 0.1 archive claiming plugins fails', async () => {
    const { assembleOuterTar, assembleTar, collectArchiveEntries, computeAssetHashes, INNER_ARCHIVE_NAME } =
      await import('@agent-facets/protocol')
    const { gz } = await import('./archive-helpers.ts')
    const json = JSON.stringify({
      name: 'legacy-facet',
      version: '1.0.0',
      agents: { a: { description: 'd' } },
      plugins: PLUGINS,
    })
    const entries = collectArchiveEntries(
      { name: 'legacy-facet', version: '1.0.0', agents: { a: { description: 'd', prompt: '# a' } } },
      json,
    )
    const tar = assembleTar(entries)
    const bm = JSON.stringify({
      facetVersion: 0.1,
      archive: INNER_ARCHIVE_NAME,
      integrity: computeContentHash(tar),
      assets: computeAssetHashes(entries),
    })
    const result = await verify(assembleOuterTar(bm, gz(tar)))
    expect(result.ok).toBe(false)
    if (result.ok) expect.unreachable()
    if (result.failure.code !== 'validation') throw new Error(`expected validation failure, got ${result.failure.code}`)
    expect(String(result.failure.errors[0]?.message)).toContain('without a "plugins" declaration')
  })

  test('I1: loose formats are unchanged', async () => {
    expect(SUPPORTED_FACET_VERSIONS).toEqual([0.1, 0.2])
    expect(FACET_ARCHIVE_VERSION).toBe(0.2)
    const loose = buildCurrentArchive({
      'facet.json': JSON.stringify({ name: 'loose', version: '1.0.0', agents: { a: { description: 'd' } } }),
      'agents/a.md': '# a',
    })
    const result = await verify(loose.outerBytes)
    if (!result.ok) throw new Error('loose failed')
    expect(result.data.archiveVersion).toBe(0.2)
  })

  test('R3: a loose 0.2 archive may declare a file named plugins or plugins/reference.txt', async () => {
    for (const declared of ['plugins', 'plugins/reference.txt', 'assets/plugins/reference.txt']) {
      const inner = {
        'facet.json': JSON.stringify({
          name: 'loose',
          version: '1.0.0',
          agents: { a: { description: 'd' } },
          files: [declared],
        }),
        'agents/a.md': '# a',
        [declared]: 'reference',
      }
      const result = await verify(buildCurrentArchive(inner).outerBytes)
      if (!result.ok) throw new Error(`${declared}: ${JSON.stringify(result.failure)}`)
      expect(result.data.archiveVersion).toBe(0.2)
      if (result.data.archiveVersion !== 0.2) expect.unreachable()
      const kinds = Object.fromEntries(result.data.entries.map((e) => [e.path, e.kind]))
      expect(kinds[declared]).toBe('archive-only')
    }
  })

  test('R3: a native-bearing manifest still reserves plugins and plugins/', () => {
    for (const declared of ['plugins', 'plugins/reference.txt', 'plugins/claude/extra.sh']) {
      expect(validateFacetManifest(manifestJson(PLUGINS, { files: [declared] })).ok).toBe(false)
    }
    expect(validateFacetManifest(manifestJson(PLUGINS, { files: ['assets/plugins/reference.txt'] })).ok).toBe(true)
  })

  test('R3: an explicit empty plugins object is invalid even beside a loose asset', () => {
    const json = JSON.stringify({ name: 'x', version: '1.0.0', agents: { a: { description: 'd' } }, plugins: {} })
    expect(validateFacetManifest(json).ok).toBe(false)
    expect(planArchiveEntries({ agents: { a: {} }, plugins: {}, files: ['plugins/r.txt'] }).ok).toBe(true)
  })
})
