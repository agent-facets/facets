/**
 * Contract: native plugins through `runInstall` (install, frozen, removal).
 *
 * R1 an install that would activate a claim new to this machine fails with
 *    NATIVE_PLUGINS_REFUSED, without `nativeApproval.activation`, and writes
 *    nothing.
 * E1 a frozen install on a host subset registers only the selected host,
 *    reports the sibling as pending, and leaves the lock bytes untouched.
 * E2 refined removal (remaining sources unavailable) retires only the removed
 *    facet's receipt-owned claims and keeps every other registration.
 * E3 the fallback removal path (refinement not applicable) resolves from
 *    verified local sources with the network blocked, and preserves unrelated
 *    host configuration.
 * E4 a required source missing on the fallback path fails atomically.
 * E5 direct MCP configuration and native registration share one host document
 *    through install and update.
 * I1 a late native receipt failure reverts project bytes, modes, the lock and
 *    every receipt.
 * I2 a frozen install cannot report success after native ownership is lost.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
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
import claude from '../../../../adapters/claude-code/src/index.ts'
import codex from '../../../../adapters/codex/src/index.ts'
import { nativeReceiptPath } from '../native-plugin-receipt.ts'
import { canonicalProjectPath, receiptPath } from '../receipt.ts'
import { runInstall } from '../run-install.ts'
import type { InstallOperation, RunInstallOptions } from '../types.ts'

const previousFacetDir = process.env.FACET_DIR
const realFetch = globalThis.fetch
let fixture: string
let projectRoot: string
const both = [claude, codex]
const approve = { activation: true } as const

function write(path: string, contents: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

/** A facet shipping one package per host; `dir` is its source directory under vendor/. */
function nativeFacet(root: string, name: string, version: string, hosts: readonly ('claude-code' | 'codex')[]) {
  const manifests = { 'claude-code': '.claude-plugin/plugin.json', codex: 'plugin.json' } as const
  write(
    join(root, 'facet.json'),
    JSON.stringify({
      name,
      version,
      plugins: Object.fromEntries(
        hosts.map((host) => [host, { files: [manifests[host], 'bin/status'], executables: ['bin/status'] }]),
      ),
    }),
  )
  for (const host of hosts) {
    write(join(root, 'plugins', host, manifests[host]), JSON.stringify({ name, version }))
    write(join(root, 'plugins', host, 'bin/status'), `#!/bin/sh\nprintf "%s\\n" "${version}"\n`)
  }
}

function packageFacet(version: string, withMcp = false) {
  const root = join(projectRoot, 'vendor', 'example')
  nativeFacet(root, 'example', version, ['claude-code', 'codex'])
  if (withMcp) {
    const manifest = JSON.parse(readFileSync(join(root, 'facet.json'), 'utf8'))
    write(
      join(root, 'facet.json'),
      JSON.stringify({ ...manifest, servers: { integration: { type: 'stdio', command: 'node', args: ['s.js'] } } }),
    )
  }
}

function declare(...names: string[]) {
  write(
    join(projectRoot, 'facets.json'),
    JSON.stringify({ facets: Object.fromEntries(names.map((name) => [name, `./vendor/${name}`])) }),
  )
}

function install(
  operation: InstallOperation = { kind: 'reproduce', frozen: false },
  adapters: RunInstallOptions['adapters'] = both,
) {
  return runInstall({ projectRoot, adapters, operation })
}

const reproduce = (frozen = false): InstallOperation => ({ kind: 'reproduce', frozen, nativeApproval: approve })
const removeOp = (facetName: string): InstallOperation => ({ kind: 'remove', removals: [{ facetName }] })

/** Every file under `dir` by path, mode and bytes. */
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

const everything = () => `${snapshot(projectRoot)}\n--receipts--\n${snapshot(join(process.env.FACET_DIR as string))}`

const lockText = () => readFileSync(join(projectRoot, 'facets.lock'), 'utf8')
const codexConfig = () => readFileSync(join(projectRoot, '.codex/config.toml'), 'utf8')

beforeEach(() => {
  fixture = realpathSync(mkdtempSync(join(tmpdir(), 'facet-native-lifecycle-')))
  projectRoot = join(fixture, 'project with spaces')
  mkdirSync(projectRoot)
  process.env.FACET_DIR = join(fixture, 'facets-home')
  declare('example')
  write(join(projectRoot, '.codex/config.toml'), '# managed by the operator\nmodel = "operator-model"\n')
  packageFacet('1.0.0')
})

afterEach(() => {
  globalThis.fetch = realFetch
  if (previousFacetDir === undefined) delete process.env.FACET_DIR
  else process.env.FACET_DIR = previousFacetDir
  rmSync(fixture, { recursive: true, force: true })
})

describe('approval and frozen reproduction', () => {
  test('R1: activation without approval fails before any write', async () => {
    const before = everything()
    const refused = await install()
    expect(refused).toMatchObject({
      ok: false,
      failure: { code: 'NATIVE_PLUGINS_REFUSED', failure: { code: 'approval-required' } },
    })
    expect(everything()).toBe(before)
    expect(existsSync(join(projectRoot, 'facets.lock'))).toBe(false)
    expect(existsSync(join(projectRoot, '.facets'))).toBe(false)
  })

  test('E1: the same manifest and lock reproduce on a Codex-only clone with the sibling pending and lock bytes unchanged', async () => {
    nativeFacet(join(projectRoot, 'vendor', 'studio'), 'studio', '1.0.0', ['claude-code'])
    declare('example', 'studio')
    expect((await install(reproduce())).ok).toBe(true)
    const lock = readFileSync(join(projectRoot, 'facets.lock'))

    const clone = join(fixture, 'codex only')
    cpSync(join(projectRoot, 'vendor'), join(clone, 'vendor'), { recursive: true })
    cpSync(join(projectRoot, 'facets.json'), join(clone, 'facets.json'))
    writeFileSync(join(clone, 'facets.lock'), lock)
    projectRoot = clone

    const refused = await install({ kind: 'reproduce', frozen: true }, [codex])
    expect(refused).toMatchObject({ ok: false, failure: { code: 'NATIVE_PLUGINS_REFUSED' } })
    expect(existsSync(join(clone, '.facets'))).toBe(false)

    const result = await install(reproduce(true), [codex])
    expect(result).toMatchObject({
      ok: true,
      native: {
        registered: [{ facet: 'example', adapter: 'codex', version: '1.0.0', status: 'added' }],
        pending: [
          { facet: 'example', adapter: 'claude-code', reason: 'adapter-not-selected' },
          { facet: 'studio', adapter: 'claude-code', reason: 'adapter-not-selected' },
        ],
      },
    })
    expect(readFileSync(join(clone, 'facets.lock')).equals(lock)).toBe(true)
    expect(existsSync(join(clone, '.claude'))).toBe(false)
    expect(codexConfig()).toContain('example@')
  })

  test('I2: a frozen install cannot succeed after native ownership is lost', async () => {
    expect((await install(reproduce())).ok).toBe(true)
    const receipt = nativeReceiptPath(dirname(receiptPath(projectRoot)), canonicalProjectPath(projectRoot))
    expect(existsSync(receipt)).toBe(true)
    rmSync(receipt)
    const before = everything()
    const frozen = await install(reproduce(true), [codex])
    expect(frozen.ok).toBe(false)
    expect(frozen).toMatchObject({ failure: { code: 'NATIVE_PLUGINS_REFUSED' } })
    expect(everything()).toBe(before)
  })
})

describe('removal', () => {
  function twoFacets() {
    nativeFacet(join(projectRoot, 'vendor', 'other'), 'other', '2.0.0', ['claude-code', 'codex'])
    declare('example', 'other')
  }

  test('E2: refined removal with remaining sources gone retires only the removed facet', async () => {
    twoFacets()
    expect((await install(reproduce())).ok).toBe(true)
    write(join(projectRoot, '.codex/config.toml'), `${codexConfig()}\n# operator note\n`)
    rmSync(join(projectRoot, 'vendor', 'example'), { recursive: true })
    globalThis.fetch = (() => {
      throw new Error('network blocked')
    }) as unknown as typeof fetch

    const removed = await install(removeOp('other'))
    expect(removed).toMatchObject({
      ok: true,
      native: {
        retired: [
          { facet: 'other', adapter: 'claude-code' },
          { facet: 'other', adapter: 'codex' },
        ],
      },
    })
    const kept = removed.ok ? (removed.native?.registered ?? []) : []
    expect(kept.map((entry) => `${entry.facet}/${entry.adapter}/${entry.status}`)).toEqual([
      'example/claude-code/unchanged',
      'example/codex/unchanged',
    ])
    const config = codexConfig()
    expect(config).toContain('example@')
    expect(config).not.toContain('other@')
    expect(config).toContain('# operator note')
    expect(config).toContain('model = "operator-model"')
    expect(lockText()).not.toContain('"other"')
    expect(lockText()).toContain('"example"')
  })

  test('E6: retiring the last native facet leaves a valid empty receipt, so a later install with a sibling file succeeds', async () => {
    expect((await install(reproduce())).ok).toBe(true)
    const receipt = nativeReceiptPath(dirname(receiptPath(projectRoot)), canonicalProjectPath(projectRoot))
    const packages = join(projectRoot, '.facets/native-plugins/codex/packages')
    const stranger = join(packages, 'stranger.txt')
    write(stranger, 'mine')
    const removed = await install(removeOp('example'))
    expect(removed.ok).toBe(true)
    expect(existsSync(receipt)).toBe(true)
    expect(JSON.parse(readFileSync(receipt, 'utf8')).claims).toEqual([])
    const later = await install(reproduce())
    expect(later.ok).toBe(true)
    expect(readFileSync(stranger, 'utf8')).toBe('mine')
  })

  test('E3: the fallback path resolves verified local sources with the network blocked', async () => {
    twoFacets()
    expect((await install(reproduce())).ok).toBe(true)
    // Without a lock, refinement cannot prove the remaining set: resolve it.
    rmSync(join(projectRoot, 'facets.lock'))
    globalThis.fetch = (() => {
      throw new Error('network blocked')
    }) as unknown as typeof fetch
    const removed = await install(removeOp('other'))
    expect(removed).toMatchObject({ ok: true })
    const config = codexConfig()
    expect(config).toContain('example@')
    expect(config).not.toContain('other@')
    expect(config).toContain('model = "operator-model"')
    expect(existsSync(join(projectRoot, '.claude/settings.local.json'))).toBe(true)
  })

  test('E4: a required source missing on the fallback path fails atomically', async () => {
    twoFacets()
    expect((await install(reproduce())).ok).toBe(true)
    rmSync(join(projectRoot, 'facets.lock'))
    rmSync(join(projectRoot, 'vendor', 'example'), { recursive: true })
    const before = everything()
    const failed = await install(removeOp('other'))
    expect(failed.ok).toBe(false)
    expect(everything()).toBe(before)
  })
})

describe('transaction', () => {
  test('I1: a late native receipt failure reverts project and lock bytes, file modes and both receipts', async () => {
    expect((await install(reproduce())).ok).toBe(true)
    const receipt = nativeReceiptPath(dirname(receiptPath(projectRoot)), canonicalProjectPath(projectRoot))
    chmodSync(join(projectRoot, '.codex/config.toml'), 0o640)
    packageFacet('1.0.1')
    const before = everything()

    const capability = codex.plugins
    if (!capability) throw new Error('Codex fixture requires native plugin support')
    let planned = 0
    const sabotaged = {
      ...codex,
      plugins: {
        ...capability,
        async planRegistration(request: Parameters<typeof capability.planRegistration>[0]) {
          const result = await capability.planRegistration(request)
          // The first call is planning; the second is the apply-time re-plan,
          // after which the receipt write is the last mutation of the batch.
          if (++planned === 2) writeFileSync(receipt, '{"changed":"underneath"}')
          return result
        },
      },
    }
    const failed = await install(reproduce(), [claude, sabotaged])
    expect(planned).toBe(2)
    expect(failed.ok).toBe(false)
    expect(failed.ok === false && failed.failure.code).toBe('FILESYSTEM_TRANSACTION_FAILED')
    // Everything but the sabotage itself is as it was: re-arm the receipt and compare.
    const sabotagedBytes = readFileSync(receipt, 'utf8')
    expect(sabotagedBytes).toBe('{"changed":"underneath"}')
    const original = before.split('\n').find((line) => line.startsWith(`${receipt}:`))
    expect(original).toBeDefined()
    writeFileSync(receipt, Buffer.from((original as string).split(':').at(-1) as string, 'base64'))
    chmodSync(receipt, Number((original as string).split(':').at(-2)))
    expect(everything()).toBe(before)
    expect(statSync(join(projectRoot, '.codex/config.toml')).mode & 0o777).toBe(0o640)
  })
})

describe('shared host document', () => {
  test('E5: native registration and direct MCP reconciliation edit the same Codex TOML, install and update', async () => {
    packageFacet('1.0.0', true)
    const result = await install({ ...reproduce(), mcpConsent: { kind: 'preapproved' } })
    expect(result.ok).toBe(true)
    const config = codexConfig()
    expect(config).toContain('example@')
    expect(config).toContain('mcp_servers.integration')
    expect(config).toContain('model = "operator-model"')

    // A new release re-plans the registration over a document that also holds
    // the MCP server, and both survive with the operator's own settings.
    packageFacet('1.0.1', true)
    const updated = await install({ ...reproduce(), mcpConsent: { kind: 'preapproved' } })
    expect(updated.ok).toBe(true)
    const next = codexConfig()
    expect(next).toContain('example@')
    expect(next).toContain('mcp_servers.integration')
    expect(next).toContain('model = "operator-model"')
    expect(next.match(/\[plugins\./g)).toHaveLength(1)
  })
})

describe('ownership through apply', () => {
  const capability = codex.plugins as NonNullable<typeof codex.plugins>
  const receiptFile = () => nativeReceiptPath(dirname(receiptPath(projectRoot)), canonicalProjectPath(projectRoot))
  const plugin = (name: string) => {
    const root = join(projectRoot, 'vendor', name)
    write(
      join(root, 'facet.json'),
      JSON.stringify({
        name,
        version: '1.0.0',
        plugins: { codex: { files: ['plugin.json', 'skills/verified/SKILL.md'] } },
      }),
    )
    write(join(root, 'plugins/codex/plugin.json'), JSON.stringify({ name, version: '1.0.0' }))
    write(join(root, 'plugins/codex/skills/verified/SKILL.md'), '# Verified\n')
  }
  const codexOnly = (planRegistration: typeof capability.planRegistration) =>
    ({ ...codex, plugins: { ...capability, planRegistration } }) as typeof codex

  test('R4: a loose-only install leaves an old unusable receipt byte- and mode-exact', async () => {
    write(
      join(projectRoot, 'vendor/example/facet.json'),
      JSON.stringify({ name: 'example', version: '1.0.0', skills: { s: { description: 'd' } } }),
    )
    write(join(projectRoot, 'vendor/example/skills/s/SKILL.md'), '# s\n')
    for (const bytes of ['{broken', '{"version":2,"checkout":"x","claims":[]}']) {
      write(receiptFile(), bytes)
      chmodSync(receiptFile(), 0o640)
      const result = await install({ kind: 'reproduce', frozen: false }, [codex])
      expect(result.ok).toBe(true)
      expect(readFileSync(receiptFile(), 'utf8')).toBe(bytes)
      expect(statSync(receiptFile()).mode & 0o777).toBe(0o640)
    }
  })

  test('E5: recovery over an unusable receipt replaced after load never overwrites the fresh entry', async () => {
    expect((await install(reproduce(), [codex])).ok).toBe(true)
    const original = readFileSync(receiptFile(), 'utf8')
    write(receiptFile(), '{broken')
    const fresh = JSON.stringify({ ...JSON.parse(original), newerReceiptMarker: true })
    let swapped = false
    const adapter = {
      ...codex,
      plugins: {
        ...capability,
        readManifest(files: Parameters<typeof capability.readManifest>[0]) {
          if (!swapped) write(receiptFile(), fresh)
          swapped = true
          return capability.readManifest(files)
        },
      },
    } as typeof codex
    const result = await install(
      { kind: 'reproduce', frozen: false, nativeApproval: { recovery: { adapters: ['codex'], facets: ['example'] } } },
      [adapter],
    )
    expect(swapped).toBe(true)
    expect(result.ok).toBe(false)
    expect(readFileSync(receiptFile(), 'utf8')).toBe(fresh)
  })

  for (const timing of ['before planning', 'after the registration replan'] as const) {
    test(`R6: an undeclared nested file ${timing} is refused and preserved; the prior install is untouched`, async () => {
      expect((await install(reproduce(), [codex])).ok).toBe(true)
      plugin('newer')
      declare('example', 'newer')
      const config = codexConfig()
      const receiptBefore = readFileSync(receiptFile(), 'utf8')
      const lockBefore = lockText()
      let sibling = ''
      let calls = 0
      const adapter = codexOnly(async (request) => {
        const result = await capability.planRegistration(request)
        const target = request.desiredPlugins.find((candidate) => candidate.name === 'newer')
        if (target) {
          sibling = join(request.marketplaceRoot, target.path, 'skills/undeclared/SKILL.md')
          if (++calls === 2 && timing === 'after the registration replan') write(sibling, '# Undeclared\n')
        }
        return result
      })
      if (timing === 'before planning') {
        // Learn the content-addressed directory from a plan that registration refuses.
        const probe = codexOnly(async (request) => {
          await adapter.plugins?.planRegistration(request)
          return { ok: false, failure: { code: 'unsupported-object', path: request.marketplaceRoot, detail: 'probe' } }
        })
        await install(reproduce(), [probe])
        write(sibling, '# Undeclared\n')
      }
      const result = await install(reproduce(), [adapter])
      expect(result).toMatchObject({ ok: false, failure: { code: 'NATIVE_PLUGINS_REFUSED' } })
      expect(readFileSync(sibling, 'utf8')).toBe('# Undeclared\n')
      expect(existsSync(join(dirname(dirname(sibling)), 'plugin.json'))).toBe(false)
      expect(codexConfig()).toBe(config)
      expect(readFileSync(receiptFile(), 'utf8')).toBe(receiptBefore)
      expect(lockText()).toBe(lockBefore)
    })
  }

  test('R5: two individually valid facets with a cross-name collision refuse as NATIVE_PLUGINS_REFUSED and write nothing', async () => {
    rmSync(join(projectRoot, 'vendor/example'), { recursive: true })
    const named = (facetName: string, pkg: string) => {
      const root = join(projectRoot, 'vendor', facetName)
      write(
        join(root, 'facet.json'),
        JSON.stringify({ name: facetName, version: '1.0.0', plugins: { codex: { files: ['plugin.json'] } } }),
      )
      write(join(root, 'plugins/codex/plugin.json'), JSON.stringify({ name: pkg, version: '1.0.0' }))
    }
    named('alpha', 'beta')
    named('beta', 'gamma')
    declare('alpha', 'beta')
    const before = everything()
    const result = await install(reproduce(), [codex])
    expect(result).toMatchObject({
      ok: false,
      failure: { code: 'NATIVE_PLUGINS_REFUSED', failure: { code: 'conflict' } },
    })
    expect(everything()).toBe(before)
  })
})
