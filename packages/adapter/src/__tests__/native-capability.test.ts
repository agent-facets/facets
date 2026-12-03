import { describe, expect, test } from 'bun:test'
import { type FileMutation, type FileMutationAction, regularFile, type ValidationError } from '@agent-facets/common'
import { ADAPTER_API_VERSION } from '../api-version.ts'
import { defineAdapter } from '../define-adapter.ts'
import type {
  AdapterDefinition,
  NativeCapability,
  NativePluginTarget,
  PlanNativeRegistrationRequest,
} from '../types.ts'

/*
 * Contract
 * R1  plugins is optional; when present it must have readManifest and planRegistration functions.
 * E1  defineAdapter accepts loose-only definitions and returns an adapter with no plugins field.
 * E2  defineAdapter accepts native definitions, exposes plugins, and keeps token 0.3.
 * E3  planRegistration receives desired targets at two content-addressed paths and returns project-bounded mutations.
 * E5  a same-name target at a new path is one replacement transition (old bytes to new bytes).
 * E6  a previous-only target is removed, even with an empty desired list.
 * E7  a key in neither desired nor previous gets no mutation (foreign: no authority).
 * E8  previousMarketplaceRoot is a comparison value and is never a mutation target.
 * E9  a plugin path that is absolute or escapes the package root is a structured failure.
 * E10 a marketplaceRoot outside the project is a structured failure.
 * E4  planRegistration returns a structured failure rather than throwing.
 * E11 readManifest with no files returns a complete ValidationError (path, message, expected, actual).
 * E12 a mutate action is a nonempty tuple; zero mutations is { kind: 'unchanged' }.
 * E13 containment compares normalized path segments, so a textually prefixed sibling or a dot-dot escape is refused.
 * I1  planning does not mutate its request (deep-frozen input) and is deterministic across calls.
 *     The stub has no fs access, so no I/O claim is made here; the real adapter's tests must
 *     enforce actual project containment and foreign/unowned key protection.
 */

const root = '/proj'

function loose(): AdapterDefinition {
  return {
    name: 'loose',
    assets: false,
    mcpServers: false,
    buildAssetMetadata: (d) => ({ ok: true, data: (d ?? {}) as Record<string, unknown> }),
  }
}

const enc = (t: string) => new TextEncoder().encode(t)
const file = (projectRoot: string, name: string) => `${projectRoot}/.host/${name}.json`
const writeOf = (
  projectRoot: string,
  name: string,
  previous: NativePluginTarget | undefined,
  next: NativePluginTarget,
): FileMutation => ({
  kind: 'write',
  path: file(projectRoot, name),
  boundary: projectRoot,
  expected: previous ? regularFile(enc(previous.path), 0o644) : { kind: 'absent' },
  contents: enc(next.path),
  mode: 0o644,
})
const deleteOf = (projectRoot: string, name: string, previous: NativePluginTarget): FileMutation => ({
  kind: 'delete',
  path: file(projectRoot, name),
  boundary: projectRoot,
  expected: regularFile(enc(previous.path), 0o644),
})
const t = (name: string, path: string): NativePluginTarget => ({ name, path })

/** Collapse `.`/`..`/empty segments; null when the path is relative or climbs above its root. */
function segments(path: string): string[] | null {
  if (!path.startsWith('/')) return null
  const out: string[] = []
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (out.pop() === undefined) return null
      continue
    }
    out.push(seg)
  }
  return out
}

/** Canonical absolute form of a path, or null when it is relative or climbs above its root. */
function normalize(path: string): string | null {
  const segs = segments(path)
  return segs ? `/${segs.join('/')}` : null
}

/** True when `path` is strictly inside `rootPath`, compared by whole normalized segments. */
function contains(rootPath: string, path: string): boolean {
  const r = segments(rootPath)
  const p = segments(path)
  if (!r || !p || p.length <= r.length) return false
  return r.every((seg, i) => p[i] === seg)
}

const stub: NativeCapability = {
  readManifest(files) {
    const f = files[0]
    if (!f) {
      const error: ValidationError = {
        path: 'files',
        message: 'no manifest',
        expected: 'at least one manifest file',
        actual: 'none',
      }
      return { ok: false, errors: [error] }
    }
    const parsed = JSON.parse(new TextDecoder().decode(f.contents)) as { name: string; version: string }
    return { ok: true, data: { identity: parsed.name, version: parsed.version } }
  },
  async planRegistration(request: PlanNativeRegistrationRequest) {
    // GUARD outside-project
    if (!contains(request.projectRoot, request.marketplaceRoot))
      return { ok: false, failure: { code: 'outside-project', path: request.marketplaceRoot } }
    // GUARD invalid-path
    for (const p of [...request.desiredPlugins, ...request.previousPlugins]) {
      if (p.path.startsWith('/') || p.path.split('/').includes('..'))
        return { ok: false, failure: { code: 'invalid-plugin-path', name: p.name, path: p.path } }
    }
    // The normalized project root is the single source of every mutation path and boundary.
    const projectRoot = normalize(request.projectRoot)
    if (projectRoot === null) return { ok: false, failure: { code: 'outside-project', path: request.projectRoot } }
    const desired = new Map(request.desiredPlugins.map((p) => [p.name, p]))
    const previous = new Map(request.previousPlugins.map((p) => [p.name, p]))
    const mutations: FileMutation[] = []
    for (const [name, d] of desired) {
      const prev = previous.get(name)
      if (prev?.path === d.path) continue
      mutations.push({
        kind: 'write',
        path: file(projectRoot, name),
        boundary: projectRoot,
        expected: prev ? regularFile(enc(prev.path), 0o644) : { kind: 'absent' },
        contents: enc(d.path),
        mode: 0o644,
      })
    }
    // GUARD previous-only removal (owned keys only; foreign keys never appear)
    for (const [name, prev] of previous) {
      if (desired.has(name)) continue
      mutations.push({
        kind: 'delete',
        path: file(projectRoot, name),
        boundary: projectRoot,
        expected: regularFile(enc(prev.path), 0o644),
      })
    }
    const [first, ...rest] = mutations
    if (!first) return { ok: true, action: { kind: 'unchanged' } }
    const action: FileMutationAction = { kind: 'mutate', mutations: [first, ...rest] }
    return { ok: true, action }
  },
}

const base = {
  projectRoot: root,
  scope: 'project' as const,
  marketplaceName: 'proj-mkt',
  marketplaceRoot: `${root}/.mkt`,
}
const A1 = t('a', 'plugins/a-1111')
const A2 = t('a', 'plugins/a-2222')
const B1 = t('b', 'plugins/b-3333')

async function plan(over: Partial<PlanNativeRegistrationRequest>) {
  const adapter = defineAdapter({ ...loose(), plugins: stub })
  const r = await adapter.plugins?.planRegistration({ ...base, desiredPlugins: [], previousPlugins: [], ...over })
  if (!r) throw new Error('no plugins')
  return r
}

function mutations(r: Awaited<ReturnType<typeof plan>>) {
  if (!r.ok || r.action.kind !== 'mutate') throw new Error('expected mutate')
  return r.action.mutations
}

describe('native capability', () => {
  test('E1: loose-only adapter is accepted without plugins', () => {
    const adapter = defineAdapter(loose())
    expect(adapter.plugins).toBeUndefined()
    expect('plugins' in adapter).toBe(false)
  })

  test('E2: native adapter is accepted and keeps token 0.3', () => {
    const adapter = defineAdapter({ ...loose(), plugins: stub })
    expect(adapter.apiVersion).toBe(ADAPTER_API_VERSION)
    expect(adapter.apiVersion).toBe('0.3')
    expect(adapter.plugins).toBe(stub)
    const out = adapter.plugins?.readManifest([
      { path: 'package.json', contents: new TextEncoder().encode('{"name":"a","version":"1.0.0"}') },
    ])
    expect(out).toEqual({ ok: true, data: { identity: 'a', version: '1.0.0' } })
  })

  test('E3: two content-addressed desired paths yield project-bounded transitions', async () => {
    const ms = mutations(await plan({ desiredPlugins: [A1, B1] }))
    expect(ms).toEqual([writeOf(root, 'a', undefined, A1), writeOf(root, 'b', undefined, B1)])
    for (const m of ms) expect(contains(m.boundary, m.path)).toBe(true)
  })

  test('E5: same name at a new path is one write replacement; identical state is unchanged', async () => {
    const ms = mutations(await plan({ desiredPlugins: [A2], previousPlugins: [A1] }))
    expect(ms).toHaveLength(1)
    const m = ms[0]
    expect(m).toEqual(writeOf(root, 'a', A1, A2))
    const same = await plan({ desiredPlugins: [A1], previousPlugins: [A1] })
    expect(same).toEqual({ ok: true, action: { kind: 'unchanged' } })
  })

  test('E6: previous-only target is removed, even with empty desired', async () => {
    const ms = mutations(await plan({ desiredPlugins: [], previousPlugins: [A1] }))
    expect(ms).toHaveLength(1)
    expect(ms).toEqual([deleteOf(root, 'a', A1)])
  })

  test('E7: foreign keys get no mutation; empty request is unchanged', async () => {
    const ms = mutations(await plan({ desiredPlugins: [B1], previousPlugins: [A1] }))
    expect(ms).toEqual([writeOf(root, 'b', undefined, B1), deleteOf(root, 'a', A1)])
    expect(ms.map((m) => m.path)).not.toContain(file(root, 'foreign'))
    expect(await plan({})).toEqual({ ok: true, action: { kind: 'unchanged' } })
  })

  test('E8: previousMarketplaceRoot is never a mutation target', async () => {
    const prev = `${root}/.old-mkt`
    const ms = mutations(await plan({ desiredPlugins: [A1], previousMarketplaceRoot: prev }))
    expect(ms).toEqual([writeOf(root, 'a', undefined, A1)])
    for (const m of ms) {
      expect(m.path).not.toBe(prev)
      expect(contains(prev, m.path)).toBe(false)
    }
  })

  test('E9/E4: unsafe plugin paths are structured failures, not thrown', async () => {
    expect(await plan({ desiredPlugins: [t('x', '../x')] })).toEqual({
      ok: false,
      failure: { code: 'invalid-plugin-path', name: 'x', path: '../x' },
    })
    expect((await plan({ previousPlugins: [t('x', '/abs')] })).ok).toBe(false)
    expect((await plan({ desiredPlugins: [t('x', 'plugins/x')] })).ok).toBe(true)
  })

  test('E10: marketplaceRoot outside the project is rejected', async () => {
    expect(await plan({ marketplaceRoot: '/elsewhere/mkt' })).toEqual({
      ok: false,
      failure: { code: 'outside-project', path: '/elsewhere/mkt' },
    })
  })

  test('E13: prefix-shaped and dot-dot escapes are refused; real children are accepted', async () => {
    for (const bad of ['/proj-evil/mkt', '/proj/../proj-evil/mkt', '/proj', '/proj/../etc']) {
      expect(await plan({ marketplaceRoot: bad })).toEqual({
        ok: false,
        failure: { code: 'outside-project', path: bad },
      })
    }
    expect((await plan({ marketplaceRoot: '/proj/./a/../.mkt' })).ok).toBe(true)
    expect(contains('/proj', '/proj-evil/x')).toBe(false)
    expect(contains('/proj', '/proj/x')).toBe(true)
  })

  test('E14: a second request root yields only normalized, contained mutations with its exact boundary', async () => {
    const second = '/work/second'
    const roots = ['/work/second', '/work/./other/../second/', '//work//second']
    for (const projectRoot of roots) {
      const ms = mutations(
        await plan({
          projectRoot,
          marketplaceRoot: `${second}/.mkt`,
          desiredPlugins: [A2, B1],
          previousPlugins: [A1, t('c', 'plugins/c-4444')],
        }),
      )
      expect(ms).toEqual([
        writeOf(second, 'a', A1, A2),
        writeOf(second, 'b', undefined, B1),
        deleteOf(second, 'c', t('c', 'plugins/c-4444')),
      ])
      for (const m of ms) {
        expect(m.boundary).toBe(second)
        expect(normalize(m.path)).toBe(m.path)
        expect(contains(m.boundary, m.path)).toBe(true)
        expect(contains(root, m.path)).toBe(false)
      }
    }
    // A sibling that only shares a textual prefix with the second root is not contained.
    expect(contains(second, '/work/second-evil/.host/a.json')).toBe(false)
    expect(contains(second, `${root}/.host/a.json`)).toBe(false)
  })

  test('E11: readManifest without files returns a complete ValidationError', () => {
    const r = stub.readManifest([])
    expect(r).toEqual({
      ok: false,
      errors: [{ path: 'files', message: 'no manifest', expected: 'at least one manifest file', actual: 'none' }],
    })
  })

  test('E12: mutate is a nonempty tuple and zero mutations is unchanged', async () => {
    const r = await plan({ desiredPlugins: [A1, B1] })
    if (!r.ok || r.action.kind !== 'mutate') throw new Error('expected mutate')
    const [first, ...rest] = r.action.mutations
    expect(first.kind).toBe('write')
    expect(rest).toHaveLength(1)
    for (const m of r.action.mutations) expect(Object.keys(m).sort()).toContain('boundary')
    expect(await plan({ desiredPlugins: [A1], previousPlugins: [A1] })).toEqual({
      ok: true,
      action: { kind: 'unchanged' },
    })
  })

  test('I1: planning does not mutate a deep-frozen request and is deterministic', async () => {
    const req = {
      ...base,
      desiredPlugins: Object.freeze([Object.freeze({ ...A2 })]),
      previousPlugins: Object.freeze([Object.freeze({ ...A1 }), Object.freeze({ ...B1 })]),
    }
    Object.freeze(req)
    const before = JSON.stringify(req)
    const first = await stub.planRegistration(req)
    const second = await stub.planRegistration(req)
    expect(first.ok && first.action.kind).toBe('mutate')
    expect(second).toEqual(first)
    expect(JSON.stringify(req)).toBe(before)
  })

  test('R1: incomplete plugins is rejected, both sides of the boundary', () => {
    const bad = { ...loose(), plugins: { readManifest: stub.readManifest } } as unknown as AdapterDefinition
    expect(() => defineAdapter(bad)).toThrow(/plugins/)
    expect(() => defineAdapter({ ...loose(), plugins: 'x' } as unknown as AdapterDefinition)).toThrow(/plugins/)
    expect(() => defineAdapter({ ...loose(), plugins: stub })).not.toThrow()
  })
})
