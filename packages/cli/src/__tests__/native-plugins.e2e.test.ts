import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ADAPTER_API_VERSION } from '@agent-facets/adapter/api-version'
import { parseFacetArchive } from '@agent-facets/protocol'
import { spawnCli } from './helpers/cli-process.ts'

/**
 * Native plugin front doors through the compiled binary.
 *
 * R1 `add`, `install`, `update` and `remove` refuse a new activation without
 *    `--accept-native-plugins`, name the flag, and change nothing.
 * E1 a frozen install on a Codex-only clone configures the selected host,
 *    reports the sibling pending, and leaves the lock byte-identical.
 * E2 `update --json` moves between two releases served by a loopback registry
 *    and prints schema version 1 with an explicit `native` member.
 * E3 a removal with the registry unreachable retires only the removed
 *    facet's registrations and keeps the others.
 * I1 a refused run leaves lock, host configuration and ownership files as
 *    they were.
 */

const HOSTS = ['claude-code', 'codex'] as const
type Host = (typeof HOSTS)[number]

let root: string
let home: string
let project: string
const servers: Array<{ stop(force?: boolean): void }> = []

/** A host whose registration is one JSON list of plugin names beside the project. */
function installPluginHost(name: Host) {
  const dir = join(home, '.facet', 'adapters', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'adapter.js'),
    `
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const settings = (root) => join(root, '.${name}-plugins.json')

function stateOf(file) {
  if (!existsSync(file)) return { kind: 'absent' }
  const stats = statSync(file)
  if (!stats.isFile()) return null
  return { kind: 'regular-file', contents: new Uint8Array(readFileSync(file)), mode: stats.mode & 0o7777 }
}

// Loose assets are not under test, but the CLI refuses an adapter without the capability.
const loose = {
  async planInstall(req) {
    const file = join(req.projectRoot, '.${name}', req.assetType + 's', req.name + '.md')
    const expected = stateOf(file)
    if (expected === null) return { ok: false, failure: { code: 'unsupported-object', path: file, detail: 'not a plain file' } }
    return {
      ok: true,
      plan: {
        occupancy: expected.kind === 'absent' ? 'absent' : 'divergent',
        primaryPath: file,
        action: { kind: 'mutate', mutations: [{ kind: 'write', path: file, boundary: join(req.projectRoot, '.${name}'), expected, contents: new TextEncoder().encode(req.content) }] },
      },
    }
  },
  async planRemoval(req) {
    const file = join(req.projectRoot, '.${name}', req.assetType + 's', req.name + '.md')
    const expected = stateOf(file)
    if (expected === null || expected.kind === 'absent') return { ok: true, plan: { kind: 'absent', primaryPath: file } }
    return { ok: true, plan: { kind: 'remove', primaryPath: file, action: { kind: 'mutate', mutations: [{ kind: 'delete', path: file, boundary: join(req.projectRoot, '.${name}'), expected }] } } }
  },
}

export default {
  name: '${name}',
  apiVersion: '${ADAPTER_API_VERSION}',
  assets: loose,
  mcpServers: false,
  buildAssetMetadata(data) { return { ok: true, data: data || {} } },
  plugins: {
    readManifest(files) {
      const file = files.find((candidate) => candidate.path === 'plugin.json')
      if (!file) return { ok: false, errors: [{ path: 'plugin.json', message: 'missing', expected: 'present', actual: 'absent' }] }
      const parsed = JSON.parse(new TextDecoder().decode(file.contents))
      return { ok: true, data: { identity: parsed.name, version: parsed.version } }
    },
    async planRegistration(request) {
      const file = settings(request.projectRoot)
      const state = stateOf(file)
      if (state === null) return { ok: false, failure: { code: 'unsupported-object', path: file, detail: 'not a plain file' } }
      const current = state.kind === 'absent' ? [] : JSON.parse(new TextDecoder().decode(state.contents))
      const previous = request.previousPlugins.map((target) => target.name)
      const wanted = [...current.filter((entry) => !previous.includes(entry)), ...request.desiredPlugins.map((target) => target.name)]
      if (JSON.stringify(wanted) === JSON.stringify(current)) return { ok: true, action: { kind: 'unchanged' } }
      return {
        ok: true,
        action: {
          kind: 'mutate',
          mutations: [{
            kind: 'write',
            path: file,
            boundary: request.projectRoot,
            expected: state,
            contents: new TextEncoder().encode(JSON.stringify(wanted)),
          }],
        },
      }
    },
  },
}
`,
  )
}

/** Author a native facet in `dir` with one package per host named. */
function authorFacet(dir: string, name: string, version: string, hosts: readonly Host[]) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'facet.json'),
    JSON.stringify({
      name,
      version,
      plugins: Object.fromEntries(
        hosts.map((host) => [host, { files: ['plugin.json', 'bin/status'], executables: ['bin/status'] }]),
      ),
    }),
  )
  for (const host of hosts) {
    mkdirSync(join(dir, 'plugins', host, 'bin'), { recursive: true })
    writeFileSync(join(dir, 'plugins', host, 'plugin.json'), JSON.stringify({ name, version }))
    writeFileSync(join(dir, 'plugins', host, 'bin/status'), `#!/bin/sh\necho ${version}\n`)
  }
}

const run = (args: string[], env: Record<string, string> = {}, cwd = project) =>
  spawnCli(args, { cwd, env: { HOME: home, FACET_DIR: join(home, '.facet'), ...env } })

/** Every file by path, mode and bytes. */
function snapshot(dir: string): string {
  const out: string[] = []
  const visit = (current: string) => {
    if (!existsSync(current)) return
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) visit(path)
      else out.push(`${path}:${statSync(path).mode & 0o7777}:${readFileSync(path).toString('base64')}`)
    }
  }
  visit(dir)
  return out.join('\n')
}

/** Project, plus the ownership receipts; never the adapter bundles or download cache. */
const owned = (dir = project) => `${snapshot(dir)}\n--\n${snapshot(join(home, '.facet', 'receipts'))}`

const plugins = (host: Host, dir = project): string[] =>
  existsSync(join(dir, `.${host}-plugins.json`))
    ? JSON.parse(readFileSync(join(dir, `.${host}-plugins.json`), 'utf8'))
    : []

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'facet-native-e2e-')))
  home = join(root, 'home')
  project = join(root, 'project')
  mkdirSync(home, { recursive: true })
  mkdirSync(project)
})

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
  rmSync(root, { recursive: true, force: true })
})

describe('local native facets', () => {
  function authorProject() {
    authorFacet(join(project, 'vendor/brigade'), 'brigade', '1.0.0', ['claude-code', 'codex'])
    authorFacet(join(project, 'vendor/studio'), 'studio', '1.0.0', ['claude-code'])
    writeFileSync(
      join(project, 'facets.json'),
      JSON.stringify({ facets: { brigade: './vendor/brigade', studio: './vendor/studio' } }),
    )
  }

  test('R1/E1: install refuses without the flag; a Codex-only clone freeze-installs with the lock byte-identical', async () => {
    for (const host of HOSTS) installPluginHost(host)
    authorProject()

    const refused = await run(['install'])
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr).toContain('--accept-native-plugins')
    expect(existsSync(join(project, 'facets.lock'))).toBe(false)
    expect(existsSync(join(project, '.facets'))).toBe(false)

    const first = await run(['install', '--accept-native-plugins'])
    expect(first.exitCode).toBe(0)
    expect(plugins('claude-code')).toHaveLength(2)
    expect(plugins('codex')).toHaveLength(1)
    const lock = readFileSync(join(project, 'facets.lock'))

    // A clean Codex-only machine: its own home, only the Codex host.
    const clone = join(root, 'codex-only')
    const cloneHome = join(root, 'clone-home')
    mkdirSync(clone)
    cpSync(join(project, 'vendor'), join(clone, 'vendor'), { recursive: true })
    cpSync(join(project, 'facets.json'), join(clone, 'facets.json'))
    writeFileSync(join(clone, 'facets.lock'), lock)
    mkdirSync(join(cloneHome, '.facet', 'adapters'), { recursive: true })
    cpSync(join(home, '.facet', 'adapters', 'codex'), join(cloneHome, '.facet', 'adapters', 'codex'), {
      recursive: true,
    })
    const cloneEnv = { HOME: cloneHome, FACET_DIR: join(cloneHome, '.facet') }

    const noConsent = await spawnCli(['install', '--frozen-lockfile'], { cwd: clone, env: cloneEnv })
    expect(noConsent.exitCode).toBe(1)
    expect(noConsent.stderr).toContain('--accept-native-plugins')
    expect(existsSync(join(clone, '.facets'))).toBe(false)

    const frozen = await spawnCli(['install', '--frozen-lockfile', '--accept-native-plugins'], {
      cwd: clone,
      env: cloneEnv,
    })
    expect(frozen.exitCode).toBe(0)
    expect(frozen.stdout).toContain('brigade')
    expect(frozen.stdout).toContain('studio')
    expect(frozen.stdout).toContain('claude-code')
    expect(plugins('codex', clone)).toHaveLength(1)
    expect(existsSync(join(clone, '.claude-code-plugins.json'))).toBe(false)
    expect(existsSync(join(clone, '.facets/native-plugins/claude-code'))).toBe(false)
    expect(readFileSync(join(clone, 'facets.lock')).equals(lock)).toBe(true)
  }, 60_000)

  test('R1: add refuses without the flag, then registers with it; remove retires only what it owned', async () => {
    for (const host of HOSTS) installPluginHost(host)
    authorFacet(join(project, 'vendor/brigade'), 'brigade', '1.0.0', ['codex'])
    authorFacet(join(project, 'vendor/studio'), 'studio', '1.0.0', ['codex'])
    writeFileSync(join(project, 'facets.json'), JSON.stringify({ facets: { brigade: './vendor/brigade' } }))
    expect((await run(['install', '--accept-native-plugins'])).exitCode).toBe(0)
    writeFileSync(join(project, '.codex-plugins.json'), JSON.stringify([...plugins('codex'), 'operator-plugin']))
    const before = owned()

    const refused = await run(['add', './vendor/studio'])
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr).toContain('--accept-native-plugins')
    expect(owned()).toBe(before)

    const added = await run(['add', './vendor/studio', '--accept-native-plugins'])
    expect(added.exitCode).toBe(0)
    expect(plugins('codex')).toEqual(expect.arrayContaining(['operator-plugin', 'brigade', 'studio']))

    // Removal never grants activation and needs no flag; it retires only studio.
    const removed = await run(['remove', 'studio'])
    expect(removed.exitCode).toBe(0)
    expect(plugins('codex')).toEqual(['operator-plugin', 'brigade'])
    expect(existsSync(join(project, '.facets/native-plugins/codex/packages/studio'))).toBe(false)
    expect(existsSync(join(project, '.facets/native-plugins/codex/packages/brigade'))).toBe(true)
  }, 60_000)
})

describe('registry-backed native facet', () => {
  /** Build a release with the compiled binary and return its published facts. */
  async function release(version: string) {
    const source = join(root, `source-${version}`)
    authorFacet(source, 'native-demo', version, ['codex'])
    const built = await spawnCli(['build'], { cwd: source, env: { HOME: home, FACET_DIR: join(root, 'build-home') } })
    expect(built.exitCode).toBe(0)
    const bytes = new Uint8Array(readFileSync(join(source, 'dist', `native-demo-${version}.facet`)))
    const parsed = parseFacetArchive(bytes)
    if (!parsed.ok) throw new Error('built archive did not parse')
    const hasher = new Bun.CryptoHasher('sha256')
    hasher.update(bytes)
    return {
      version,
      bytes,
      hash: `sha256:${hasher.digest('hex')}`,
      integrity: parsed.data.manifest.manifest.integrity,
    }
  }

  function serve(published: Array<Awaited<ReturnType<typeof release>>>) {
    const requests: string[] = []
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        requests.push(url.pathname)
        const blob = url.pathname.match(/^\/blob\/(.+)$/)
        if (blob)
          return new Response(published.find((entry) => entry.version === blob[1])?.bytes ?? '', {
            status: blob ? 200 : 404,
          })
        const match = url.pathname.match(/^\/v0\/facets\/native-demo\/([^/]+?)(\/archive)?$/)
        if (!match) return new Response('{}', { status: 404 })
        const spec = decodeURIComponent(match[1] as string)
        const candidates = published.filter(
          (entry) =>
            spec === 'latest' ||
            spec === '*' ||
            spec === entry.version ||
            (spec.endsWith('.*') && entry.version.startsWith(spec.slice(0, -1))),
        )
        const entry = candidates.at(-1)
        if (!entry) return new Response('{}', { status: 404 })
        // The real registry redirects to a presigned object URL.
        if (match[2])
          return new Response(null, { status: 302, headers: { location: `${url.origin}/blob/${entry.version}` } })
        return Response.json({
          name: 'native-demo',
          version: entry.version,
          content_hash: entry.hash,
          content_integrity: entry.integrity,
          manifest_json: '{}',
          published_at: '2026-05-01T00:00:00Z',
          publisher: 'test-publisher',
          size_bytes: entry.bytes.length,
          asset_counts: { skills: 0, agents: 0, commands: 0, servers: 0 },
          owner: { kind: 'user', username: 'test-publisher' },
          visibility: 'public',
        })
      },
    })
    servers.push(server)
    return { url: `http://127.0.0.1:${server.port}`, requests, server }
  }

  test('R1/E2/E3: update --json moves 0.3.0 to 0.3.1 behind consent; removal works with the registry gone', async () => {
    installPluginHost('codex')
    const first = await release('0.3.0')
    const second = await release('0.3.1')
    const published = [first]
    const registry = serve(published)
    const env = { FACET_REGISTRY_URL: registry.url }
    authorFacet(join(project, 'vendor/local'), 'local', '1.0.0', ['codex'])
    writeFileSync(
      join(project, 'facets.json'),
      JSON.stringify({ facets: { 'native-demo': '0.3.*', local: './vendor/local' } }),
    )

    expect((await run(['install'], env)).exitCode).toBe(1)
    expect(existsSync(join(project, 'facets.lock'))).toBe(false)
    const installed = await run(['install', '--accept-native-plugins'], env)
    expect(installed.stderr).toBe('')
    expect(installed.exitCode).toBe(0)
    expect(readFileSync(join(project, 'facets.lock'), 'utf8')).toContain('"version": "0.3.0"')
    const claimedBefore = snapshot(join(project, '.facets/native-plugins/codex/packages/native-demo'))

    published.push(second)
    const before = owned()
    const refused = await run(['update', '--json'], env)
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr + refused.stdout).toContain('--accept-native-plugins')
    expect(owned()).toBe(before)

    const updated = await run(['update', '--json', '--accept-native-plugins'], env)
    expect(updated.stderr).toBe('')
    expect(updated.exitCode).toBe(0)
    const document = JSON.parse(updated.stdout) as {
      schemaVersion: string
      ok: boolean
      applied: boolean
      facets: Array<{ name: string; current: string | null; resolved: string | null; outcome: string }>
      counts: { updated: number; current: number; held: number; unsupported: number }
      native?: {
        registered: Array<{ facet: string; adapter: string; version: string; status: string }>
        retired: unknown[]
        pending: unknown[]
      }
    }
    expect(document.schemaVersion).toBe('1')
    expect(document.ok).toBe(true)
    expect(document.applied).toBe(true)
    expect(document.facets.find((facet) => facet.name === 'native-demo')).toMatchObject({
      current: '0.3.0',
      resolved: '0.3.1',
      outcome: 'updated',
    })
    expect(document.counts.updated).toBe(1)
    expect(document.native?.registered).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ facet: 'native-demo', adapter: 'codex', version: '0.3.1', status: 'updated' }),
      ]),
    )
    expect(readFileSync(join(project, 'facets.lock'), 'utf8')).toContain('"version": "0.3.1"')
    expect(snapshot(join(project, '.facets/native-plugins/codex/packages/native-demo'))).not.toBe(claimedBefore)
    expect(plugins('codex')).toEqual(expect.arrayContaining(['native-demo', 'local']))

    // The registry is gone: removal is answered from local, owned bytes.
    registry.server.stop(true)
    const removed = await run(['remove', 'local'], env)
    expect(removed.stderr).toBe('')
    expect(removed.exitCode).toBe(0)
    expect(plugins('codex')).toEqual(['native-demo'])
    expect(readFileSync(join(project, 'facets.lock'), 'utf8')).toContain('"version": "0.3.1"')
    expect(dirname(project)).toBe(root)
  }, 60_000)
})
