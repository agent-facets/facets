import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
 * I1  planning performs no I/O of its own: a real directory tree is byte-identical after planning.
 *     (The stub has no fs access; this guards the contract shape. The real adapter's tests must
 *     enforce actual project containment and foreign/unowned key protection.)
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
const file = (name: string) => `${root}/.host/${name}.json`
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
    const desired = new Map(request.desiredPlugins.map((p) => [p.name, p]))
    const previous = new Map(request.previousPlugins.map((p) => [p.name, p]))
    const mutations: FileMutation[] = []
    for (const [name, d] of desired) {
      const prev = previous.get(name)
      if (prev?.path === d.path) continue
      mutations.push({
        kind: 'write',
        path: file(name),
        boundary: root,
        expected: prev ? regularFile(enc(prev.path), 0o644) : { kind: 'absent' },
        contents: enc(d.path),
        mode: 0o644,
      })
    }
    // GUARD previous-only removal (owned keys only; foreign keys never appear)
    for (const [name, prev] of previous) {
      if (desired.has(name)) continue
      mutations.push({ kind: 'delete', path: file(name), boundary: root, expected: regularFile(enc(prev.path), 0o644) })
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
    expect(ms.map((m) => m.path)).toEqual([file('a'), file('b')])
    expect(ms.map((m) => m.kind === 'write' && new TextDecoder().decode(m.contents))).toEqual([A1.path, B1.path])
    for (const m of ms) expect(m.boundary).toBe(root)
    for (const m of ms) expect(m.path.startsWith(`${root}/`)).toBe(true)
  })

  test('E5: same name at a new path is one write replacement; identical state is unchanged', async () => {
    const ms = mutations(await plan({ desiredPlugins: [A2], previousPlugins: [A1] }))
    expect(ms).toHaveLength(1)
    const m = ms[0]
    if (m?.kind !== 'write') throw new Error('expected write')
    expect(m.expected).toEqual(regularFile(enc(A1.path), 0o644))
    expect(new TextDecoder().decode(m.contents)).toBe(A2.path)
    const same = await plan({ desiredPlugins: [A1], previousPlugins: [A1] })
    expect(same).toEqual({ ok: true, action: { kind: 'unchanged' } })
  })

  test('E6: previous-only target is removed, even with empty desired', async () => {
    const ms = mutations(await plan({ desiredPlugins: [], previousPlugins: [A1] }))
    expect(ms).toHaveLength(1)
    expect(ms[0]?.path).toBe(file('a'))
    expect(ms[0]?.kind).toBe('delete')
    expect(ms[0]?.expected).toEqual(regularFile(enc(A1.path), 0o644))
  })

  test('E7: foreign keys get no mutation; empty request is unchanged', async () => {
    const ms = mutations(await plan({ desiredPlugins: [B1], previousPlugins: [A1] }))
    expect(ms.map((m) => m.path).sort()).toEqual([file('a'), file('b')])
    expect(ms.map((m) => m.path)).not.toContain(file('foreign'))
    expect(await plan({})).toEqual({ ok: true, action: { kind: 'unchanged' } })
  })

  test('E8: previousMarketplaceRoot is never a mutation target', async () => {
    const prev = `${root}/.old-mkt`
    const ms = mutations(await plan({ desiredPlugins: [A1], previousMarketplaceRoot: prev }))
    for (const m of ms) expect(m.path.startsWith(prev)).toBe(false)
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

  test('I1: planning against a real directory leaves the tree untouched', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'native-plan-'))
    try {
      mkdirSync(join(dir, '.mkt'))
      writeFileSync(join(dir, '.mkt', 'keep.txt'), 'x')
      const snap = () => JSON.stringify(readdirSync(dir, { recursive: true }).sort())
      const before = snap()
      const adapter = defineAdapter({ ...loose(), plugins: stub })
      await adapter.plugins?.planRegistration({
        ...base,
        projectRoot: dir,
        marketplaceRoot: join(dir, '.mkt'),
        desiredPlugins: [A1],
        previousPlugins: [B1],
      })
      expect(snap()).toBe(before)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('R1: incomplete plugins is rejected, both sides of the boundary', () => {
    const bad = { ...loose(), plugins: { readManifest: stub.readManifest } } as unknown as AdapterDefinition
    expect(() => defineAdapter(bad)).toThrow(/plugins/)
    expect(() => defineAdapter({ ...loose(), plugins: 'x' } as unknown as AdapterDefinition)).toThrow(/plugins/)
    expect(() => defineAdapter({ ...loose(), plugins: stub })).not.toThrow()
  })
})
