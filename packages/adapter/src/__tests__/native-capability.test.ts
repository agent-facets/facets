import { describe, expect, test } from 'bun:test'
import { regularFile } from '@agent-facets/common'
import { ADAPTER_API_VERSION } from '../api-version.ts'
import { defineAdapter } from '../define-adapter.ts'
import type { AdapterDefinition, NativeCapability, PlanNativeRegistrationRequest } from '../types.ts'

/*
 * Contract
 * R1  plugins is optional; when present it must have readManifest and planRegistration functions.
 * E1  defineAdapter accepts loose-only definitions and returns an adapter with no plugins field.
 * E2  defineAdapter accepts native definitions, exposes plugins, and keeps token 0.3.
 * E3  planRegistration receives planned package names and returns a project-bounded mutate action.
 * E4  planRegistration returns a structured failure rather than throwing.
 * I1  planning does not write: the stub is pure and the returned action is data only.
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

const stub: NativeCapability = {
  readManifest(files) {
    const f = files[0]
    if (!f) return { ok: false, errors: [{ path: 'files', message: 'no manifest' }] as never }
    const parsed = JSON.parse(new TextDecoder().decode(f.contents)) as { name: string; version: string }
    return { ok: true, data: { identity: parsed.name, version: parsed.version } }
  },
  async planRegistration(request: PlanNativeRegistrationRequest) {
    const unknown = request.packageNames.find((n) => n.includes('/') || n === '')
    if (unknown !== undefined) return { ok: false, failure: { code: 'unknown-package', name: unknown } }
    const [first, ...rest] = request.packageNames.map((n) => ({
      path: `${request.projectRoot}/.host/${n}.json`,
      before: { kind: 'absent' as const },
      after: regularFile(new TextEncoder().encode(n), 0o644),
    }))
    if (!first) return { ok: true, action: { kind: 'unchanged' } }
    return { ok: true, action: { kind: 'mutate', mutations: [first, ...rest] } as never }
  },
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

  test('E3: planRegistration gets package names and returns a project-bounded transition', async () => {
    const adapter = defineAdapter({ ...loose(), plugins: stub })
    const result = await adapter.plugins?.planRegistration({
      projectRoot: root,
      scope: 'project',
      packageNames: ['a', 'b'],
    })
    expect(result?.ok).toBe(true)
    if (!result?.ok || result.action.kind !== 'mutate') throw new Error('expected mutate')
    expect(result.action.mutations.map((m) => m.path)).toEqual([`${root}/.host/a.json`, `${root}/.host/b.json`])
    for (const m of result.action.mutations) expect(m.path.startsWith(`${root}/`)).toBe(true)
  })

  test('E4: failure is structured, not thrown', async () => {
    const adapter = defineAdapter({ ...loose(), plugins: stub })
    const result = await adapter.plugins?.planRegistration({
      projectRoot: root,
      scope: 'project',
      packageNames: ['../x'],
    })
    expect(result).toEqual({ ok: false, failure: { code: 'unknown-package', name: '../x' } })
  })

  test('R1: incomplete plugins is rejected, both sides of the boundary', () => {
    const bad = { ...loose(), plugins: { readManifest: stub.readManifest } } as unknown as AdapterDefinition
    expect(() => defineAdapter(bad)).toThrow(/plugins/)
    expect(() => defineAdapter({ ...loose(), plugins: 'x' } as unknown as AdapterDefinition)).toThrow(/plugins/)
    expect(() => defineAdapter({ ...loose(), plugins: stub })).not.toThrow()
  })
})
