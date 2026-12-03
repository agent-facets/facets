import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { NativePluginTarget, PlanNativeRegistrationRequest } from '@agent-facets/adapter'
import { parseJsoncDocument } from '@agent-facets/adapter-jsonc'
import { commitPlannedAction } from '@agent-facets/adapter-test-kit'
import adapter from '../index.ts'

/*
 * Contract (Claude Code native registration)
 * R1  readManifest requires .claude-plugin/plugin.json with a safe name and a non-empty version.
 * R2  planRegistration refuses non-project scope, a marketplace root outside the project, and plugin
 *     paths that are absolute or climb out, with no mutation returned.
 * R3  an existing marketplace or plugin key that does not match the previous evidence is foreign:
 *     the plan is refused and nothing is returned to write.
 * E1  readManifest returns { identity, version } from the manifest.
 * E2  a fresh plan writes the catalog and the settings, every path inside the project.
 * E3  the same plugin at a new content-addressed path rewrites only the catalog.
 * E4  empty desired removes exactly the previous entries and the catalog.
 * I1  planning never writes to disk.
 * I2  an owned disabled entry stays disabled through update and repair, and foreign siblings and
 *     comments survive every plan.
 * L1  applying a plan then re-planning with the result as previous evidence is `unchanged`.
 */

// biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary host documents
type Doc = Record<string, any>

const plugins = adapter.plugins
if (plugins === undefined) throw new Error('claude-code must expose native capability')

const MARKET = 'facets-0123456789abcdef0123'
const SETTINGS = '.claude/settings.local.json'
const CATALOG = '.claude-plugin/marketplace.json'
const enc = (text: string) => new TextEncoder().encode(text)
const target = (name: string, path: string): NativePluginTarget => ({ name, path })
const OLD = target('tool', 'packages/tool/aaaa')
const NEW = target('tool', 'packages/tool/bbbb')

let root = ''
let market = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cc-plugins-'))
  market = join(root, '.facets/native-plugins/claude-code')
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
const settings = () => {
  const parsed = parseJsoncDocument(readFileSync(join(root, SETTINGS), 'utf8'))
  if (!parsed.ok) throw new Error(parsed.message)
  return parsed.value as Doc
}
const catalog = () => JSON.parse(readFileSync(join(market, CATALOG), 'utf8'))

async function applied(req: PlanNativeRegistrationRequest) {
  const result = await plugins?.planRegistration(req)
  if (!result?.ok) throw new Error(`plan failed: ${JSON.stringify(result)}`)
  commitPlannedAction(result.action)
  return result.action
}

describe('readManifest', () => {
  const read = (body: unknown, path = '.claude-plugin/plugin.json') =>
    plugins?.readManifest([{ path, contents: enc(typeof body === 'string' ? body : JSON.stringify(body)) }])

  test('E1 returns validated identity and version', () => {
    expect(read({ name: 'tool', version: '1.2.3' })).toEqual({ ok: true, data: { identity: 'tool', version: '1.2.3' } })
  })
  test('R1 refuses invalid, unversioned, unsafe and absent manifests', () => {
    expect(read('{nope')?.ok).toBe(false)
    expect(read({ name: 'tool' })?.ok).toBe(false)
    expect(read({ name: 'tool', version: ' 1 ' })?.ok).toBe(false)
    expect(read({ name: 'Bad Name', version: '1' })?.ok).toBe(false)
    expect(read({ name: 'tool', version: '1' }, 'plugin.json')?.ok).toBe(false)
    expect(plugins?.readManifest([])?.ok).toBe(false)
  })
})

describe('refusals before mutation', () => {
  test('R2 unsupported scope, outside marketplace, escaping or absolute paths', async () => {
    put(SETTINGS, '{}\n')
    const before = snapshot()
    const user = await plugins?.planRegistration(request({ scope: 'user' }))
    expect(user).toEqual({ ok: false, failure: { code: 'unsupported-scope', scope: 'user' } })
    const outside = await plugins?.planRegistration(request({ marketplaceRoot: join(root, '..', 'elsewhere') }))
    expect(outside).toEqual({
      ok: false,
      failure: { code: 'outside-project', path: join(root, '..', 'elsewhere') },
    })
    const sibling = await plugins?.planRegistration(request({ marketplaceRoot: `${root}-sibling/m` }))
    expect(sibling?.ok).toBe(false)
    for (const path of ['../escape', '/abs/path', 'a//b', 'a/../../b']) {
      const result = await plugins?.planRegistration(request({ desiredPlugins: [target('tool', path)] }))
      expect(result).toEqual({ ok: false, failure: { code: 'invalid-plugin-path', name: 'tool', path } })
    }
    expect(snapshot()).toBe(before)
  })
})

describe('registration', () => {
  test('E2 a fresh plan writes catalog then settings, all inside the project', async () => {
    const result = await plugins?.planRegistration(request())
    if (!result?.ok || result.action.kind !== 'mutate') throw new Error('expected mutate')
    expect(result.action.mutations.map((m) => [m.kind, m.path, m.boundary])).toEqual([
      ['write', join(market, CATALOG), root],
      ['write', join(root, SETTINGS), root],
    ])
    expect(snapshot()).toBe('') // I1: planning wrote nothing
    await applied(request())
    expect(catalog()).toEqual({
      name: MARKET,
      owner: { name: 'Agent Facets' },
      plugins: [{ name: 'tool', source: './packages/tool/aaaa' }],
    })
    expect(settings()).toEqual({
      extraKnownMarketplaces: { [MARKET]: { source: { source: 'directory', path: market } } },
      enabledPlugins: { [`tool@${MARKET}`]: true },
    })
  })

  test('E3 same plugin at a new directory rewrites only the catalog', async () => {
    await applied(request())
    const settingsBefore = readFileSync(join(root, SETTINGS), 'utf8')
    const result = await plugins?.planRegistration(request({ desiredPlugins: [NEW], previousPlugins: [OLD] }))
    if (!result?.ok || result.action.kind !== 'mutate') throw new Error('expected mutate')
    expect(result.action.mutations.map((m) => m.path)).toEqual([join(market, CATALOG)])
    commitPlannedAction(result.action)
    expect(catalog().plugins).toEqual([{ name: 'tool', source: './packages/tool/bbbb' }])
    expect(readFileSync(join(root, SETTINGS), 'utf8')).toBe(settingsBefore)
  })

  test('I2 owned disabled entry stays disabled through update and repair; foreign siblings survive', async () => {
    put(SETTINGS, '{\n  // keep\n  "model": "x",\n  "enabledPlugins": { "other@elsewhere": true }\n}\n')
    await applied(request())
    const path = join(root, SETTINGS)
    writeFileSync(path, readFileSync(path, 'utf8').replace(`"tool@${MARKET}": true`, `"tool@${MARKET}": false`))
    const update = await plugins?.planRegistration(request({ desiredPlugins: [NEW], previousPlugins: [OLD] }))
    if (!update?.ok || update.action.kind !== 'mutate') throw new Error('expected mutate')
    expect(update.action.mutations.map((m) => m.path)).toEqual([join(market, CATALOG)])
    commitPlannedAction(update.action)
    const repair = await plugins?.planRegistration(request({ desiredPlugins: [NEW], previousPlugins: [NEW] }))
    expect(repair).toEqual({ ok: true, action: { kind: 'unchanged' } })
    expect(settings().enabledPlugins).toEqual({ 'other@elsewhere': true, [`tool@${MARKET}`]: false })
    expect(readFileSync(path, 'utf8')).toContain('// keep')
  })

  test('E4 empty desired removes exactly the previous entries, disabled included', async () => {
    put(SETTINGS, '{ "enabledPlugins": { "other@elsewhere": true } }\n')
    await applied(request({ desiredPlugins: [OLD, target('second', 'packages/second/cccc')] }))
    const path = join(root, SETTINGS)
    writeFileSync(path, readFileSync(path, 'utf8').replace(`"second@${MARKET}": true`, `"second@${MARKET}": false`))
    await applied(request({ desiredPlugins: [], previousPlugins: [OLD, target('second', 'packages/second/cccc')] }))
    expect(settings().enabledPlugins).toEqual({ 'other@elsewhere': true })
    expect(settings().extraKnownMarketplaces?.[MARKET]).toBeUndefined()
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
    expect(settings().extraKnownMarketplaces[MARKET].source.path).toBe(market)
  })
})

describe('foreign state', () => {
  test('R3 a modified plugin key refuses the plan untouched', async () => {
    await applied(request())
    const path = join(root, SETTINGS)
    writeFileSync(path, readFileSync(path, 'utf8').replace(`"tool@${MARKET}": true`, `"tool@${MARKET}": "mine"`))
    const before = snapshot()
    const result = await plugins?.planRegistration(request({ desiredPlugins: [NEW], previousPlugins: [OLD] }))
    expect(result?.ok).toBe(false)
    expect(snapshot()).toBe(before)
  })

  test('R3 a plugin key without ownership evidence is foreign even when desired', async () => {
    put(SETTINGS, `{ "enabledPlugins": { "tool@${MARKET}": "theirs" } }\n`)
    const before = snapshot()
    expect((await plugins?.planRegistration(request()))?.ok).toBe(false)
    expect(snapshot()).toBe(before)
  })

  test('R3 a modified marketplace key or catalog refuses; unlisted keys are never removed', async () => {
    await applied(request({ desiredPlugins: [OLD] }))
    const catalogPath = join(market, CATALOG)
    writeFileSync(catalogPath, `${JSON.stringify({ ...catalog(), owner: { name: 'someone' } })}\n`)
    const before = snapshot()
    expect((await plugins?.planRegistration(request({ desiredPlugins: [], previousPlugins: [OLD] })))?.ok).toBe(false)
    expect(snapshot()).toBe(before)

    writeFileSync(catalogPath, readFileSync(catalogPath, 'utf8').replace('someone', 'Agent Facets'))
    put(
      SETTINGS,
      JSON.stringify({
        extraKnownMarketplaces: { [MARKET]: { source: { source: 'directory', path: '/not/ours' } } },
        enabledPlugins: { [`ghost@${MARKET}`]: true, [`tool@${MARKET}`]: true },
      }),
    )
    const refused = await plugins?.planRegistration(request({ desiredPlugins: [], previousPlugins: [OLD] }))
    expect(refused?.ok).toBe(false)
  })

  test('R3 evidence with no matching entry removes nothing', async () => {
    put(SETTINGS, `{ "enabledPlugins": { "ghost@${MARKET}": true } }\n`)
    const result = await plugins?.planRegistration(request({ desiredPlugins: [], previousPlugins: [OLD] }))
    expect(result).toEqual({ ok: true, action: { kind: 'unchanged' } })
  })
})
