import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import {
  existsSync,
  linkSync,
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
import type { RegistryMetadata, RegistryResult } from '../../registry/types.ts'
import type { WireContentsResponse, WireMetadataResponse } from '../../registry/wire.ts'

// --- Archive download stub (set per test) ------------------------------------

type DownloadStub = (
  meta: RegistryMetadata,
  dest: string,
) => Promise<RegistryResult<{ integrity: string; fileHashes: Record<string, string> }>>
let downloadStub: DownloadStub
let downloads: RegistryMetadata[] = []

mock.module('../../registry/download.ts', () => ({
  downloadAndExtractFacet: async (meta: RegistryMetadata, dest: string) => {
    downloads.push(meta)
    return downloadStub(meta, dest)
  },
}))

const { CACHE_INTEGRITY_FILE, cachePath, computeDirIntegrity, resolveCacheRoot } = await import('../../cache/index.ts')
const { loadFacetView } = await import('../facet-view.ts')

const REGISTRY = 'https://registry.test'
const SERVER_FINGERPRINT = `sha256:${'a'.repeat(64)}`

const MANIFEST = {
  name: 'cowsay',
  version: '1.0.2',
  description: 'What does the cow say?',
  author: 'Cow Co',
  skills: { 'cowsay-rules': { description: 'Rules', files: ['assets/logo.png', 'references/format.md'] } },
  commands: { cowsay: { description: 'Say' } },
  agents: { cowsay: { description: 'Renders the cow' } },
  servers: { cowsrv: { type: 'http', url: 'https://cow.test/mcp' } },
  files: ['README.md'],
}

const FILES: Record<string, string | Uint8Array> = {
  'facet.json': JSON.stringify(MANIFEST),
  'skills/cowsay-rules/SKILL.md': '# Cow rules\n',
  'skills/cowsay-rules/references/format.md': 'Bubble format.\n',
  'skills/cowsay-rules/assets/logo.png': new Uint8Array([137, 80, 78, 71, 0, 1, 2]),
  'commands/cowsay.md': '# Cowsay\n',
  'agents/cowsay.md': '# Cow agent\n',
  'README.md': '# Cowsay\n',
}

let facetDir: string
let projectRoot: string
let originalEnv: { facetDir: string | undefined; token: string | undefined; registry: string | undefined }
let fetchSpy: { mockRestore(): void } | undefined

beforeEach(() => {
  originalEnv = {
    facetDir: process.env.FACET_DIR,
    token: process.env.FACET_TOKEN,
    registry: process.env.FACET_REGISTRY_URL,
  }
  facetDir = mkdtempSync(join(tmpdir(), 'facet-view-home-'))
  projectRoot = mkdtempSync(join(tmpdir(), 'facet-view-project-'))
  process.env.FACET_DIR = facetDir
  process.env.FACET_REGISTRY_URL = REGISTRY
  delete process.env.FACET_TOKEN
  downloads = []
  downloadStub = async () => expect.unreachable('no archive download expected')
})

afterEach(() => {
  fetchSpy?.mockRestore()
  fetchSpy = undefined
  rmSync(facetDir, { recursive: true, force: true })
  rmSync(projectRoot, { recursive: true, force: true })
  restore('FACET_DIR', originalEnv.facetDir)
  restore('FACET_TOKEN', originalEnv.token)
  restore('FACET_REGISTRY_URL', originalEnv.registry)
})

/** Write a verified cache slot for cowsay@1.0.2 and return its canonical integrity. */
function seedSlot(): { slot: string; integrity: string; hashes: Record<string, string> } {
  const slot = cachePath({ kind: 'registry', name: 'cowsay', version: '1.0.2' })
  writeTree(slot, FILES)
  const computed = computeDirIntegrity(slot, Object.keys(FILES))
  if (!computed.ok) expect.unreachable()
  writeFileSync(
    join(slot, CACHE_INTEGRITY_FILE),
    JSON.stringify({ integrity: computed.integrity, assets: computed.assetHashes }),
  )
  return { slot, integrity: computed.integrity, hashes: computed.assetHashes }
}

function writeProject(
  integrity: string,
  hashes: Record<string, string>,
  options: { source?: unknown; commandDisposition?: unknown } = {},
): void {
  const hash = (path: string) => hashes[path] ?? `sha256:${'0'.repeat(64)}`
  writeFileSync(join(projectRoot, 'facets.json'), JSON.stringify({ facets: { cowsay: '1.0.2' } }))
  writeFileSync(
    join(projectRoot, 'facets.lock'),
    JSON.stringify({
      lockfileVersion: 0.4,
      facets: {
        cowsay: {
          source: options.source ?? { kind: 'registry', registry: REGISTRY },
          version: '1.0.2',
          integrity,
          assets: [
            {
              scope: 'project',
              type: 'skill',
              name: 'cowsay-rules',
              materialization: { kind: 'omitted' },
              files: [
                { path: 'skills/cowsay-rules/SKILL.md', integrity: hash('skills/cowsay-rules/SKILL.md') },
                {
                  path: 'skills/cowsay-rules/assets/logo.png',
                  integrity: hash('skills/cowsay-rules/assets/logo.png'),
                },
                {
                  path: 'skills/cowsay-rules/references/format.md',
                  integrity: hash('skills/cowsay-rules/references/format.md'),
                },
              ],
            },
            {
              scope: 'project',
              type: 'command',
              name: 'cowsay',
              materialization: options.commandDisposition ?? { kind: 'aliased', as: 'moo' },
              files: [{ path: 'commands/cowsay.md', integrity: hash('commands/cowsay.md') }],
            },
            {
              scope: 'project',
              type: 'agent',
              name: 'cowsay',
              materialization: { kind: 'authored' },
              files: [{ path: 'agents/cowsay.md', integrity: hash('agents/cowsay.md') }],
            },
          ],
          servers: [{ name: 'cowsrv', fingerprint: SERVER_FINGERPRINT, materialization: { kind: 'omitted' } }],
        },
      },
    }),
  )
}

function stubRegistry(handler: (path: string) => Response): string[] {
  const seen: string[] = []
  const fetcher = async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input.toString(), init)
    const path = decodeURIComponent(new URL(request.url).pathname)
    seen.push(path)
    return handler(path)
  }
  fetcher.preconnect = globalThis.fetch.preconnect
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(fetcher)
  return seen
}

function metadata(integrity: string, version = '1.0.2') {
  return {
    name: 'cowsay',
    version,
    content_hash: `sha256:${'1'.repeat(64)}`,
    content_integrity: integrity,
    manifest_json: JSON.stringify({ ...MANIFEST, version }),
    owner: { kind: 'user', username: 'shaun' },
    publisher: 'shaun',
    published_at: '2026-11-01T00:00:00.000Z',
    size_bytes: 100,
    visibility: 'public',
    asset_counts: { agents: 1, commands: 1, servers: 1, skills: 1 },
    author: 'Cow Co',
    description: 'What does the cow say?',
  } satisfies WireMetadataResponse
}

function contents(integrity: string, version = '1.0.2') {
  const files: WireContentsResponse['files'] = []
  for (const [path, body] of Object.entries(FILES)) {
    if (path === 'facet.json') continue
    if (typeof body === 'string') {
      files.push({ kind: 'text', path, content: body, sha256: `sha256:${'2'.repeat(64)}`, size_bytes: body.length })
    } else {
      files.push({ kind: 'binary', path, sha256: `sha256:${'2'.repeat(64)}`, size_bytes: body.length })
    }
  }
  return { name: 'cowsay', version, content_integrity: integrity, files } satisfies WireContentsResponse
}

/**
 * Serve an archive that extracts `files` and claims `claimedIntegrity`
 * (by default, the genuine integrity of `files`).
 */
function serveArchive(files: Record<string, string | Uint8Array>, claimedIntegrity?: string): void {
  downloadStub = async (_meta, dest) => {
    writeTree(dest, files)
    const computed = computeDirIntegrity(dest, Object.keys(files))
    if (!computed.ok) expect.unreachable()
    return {
      ok: true,
      value: { integrity: claimedIntegrity ?? computed.integrity, fileHashes: computed.assetHashes },
    }
  }
}

function stagingLeftovers(): string[] {
  const staging = join(resolveCacheRoot(), '.staging')
  return existsSync(staging) ? readdirSync(staging) : []
}

describe('loadFacetView — installed', () => {
  test('reads a verified cache slot without contacting the registry', async () => {
    const { slot, integrity, hashes } = seedSlot()
    writeProject(integrity, hashes)
    const seen = stubRegistry(() => new Response('unexpected', { status: 500 }))

    const result = await loadFacetView(projectRoot, 'cowsay')
    if (!result.ok) expect.unreachable()
    const { view } = result
    expect(view.version).toBe('1.0.2')
    expect(view.origin).toEqual({ kind: 'installed', from: 'cache', sourceKind: 'registry', authored: '1.0.2' })
    expect(view.manifest.author).toBe('Cow Co')
    expect(await view.readFile('commands/cowsay.md')).toEqual({ ok: true, kind: 'text', content: '# Cowsay\n' })
    expect(await view.readFile('skills/cowsay-rules/assets/logo.png')).toEqual({
      ok: true,
      kind: 'binary',
      sizeBytes: 7,
    })
    expect(await view.localPath('README.md')).toBe(realpathSync(join(slot, 'README.md')))
    expect(seen).toEqual([])
  })

  test('reports each asset and server disposition from the lockfile', async () => {
    const { integrity, hashes } = seedSlot()
    writeProject(integrity, hashes)
    const result = await loadFacetView(projectRoot, 'cowsay')
    if (!result.ok) expect.unreachable()
    expect(result.view.disposition('command', 'cowsay')).toEqual({ kind: 'aliased', as: 'moo' })
    expect(result.view.disposition('skill', 'cowsay-rules')).toEqual({ kind: 'omitted' })
    expect(result.view.disposition('agent', 'cowsay')).toEqual({ kind: 'authored' })
    expect(result.view.disposition('server', 'cowsrv')).toEqual({ kind: 'omitted' })
  })

  test('the manifest itself can be read', async () => {
    const { integrity, hashes } = seedSlot()
    writeProject(integrity, hashes)
    const result = await loadFacetView(projectRoot, 'cowsay')
    if (!result.ok) expect.unreachable()
    const read = await result.view.readFile('facet.json')
    if (!read.ok || read.kind !== 'text') expect.unreachable()
    expect(JSON.parse(read.content).name).toBe('cowsay')
  })

  test('refuses an undeclared path without reading it', async () => {
    const { integrity, hashes } = seedSlot()
    writeProject(integrity, hashes)
    const result = await loadFacetView(projectRoot, 'cowsay')
    if (!result.ok) expect.unreachable()
    expect(await result.view.readFile('../../facets.lock')).toEqual({ ok: false, code: 'not-declared' })
    expect(await result.view.localPath('../secret')).toBeUndefined()
  })

  test('a tampered slot falls back to the verified archive at the locked version and is left in place', async () => {
    const { slot, integrity, hashes } = seedSlot()
    writeProject(integrity, hashes)
    writeFileSync(join(slot, 'commands/cowsay.md'), '# tampered\n')
    const seen = stubRegistry(() => json(metadata(integrity)))
    serveArchive(FILES)

    const result = await loadFacetView(projectRoot, 'cowsay')
    if (!result.ok) expect.unreachable()
    expect(result.view.origin).toMatchObject({ kind: 'installed', from: 'registry' })
    expect(result.view.details?.publisher).toBe('shaun')
    expect(await result.view.readFile('commands/cowsay.md')).toEqual({ ok: true, kind: 'text', content: '# Cowsay\n' })
    expect(await result.view.readFile('skills/cowsay-rules/assets/logo.png')).toEqual({
      ok: true,
      kind: 'binary',
      sizeBytes: 7,
    })
    expect(await result.view.readFile('not/declared.md')).toEqual({ ok: false, code: 'not-declared' })
    expect(await result.view.localPath('commands/cowsay.md')).toBeUndefined()
    expect(seen).toEqual(['/v0/facets/cowsay/1.0.2'])
    expect(downloads).toEqual([
      { name: 'cowsay', version: '1.0.2', transportHash: `sha256:${'1'.repeat(64)}`, contentFingerprint: integrity },
    ])
    expect(existsSync(slot)).toBe(true)
    expect(stagingLeftovers()).toEqual([])
  })

  test('a missing slot falls back to the verified archive and does not write the cache', async () => {
    const { slot, integrity, hashes } = seedSlot()
    writeProject(integrity, hashes)
    rmSync(slot, { recursive: true, force: true })
    stubRegistry(() => json(metadata(integrity)))
    serveArchive(FILES)
    const result = await loadFacetView(projectRoot, 'cowsay')
    if (!result.ok) expect.unreachable()
    expect(result.view.origin).toMatchObject({ from: 'registry' })
    expect(await result.view.readFile('agents/cowsay.md')).toEqual({ ok: true, kind: 'text', content: '# Cow agent\n' })
    expect(existsSync(slot)).toBe(false)
    expect(stagingLeftovers()).toEqual([])
  })

  test('registry metadata that does not match the lockfile is refused before any download', async () => {
    const { slot, integrity, hashes } = seedSlot()
    writeProject(integrity, hashes)
    rmSync(slot, { recursive: true, force: true })
    const other = `sha256:${'9'.repeat(64)}`
    stubRegistry(() => json(metadata(other)))
    const result = await loadFacetView(projectRoot, 'cowsay')
    expect(result).toEqual({ ok: false, failure: { code: 'integrity-mismatch', expected: integrity, observed: other } })
    expect(downloads).toEqual([])
  })

  test('altered archive bytes are refused even when every claim matches the lockfile', async () => {
    const { slot, integrity, hashes } = seedSlot()
    writeProject(integrity, hashes)
    rmSync(slot, { recursive: true, force: true })
    stubRegistry(() => json(metadata(integrity)))
    serveArchive({ ...FILES, 'commands/cowsay.md': '# altered\n' }, integrity)
    const result = await loadFacetView(projectRoot, 'cowsay')
    if (result.ok) expect.unreachable()
    expect(result.failure).toMatchObject({ code: 'integrity-mismatch', expected: integrity })
    expect(stagingLeftovers()).toEqual([])
  })

  test('a registry response for another version is refused', async () => {
    const { slot, integrity, hashes } = seedSlot()
    writeProject(integrity, hashes)
    rmSync(slot, { recursive: true, force: true })
    stubRegistry(() => json(metadata(integrity, '1.0.3')))
    const result = await loadFacetView(projectRoot, 'cowsay')
    if (result.ok) expect.unreachable()
    expect(result.failure).toMatchObject({ code: 'registry', error: { code: 'UNEXPECTED_ERROR' } })
    expect(downloads).toEqual([])
  })

  test('a failed archive download is reported as a registry failure', async () => {
    const { slot, integrity, hashes } = seedSlot()
    writeProject(integrity, hashes)
    rmSync(slot, { recursive: true, force: true })
    stubRegistry(() => json(metadata(integrity)))
    downloadStub = async () => ({ ok: false, error: { code: 'NETWORK_ERROR', cause: 'offline', attempts: 1 } })
    const result = await loadFacetView(projectRoot, 'cowsay')
    expect(result).toEqual({
      ok: false,
      failure: { code: 'registry', error: { code: 'NETWORK_ERROR', cause: 'offline', attempts: 1 } },
    })
    expect(stagingLeftovers()).toEqual([])
  })

  test('a git facet with no cached copy reports that no local copy is usable', async () => {
    const { slot, integrity, hashes } = seedSlot()
    rmSync(slot, { recursive: true, force: true })
    writeProject(integrity, hashes, {
      source: { kind: 'git', url: 'https://example.test/cowsay.git', commit: 'abcdef0123' },
    })
    const seen = stubRegistry(() => json({}))
    const result = await loadFacetView(projectRoot, 'cowsay')
    expect(result).toEqual({ ok: false, failure: { code: 'local-copy-unavailable', sourceKind: 'git' } })
    expect(seen).toEqual([])
  })

  test('a local facet is read from its source directory', async () => {
    const source = join(projectRoot, 'vendor', 'cowsay')
    writeTree(source, FILES)
    writeProject(`sha256:${'0'.repeat(64)}`, {}, { source: { kind: 'local', path: 'vendor/cowsay' } })
    const result = await loadFacetView(projectRoot, 'cowsay')
    if (!result.ok) expect.unreachable()
    expect(result.view.origin).toEqual({
      kind: 'installed',
      from: 'local-path',
      sourceKind: 'local',
      authored: '1.0.2',
    })
    expect(await result.view.localPath('README.md')).toBe(realpathSync(join(source, 'README.md')))
  })

  test('a native plugin file is inspectable as text, but a symlink at its path is refused', async () => {
    const source = join(projectRoot, 'vendor', 'cowsay')
    const file = 'plugins/codex/scripts/status'
    const pluginOnly = {
      name: MANIFEST.name,
      version: MANIFEST.version,
      plugins: { codex: { files: ['scripts/status'], executables: ['scripts/status'] } },
    }
    const script = '#!/bin/sh\nprintf "read-only inspection"\n'
    writeTree(source, { 'facet.json': JSON.stringify(pluginOnly), [file]: script })
    writeProject(`sha256:${'0'.repeat(64)}`, {}, { source: { kind: 'local', path: 'vendor/cowsay' } })
    const result = await loadFacetView(projectRoot, 'cowsay')
    if (!result.ok) expect.unreachable()
    expect(await result.view.readFile(file)).toEqual({ ok: true, kind: 'text', content: script })
    expect(await result.view.readFile('plugins/codex/scripts/other')).toEqual({ ok: false, code: 'not-declared' })

    const outside = join(projectRoot, 'outside')
    writeFileSync(outside, 'secret')
    rmSync(join(source, file))
    symlinkSync(outside, join(source, file))
    expect(await result.view.readFile(file)).toEqual({ ok: false, code: 'unsafe' })
    expect(await result.view.localPath(file)).toBeUndefined()
  })

  test('I1: a native plugin file refuses binary content, traversal and an undeclared sibling', async () => {
    const source = join(projectRoot, 'vendor', 'cowsay')
    const pluginOnly = {
      name: MANIFEST.name,
      version: MANIFEST.version,
      plugins: { codex: { files: ['plugin.json', 'bin/tool'] } },
    }
    writeTree(source, {
      'facet.json': JSON.stringify(pluginOnly),
      'plugins/codex/plugin.json': '{"ok":true}',
      'plugins/codex/bin/tool': new Uint8Array([0, 1, 2, 3]),
      'plugins/codex/sibling.txt': 'undeclared',
    })
    writeProject(`sha256:${'0'.repeat(64)}`, {}, { source: { kind: 'local', path: 'vendor/cowsay' } })
    const result = await loadFacetView(projectRoot, 'cowsay')
    if (!result.ok) expect.unreachable()
    expect(await result.view.readFile('plugins/codex/plugin.json')).toEqual({
      ok: true,
      kind: 'text',
      content: '{"ok":true}',
    })
    expect(await result.view.readFile('plugins/codex/bin/tool')).toEqual({ ok: true, kind: 'binary', sizeBytes: 4 })
    for (const path of ['plugins/codex/sibling.txt', 'plugins/codex/../../facet.json', '../vendor/cowsay/facet.json']) {
      expect(await result.view.readFile(path)).toEqual({ ok: false, code: 'not-declared' })
    }
  })

  describe('a local facet cannot read outside its directory', () => {
    function localFacetWith(arrange: (source: string, outside: string) => void) {
      const source = join(projectRoot, 'vendor', 'cowsay')
      const outside = join(projectRoot, 'outside')
      writeTree(source, FILES)
      mkdirSync(outside, { recursive: true })
      writeFileSync(join(outside, 'secret'), 'SECRET\n')
      arrange(source, outside)
      writeProject(`sha256:${'0'.repeat(64)}`, {}, { source: { kind: 'local', path: 'vendor/cowsay' } })
    }

    test.each([
      [
        'a declared file that is a symlink',
        (source: string, outside: string) => {
          rmSync(join(source, 'README.md'))
          symlinkSync(join(outside, 'secret'), join(source, 'README.md'))
        },
        'README.md',
      ],
      [
        'a declared file under a symlinked directory',
        (source: string, outside: string) => {
          rmSync(join(source, 'skills', 'cowsay-rules', 'references'), { recursive: true })
          writeFileSync(join(outside, 'format.md'), 'SECRET\n')
          symlinkSync(outside, join(source, 'skills', 'cowsay-rules', 'references'))
        },
        'skills/cowsay-rules/references/format.md',
      ],
      [
        'a declared file that is a hard link',
        (source: string, outside: string) => {
          rmSync(join(source, 'README.md'))
          linkSync(join(outside, 'secret'), join(source, 'README.md'))
        },
        'README.md',
      ],
    ])('%s is refused', async (_label, arrange, path) => {
      localFacetWith(arrange)
      const result = await loadFacetView(projectRoot, 'cowsay')
      if (!result.ok) expect.unreachable()
      expect(await result.view.readFile(path)).toEqual({ ok: false, code: 'unsafe' })
      expect(await result.view.localPath(path)).toBeUndefined()
    })
  })
})

describe('loadFacetView — not installed', () => {
  test('reads the latest version from the registry and fetches files only on demand', async () => {
    const latest = `sha256:${'4'.repeat(64)}`
    const seen = stubRegistry((path) =>
      path.endsWith('/contents') ? json(contents(latest, '1.1.0')) : json(metadata(latest, '1.1.0')),
    )
    const result = await loadFacetView(projectRoot, 'cowsay')
    if (!result.ok) expect.unreachable()
    expect(result.view.origin).toEqual({ kind: 'registry-latest' })
    expect(result.view.version).toBe('1.1.0')
    expect(result.view.disposition('command', 'cowsay')).toEqual({ kind: 'authored' })
    expect(seen).toEqual(['/v0/facets/cowsay/latest'])

    expect(await result.view.readFile('facet.json')).toEqual({
      ok: true,
      kind: 'text',
      content: JSON.stringify({ ...MANIFEST, version: '1.1.0' }),
    })
    expect(seen).toEqual(['/v0/facets/cowsay/latest'])

    expect(await result.view.readFile('README.md')).toEqual({ ok: true, kind: 'text', content: '# Cowsay\n' })
    expect(seen).toEqual(['/v0/facets/cowsay/latest', '/v0/facets/cowsay/1.1.0/contents'])
  })

  test('an unknown facet surfaces the registry not-found', async () => {
    stubRegistry(() => json({ code: 'E_FACET_NOT_FOUND', error: 'not found', fix: 'search' }, 404))
    const result = await loadFacetView(projectRoot, 'cowsay')
    expect(result).toEqual({
      ok: false,
      failure: { code: 'registry', error: { code: 'NOT_FOUND', name: 'cowsay', spec: 'latest' } },
    })
  })

  test.each([
    'constructor',
    '__proto__',
    'toString',
  ])('a name inherited from Object.prototype (%s) is looked up in the registry, not read as installed', async (name) => {
    stubRegistry(() => json({ code: 'E_FACET_NOT_FOUND', error: 'not found', fix: 'search' }, 404))
    const notFound = {
      ok: false,
      failure: { code: 'registry', error: { code: 'NOT_FOUND', name, spec: 'latest' } },
    } as const
    expect(await loadFacetView(projectRoot, name)).toEqual(notFound)
    const { integrity, hashes } = seedSlot()
    writeProject(integrity, hashes)
    expect(await loadFacetView(projectRoot, name)).toEqual(notFound)
  })
})

function writeTree(root: string, files: Record<string, string | Uint8Array>): void {
  for (const [path, body] of Object.entries(files)) {
    const target = join(root, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, body)
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

function restore(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}
