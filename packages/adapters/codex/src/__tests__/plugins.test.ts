import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { NativePluginTarget, PlanNativeRegistrationRequest } from '@agent-facets/adapter'
import { commitPlannedAction } from '@agent-facets/adapter-test-kit'
import * as tomlPatch from '@decimalturn/toml-patch'
import { parse as parseToml } from 'smol-toml'
import adapter from '../index.ts'

// Pass-through unless a test sets `inertPatch`: then the patcher ignores edits, so the
// rendered text cannot match the intended document and the semantic guard must refuse.
let inertPatch = false
const realParseDocument = tomlPatch.parseDocument
mock.module('@decimalturn/toml-patch', () => ({
  ...tomlPatch,
  parseDocument: (text: string) => {
    const document = realParseDocument(text)
    if (!inertPatch) return document
    return new Proxy(document, {
      get: (target, key) => (key === 'patch' ? () => undefined : Reflect.get(target, key, target)),
    })
  },
}))

/*
 * Contract (Codex native registration)
 * R1  readManifest accepts plugin.json or .codex-plugin/plugin.json with a safe name and a non-empty
 *     version; when both exist they must agree on name and version.
 * R2  planRegistration refuses non-project scope, a marketplace root outside the project, and plugin
 *     paths that are absolute or climb out, with no mutation returned.
 * R3  an existing marketplace or plugin key that does not match the previous evidence is foreign:
 *     the plan is refused and nothing is returned to write.
 * E1  readManifest returns { identity, version } from the manifest.
 * E2  a fresh plan writes the catalog and .codex/config.toml, every path inside the project.
 * E3  the same plugin at a new content-addressed path rewrites only the catalog.
 * E4  empty desired removes exactly the previous entries and the catalog.
 * I1  planning never writes to disk.
 * I2  an owned disabled entry stays disabled through update and repair, and foreign siblings and
 *     comments survive every plan.
 * L1  re-planning with the applied result as previous evidence is `unchanged`.
 */

// biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary host documents
type Doc = Record<string, any>

const plugins = adapter.plugins
if (plugins === undefined) throw new Error('codex must expose native capability')

const MARKET = 'facets-0123456789abcdef0123'
const CONFIG = '.codex/config.toml'
const CATALOG = '.agents/plugins/marketplace.json'
const enc = (text: string) => new TextEncoder().encode(text)
const target = (name: string, path: string): NativePluginTarget => ({ name, path })
const OLD = target('tool', 'packages/tool/aaaa')
const NEW = target('tool', 'packages/tool/bbbb')

let root = ''
let market = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'codex-plugins-'))
  market = join(root, '.facets/native-plugins/codex')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function request(over: Partial<PlanNativeRegistrationRequest> = {}): PlanNativeRegistrationRequest {
  return {
    projectRoot: root,
    scope: 'project',
    desiredPlugins: [OLD],
    previousPlugins: [],
    marketplaceName: MARKET,
    marketplaceRoot: market,
    ...over,
  }
}
function put(rel: string, text: string): void {
  const path = join(root, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}
function snapshot(): string {
  const out: string[] = []
  for (const file of new Bun.Glob('**/*').scanSync({ cwd: root, dot: true, onlyFiles: true })) {
    out.push(`${file}\n${readFileSync(join(root, file), 'utf8')}`)
  }
  return out.sort().join('\n--\n')
}
const configText = () => readFileSync(join(root, CONFIG), 'utf8')
const config = () => parseToml(configText()) as Doc
const catalog = () => JSON.parse(readFileSync(join(market, CATALOG), 'utf8'))
const key = (name: string) => `${name}@${MARKET}`

async function applied(req: PlanNativeRegistrationRequest) {
  const result = await plugins?.planRegistration(req)
  if (!result?.ok) throw new Error(`plan failed: ${JSON.stringify(result)}`)
  commitPlannedAction(result.action)
  return result.action
}

describe('readManifest', () => {
  const file = (path: string, body: unknown) => ({ path, contents: enc(JSON.stringify(body)) })

  test('E1 accepts either manifest location and returns identity and version', () => {
    const body = { name: 'tool', version: '1.2.3' }
    const expected = { ok: true as const, data: { identity: 'tool', version: '1.2.3' } }
    expect(plugins?.readManifest([file('plugin.json', body)])).toEqual(expected)
    expect(plugins?.readManifest([file('.codex-plugin/plugin.json', body)])).toEqual(expected)
    expect(plugins?.readManifest([file('plugin.json', body), file('.codex-plugin/plugin.json', body)])).toEqual(
      expected,
    )
  })

  test('R1 disagreeing, invalid, unversioned and absent manifests are refused', () => {
    const portable = file('plugin.json', { name: 'tool', version: '1.0.0' })
    expect(
      plugins?.readManifest([portable, file('.codex-plugin/plugin.json', { name: 'tool', version: '2' })])?.ok,
    ).toBe(false)
    expect(
      plugins?.readManifest([portable, file('.codex-plugin/plugin.json', { name: 'other', version: '1.0.0' })])?.ok,
    ).toBe(false)
    expect(plugins?.readManifest([file('plugin.json', { name: 'tool' })])?.ok).toBe(false)
    expect(plugins?.readManifest([{ path: 'plugin.json', contents: enc('{nope') }])?.ok).toBe(false)
    expect(plugins?.readManifest([file('plugin.json', { name: 'Bad Name', version: '1' })])?.ok).toBe(false)
    expect(plugins?.readManifest([])?.ok).toBe(false)
  })
})

describe('refusals before mutation', () => {
  test('R2 unsupported scope, outside marketplace, escaping or absolute paths', async () => {
    put(CONFIG, 'model = "x"\n')
    const before = snapshot()
    expect(await plugins?.planRegistration(request({ scope: 'system' }))).toEqual({
      ok: false,
      failure: { code: 'unsupported-scope', scope: 'system' },
    })
    const elsewhere = join(root, '..', 'elsewhere')
    expect(await plugins?.planRegistration(request({ marketplaceRoot: elsewhere }))).toEqual({
      ok: false,
      failure: { code: 'outside-project', path: elsewhere },
    })
    expect((await plugins?.planRegistration(request({ marketplaceRoot: `${root}-sibling/m` })))?.ok).toBe(false)
    for (const path of ['../escape', '/abs/path', 'a//b', 'a/../../b']) {
      expect(await plugins?.planRegistration(request({ desiredPlugins: [target('tool', path)] }))).toEqual({
        ok: false,
        failure: { code: 'invalid-plugin-path', name: 'tool', path },
      })
    }
    expect(snapshot()).toBe(before)
  })
})

describe('registration', () => {
  test('E2 a fresh plan writes catalog then config, all inside the project', async () => {
    const result = await plugins?.planRegistration(request())
    if (!result?.ok || result.action.kind !== 'mutate') throw new Error('expected mutate')
    expect(result.action.mutations.map((m) => [m.kind, m.path, m.boundary])).toEqual([
      ['write', join(market, CATALOG), root],
      ['write', join(root, CONFIG), root],
    ])
    expect(snapshot()).toBe('') // I1
    await applied(request())
    expect(catalog()).toEqual({
      name: MARKET,
      plugins: [
        {
          name: 'tool',
          source: { source: 'local', path: './packages/tool/aaaa' },
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
          category: 'Developer Tools',
        },
      ],
    })
    expect(config()).toEqual({
      marketplaces: { [MARKET]: { source_type: 'local', source: market } },
      plugins: { [key('tool')]: { enabled: true } },
    })
  })

  test('E3 same plugin at a new directory rewrites only the catalog', async () => {
    await applied(request())
    const before = configText()
    const result = await plugins?.planRegistration(request({ desiredPlugins: [NEW], previousPlugins: [OLD] }))
    if (!result?.ok || result.action.kind !== 'mutate') throw new Error('expected mutate')
    expect(result.action.mutations.map((m) => m.path)).toEqual([join(market, CATALOG)])
    commitPlannedAction(result.action)
    expect(catalog().plugins[0].source.path).toBe('./packages/tool/bbbb')
    expect(configText()).toBe(before)
  })

  test('I2 owned disabled entry stays disabled through update and repair; foreign siblings survive', async () => {
    put(CONFIG, '# keep me\nmodel = "x"\n\n[plugins."other@elsewhere"]\nenabled = true\n')
    await applied(request())
    writeFileSync(
      join(root, CONFIG),
      configText().replace(/(\[plugins\."tool@[^\n]*\n)enabled = true/, '$1enabled = false'),
    )
    expect(config().plugins[key('tool')]).toEqual({ enabled: false })
    const update = await plugins?.planRegistration(request({ desiredPlugins: [NEW], previousPlugins: [OLD] }))
    if (!update?.ok || update.action.kind !== 'mutate') throw new Error('expected mutate')
    expect(update.action.mutations.map((m) => m.path)).toEqual([join(market, CATALOG)])
    commitPlannedAction(update.action)
    expect(await plugins?.planRegistration(request({ desiredPlugins: [NEW], previousPlugins: [NEW] }))).toEqual({
      ok: true,
      action: { kind: 'unchanged' },
    })
    expect(config().plugins).toEqual({ 'other@elsewhere': { enabled: true }, [key('tool')]: { enabled: false } })
    expect(configText()).toContain('# keep me')
  })

  test('E4 empty desired removes exactly the previous entries, disabled included', async () => {
    const second = target('second', 'packages/second/cccc')
    put(CONFIG, '# keep me\n[plugins."other@elsewhere"]\nenabled = true\n')
    await applied(request({ desiredPlugins: [OLD, second] }))
    writeFileSync(
      join(root, CONFIG),
      configText().replace(/(\[plugins\."second@[^\n]*\n)enabled = true/, '$1enabled = false'),
    )
    await applied(request({ desiredPlugins: [], previousPlugins: [OLD, second] }))
    expect(config().plugins).toEqual({ 'other@elsewhere': { enabled: true } })
    expect(config().marketplaces?.[MARKET]).toBeUndefined()
    expect(configText()).toContain('# keep me')
    expect(() => readFileSync(join(market, CATALOG))).toThrow()
  })

  test('L1 a repeated plan with its own result as evidence is unchanged', async () => {
    await applied(request())
    expect(await plugins?.planRegistration(request({ previousPlugins: [OLD] }))).toEqual({
      ok: true,
      action: { kind: 'unchanged' },
    })
  })

  test('relocation evidence matches the old marketplace root and is never written', async () => {
    const oldRoot = join(root, 'old-checkout/market')
    await applied(request({ marketplaceRoot: oldRoot }))
    const result = await plugins?.planRegistration(
      request({ previousPlugins: [OLD], previousMarketplaceRoot: oldRoot }),
    )
    if (!result?.ok || result.action.kind !== 'mutate') throw new Error('expected mutate')
    expect(result.action.mutations.map((m) => m.path)).not.toContain(join(oldRoot, CATALOG))
    commitPlannedAction(result.action)
    expect(config().marketplaces[MARKET].source).toBe(market)
  })
})

describe('last-client retirement', () => {
  // Packet clauses (retirement): E1 the last owned plugin and its store are retired from a first-install
  // document with explicit root parents; R1 unrelated TOML data survives and the semantic guard still
  // rejects an invalid patch.
  test('E1 retiring the last owned plugin from a first install keeps the empty parent tables', async () => {
    await applied(request())
    expect(configText()).toContain('[marketplaces]')
    expect(configText()).toContain('[plugins]')
    const retire = await plugins?.planRegistration(request({ desiredPlugins: [], previousPlugins: [OLD] }))
    if (!retire?.ok || retire.action.kind !== 'mutate') throw new Error(`expected mutate: ${JSON.stringify(retire)}`)
    commitPlannedAction(retire.action)
    expect(config()).toEqual({ marketplaces: {}, plugins: {} })
    expect(configText()).not.toContain(MARKET)
    expect(() => readFileSync(join(market, CATALOG))).toThrow()
  })

  test('R1 unrelated TOML data survives retirement; a foreign plugin keeps its parent table', async () => {
    put(CONFIG, '# keep me\nmodel = "x"\n\n[marketplaces]\n\n[plugins]\n[plugins."other@elsewhere"]\nenabled = true\n')
    await applied(request())
    const retire = await plugins?.planRegistration(request({ desiredPlugins: [], previousPlugins: [OLD] }))
    if (!retire?.ok || retire.action.kind !== 'mutate') throw new Error(`expected mutate: ${JSON.stringify(retire)}`)
    commitPlannedAction(retire.action)
    expect(configText()).toContain('# keep me')
    expect(config()).toEqual({ model: 'x', marketplaces: {}, plugins: { 'other@elsewhere': { enabled: true } } })
  })

  test('E1 retiring from implicit parent tables leaves both tables present and empty', async () => {
    put(
      CONFIG,
      `[marketplaces."${MARKET}"]\nsource_type = "local"\nsource = "${market}"\n\n[plugins."${key('tool')}"]\nenabled = true\n`,
    )
    const retire = await plugins?.planRegistration(request({ desiredPlugins: [], previousPlugins: [OLD] }))
    if (!retire?.ok || retire.action.kind !== 'mutate') throw new Error(`expected mutate: ${JSON.stringify(retire)}`)
    commitPlannedAction(retire.action)
    expect(config()).toEqual({ marketplaces: {}, plugins: {} })
  })

  test('R1 the semantic guard refuses a patch whose render is not the intended document', async () => {
    put(CONFIG, '# keep me\nmodel = "x"\n\n[marketplaces]\n\n[plugins]\n[plugins."other@elsewhere"]\nenabled = true\n')
    await applied(request())
    const before = snapshot()
    inertPatch = true
    try {
      const retire = await plugins?.planRegistration(request({ desiredPlugins: [], previousPlugins: [OLD] }))
      expect(retire).toEqual({
        ok: false,
        failure: {
          code: 'unsupported-object',
          path: join(root, CONFIG),
          detail: 'configuration edit did not produce the intended plugin entries',
        },
      })
    } finally {
      inertPatch = false
    }
    expect(snapshot()).toBe(before)
  })
})

describe('foreign state', () => {
  test('R3 a modified plugin key refuses the plan untouched', async () => {
    await applied(request())
    writeFileSync(join(root, CONFIG), configText().replace('enabled = true', 'enabled = true\nmine = 1'))
    const before = snapshot()
    expect((await plugins?.planRegistration(request({ desiredPlugins: [NEW], previousPlugins: [OLD] })))?.ok).toBe(
      false,
    )
    expect(snapshot()).toBe(before)
  })

  test('R3 a plugin key without ownership evidence is foreign even when desired', async () => {
    put(CONFIG, `[plugins."${key('tool')}"]\nenabled = true\ntheirs = true\n`)
    const before = snapshot()
    expect((await plugins?.planRegistration(request()))?.ok).toBe(false)
    expect(snapshot()).toBe(before)
  })

  test('R3 a modified catalog or marketplace key refuses', async () => {
    await applied(request())
    const catalogPath = join(market, CATALOG)
    writeFileSync(catalogPath, `${JSON.stringify({ ...catalog(), name: 'renamed' })}\n`)
    const before = snapshot()
    expect((await plugins?.planRegistration(request({ desiredPlugins: [], previousPlugins: [OLD] })))?.ok).toBe(false)
    expect(snapshot()).toBe(before)

    writeFileSync(catalogPath, readFileSync(catalogPath, 'utf8').replace('renamed', MARKET))
    writeFileSync(join(root, CONFIG), configText().replace(market, '/not/ours'))
    expect((await plugins?.planRegistration(request({ desiredPlugins: [], previousPlugins: [OLD] })))?.ok).toBe(false)
  })

  test('R3 evidence with no matching entry removes nothing', async () => {
    put(CONFIG, `[plugins."ghost@${MARKET}"]\nenabled = true\n`)
    expect(await plugins?.planRegistration(request({ desiredPlugins: [], previousPlugins: [OLD] }))).toEqual({
      ok: true,
      action: { kind: 'unchanged' },
    })
  })
})
