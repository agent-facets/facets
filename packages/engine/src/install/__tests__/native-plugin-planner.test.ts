/**
 * Contract: native plugin planner (see native-plugins.ts).
 *
 * E1 a variant for an unavailable host is pending, never claimed, never written.
 * E2 an unavailable host's unchanged claim is retained byte-for-byte; a changed
 *    release or a retirement blocks the whole plan.
 * E3 deletion is limited to receipt-owned bytes and modes.
 * E4 recovery needs explicit scope and exact bytes, modes and registration.
 * R1 declined activation approval returns before any action.
 * R2 a missing receipt with an active namespace refuses cleanup and recovery.
 * R3 recovery approval is not activation approval.
 * I1 planning leaves the disk unchanged.
 * L1 replanning re-reads documents changed since the first plan.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ADAPTER_API_VERSION, type Adapter, type NativeManifestFile } from '@agent-facets/adapter'
import { type FileMutation, type FileMutationAction, inspectFileState } from '@agent-facets/common'
import { makeTempRoot, removeTempRoot } from '../../fs/__tests__/helpers.ts'
import { nodeFsSyscalls } from '../../fs/syscalls.ts'
import { FileTransaction } from '../../fs/transaction.ts'
import {
  encodeNativeReceipt,
  loadNativeReceipt,
  type NativeReceiptLoad,
  nativeReceiptPath,
} from '../native-plugin-receipt.ts'
import type { NativeVariant } from '../native-plugin-source.ts'
import {
  checkNativePackageInventory,
  type NativeFacetInput,
  type NativePluginPlan,
  type PlanNativePluginsOptions,
  planNativePlugins,
  replanNativeRegistrations,
} from '../native-plugins.ts'

let root: string
let checkout: string
let receipts: string
beforeEach(() => {
  root = makeTempRoot('facet-native-planner-')
  checkout = join(root, 'proj')
  receipts = join(root, 'receipts')
  mkdirSync(checkout)
  mkdirSync(receipts)
})
afterEach(() => removeTempRoot(root))

const enc = (text: string) => new TextEncoder().encode(text)

function variant(adapter: string, name: string, version: string, script = 'exit 0'): NativeVariant {
  return {
    adapter,
    files: [
      { path: 'bin/run.sh', bytes: enc(`#!/bin/sh\n${script}\n`), mode: 0o755, hash: 'sha256:x' },
      { path: 'plugin.json', bytes: enc(JSON.stringify({ name, version })), mode: 0o644, hash: 'sha256:y' },
    ],
  }
}

function facet(name: string, version: string, variants: Record<string, string>, script?: string): NativeFacetInput {
  return {
    facet: name,
    version,
    variants: new Map(
      Object.entries(variants).map(([adapter, pkg]) => [adapter, variant(adapter, pkg, version, script)]),
    ),
  }
}

/** A host whose "settings" is one JSON list of enabled plugin names beside the project. */
function host(name: string, hooks: { onPlan?: () => void } = {}): Adapter {
  const settings = () => join(checkout, `.${name}-settings.json`)
  return {
    apiVersion: ADAPTER_API_VERSION,
    name,
    assets: false,
    mcpServers: false,
    buildAssetMetadata: () => ({ ok: true, data: {} }),
    plugins: {
      readManifest(files: readonly NativeManifestFile[]) {
        const file = files.find((candidate) => candidate.path === 'plugin.json')
        const parsed = JSON.parse(new TextDecoder().decode(file?.contents)) as { name: string; version: string }
        return { ok: true, data: { identity: parsed.name, version: parsed.version } }
      },
      async planRegistration(request) {
        hooks.onPlan?.()
        const state = inspectFileState(settings())
        if (!state.ok) throw new Error('unreadable')
        const current: string[] =
          state.state.kind === 'regular-file' ? JSON.parse(new TextDecoder().decode(state.state.contents)) : []
        const previous = request.previousPlugins.map((target) => target.name).sort()
        const wanted = request.desiredPlugins.map((target) => target.name).sort()
        if (current.length > 0 && JSON.stringify([...current].sort()) !== JSON.stringify(previous)) {
          return { ok: false, failure: { code: 'unsupported-object', path: settings(), detail: 'foreign entries' } }
        }
        if (JSON.stringify(current) === JSON.stringify(wanted)) return { ok: true, action: { kind: 'unchanged' } }
        const mutation: FileMutation = {
          kind: 'write',
          path: settings(),
          boundary: checkout,
          expected: state.state,
          contents: enc(JSON.stringify(wanted)),
        }
        return { ok: true, action: { kind: 'mutate', mutations: [mutation] } }
      },
    },
  }
}

function options(over: Partial<PlanNativePluginsOptions> & Pick<PlanNativePluginsOptions, 'adapters' | 'desired'>) {
  return {
    checkout,
    receiptsDir: receipts,
    load: loadNativeReceipt(nativeReceiptPath(receipts, checkout), checkout) as NativeReceiptLoad,
    approval: { activation: true },
    newMarker: () => 'marker-1',
    ...over,
  } satisfies PlanNativePluginsOptions
}

function run(action: FileMutationAction): void {
  if (action.kind === 'unchanged') return
  for (const mutation of action.mutations) {
    if (mutation.kind === 'delete') {
      rmSync(mutation.path)
      continue
    }
    mkdirSync(dirname(mutation.path), { recursive: true })
    writeFileSync(mutation.path, mutation.contents)
    if (mutation.mode !== undefined) chmodSync(mutation.path, mutation.mode)
  }
}

async function plan(over: Parameters<typeof options>[0]): Promise<NativePluginPlan> {
  const result = await planNativePlugins(options(over))
  if (!result.ok) throw new Error(`plan failed: ${JSON.stringify(result.failure)}`)
  return result.plan
}

function snapshot(dir: string): string {
  const out: string[] = []
  const visit = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) {
      const p = join(d, entry.name)
      if (entry.isDirectory()) visit(p)
      else out.push(`${p}:${statSync(p).mode}:${readFileSync(p, 'utf8')}`)
    }
  }
  visit(dir)
  return out.join('\n')
}

const claude = () => host('claude-code')
const codex = () => host('codex')

describe('install and selection', () => {
  test('E1: Codex selected with a Claude-only dependency is pending, claims nothing for Claude, writes nothing for it', async () => {
    const before = snapshot(root)
    const result = await plan({
      adapters: [codex()],
      desired: [facet('dep', '1.0.0', { 'claude-code': 'dep-native' })],
    })
    expect(result.pending).toEqual([
      { facet: 'dep', adapter: 'claude-code', version: '1.0.0', reason: 'adapter-not-selected', retained: false },
    ])
    expect(result.claims).toEqual([])
    expect(result.action).toEqual({ kind: 'unchanged' })
    expect(snapshot(root)).toBe(before)
  })

  test('E1: selected host variant plans packages, registration and receipt; sibling variant is pending', async () => {
    const result = await plan({
      adapters: [codex()],
      desired: [facet('dep', '1.0.0', { codex: 'dep-codex', 'claude-code': 'dep-claude' })],
    })
    expect(result.claims.map((c) => c.adapter)).toEqual(['codex'])
    expect(result.pending.map((p) => p.adapter)).toEqual(['claude-code'])
    if (result.action.kind !== 'mutate') throw new Error('expected mutations')
    const paths = result.action.mutations.map((m) => m.path)
    expect(paths.some((p) => p.includes('claude'))).toBe(false)
    expect(paths.some((p) => p.endsWith('bin/run.sh'))).toBe(true)
    expect(paths.at(-1)).toBe(nativeReceiptPath(receipts, checkout))
    const bin = result.action.mutations.find((m) => m.path.endsWith('bin/run.sh'))
    expect(bin?.kind === 'write' && bin.mode).toBe(0o755)
    // Registration lands after the package files and before the receipt.
    expect(paths.indexOf(join(checkout, '.codex-settings.json'))).toBeGreaterThan(
      paths.findIndex((p) => p.endsWith('bin/run.sh')),
    )
  })

  test('R1: declined activation approval returns before any action', async () => {
    const result = await planNativePlugins(
      options({
        adapters: [codex()],
        desired: [facet('dep', '1.0.0', { codex: 'dep-codex' })],
        approval: { activation: false },
      }),
    )
    if (result.ok) throw new Error('expected refusal')
    expect(result.failure.code).toBe('approval-required')
  })

  test('conflict: an unowned file in the package path refuses the plan', async () => {
    const base = facet('dep', '1.0.0', { codex: 'dep-codex' })
    const first = await plan({ adapters: [codex()], desired: [base] })
    run(first.action)
    const added = facet('more', '1.0.0', { codex: 'more-codex' })
    const probe = await plan({ adapters: [codex()], desired: [base, added] })
    const target =
      probe.action.kind === 'mutate' ? probe.action.mutations.find((m) => m.path.includes('more-codex')) : null
    if (!target) throw new Error('missing mutation')
    mkdirSync(dirname(target.path), { recursive: true })
    writeFileSync(target.path, 'stranger')
    const result = await planNativePlugins(options({ adapters: [codex()], desired: [base, added] }))
    if (result.ok) throw new Error('expected refusal')
    expect(result.failure.code).toBe('conflict')
  })

  test('conflict: changed bytes under an unchanged version are refused', async () => {
    const first = await plan({ adapters: [codex()], desired: [facet('dep', '1.0.0', { codex: 'p' })] })
    run(first.action)
    const result = await planNativePlugins(
      options({ adapters: [codex()], desired: [facet('dep', '1.0.0', { codex: 'p' }, 'exit 1')] }),
    )
    if (result.ok) throw new Error('expected refusal')
    expect(result.failure.code).toBe('conflict')
  })

  test('I1: a second plan after applying is unchanged', async () => {
    const desired = [facet('dep', '1.0.0', { codex: 'dep-codex' })]
    const first = await plan({ adapters: [codex()], desired })
    run(first.action)
    const again = await plan({ adapters: [codex()], desired })
    expect(again.action).toEqual({ kind: 'unchanged' })
    expect(again.claims).toEqual(first.claims)
  })
})

describe('unavailable hosts', () => {
  async function installedBoth() {
    const desired = [facet('dep', '1.0.0', { codex: 'dep-codex', 'claude-code': 'dep-claude' })]
    const first = await plan({ adapters: [codex(), claude()], desired })
    run(first.action)
    return { desired, first }
  }

  test('R1: an unavailable host keeps its claim byte-for-byte and reports retained', async () => {
    const { desired, first } = await installedBoth()
    const receiptBefore = readFileSync(nativeReceiptPath(receipts, checkout), 'utf8')
    const again = await plan({ adapters: [codex()], desired })
    expect(again.pending).toEqual([
      { facet: 'dep', adapter: 'claude-code', version: '1.0.0', reason: 'adapter-not-selected', retained: true },
    ])
    expect(again.claims).toEqual(first.claims)
    expect(encodeNativeReceipt({ version: 1, checkout, claims: again.claims })).toBe(receiptBefore)
    expect(again.action).toEqual({ kind: 'unchanged' })
  })

  test('R1: a changed release for an unavailable host blocks the whole operation', async () => {
    const { first } = await installedBoth()
    const result = await planNativePlugins(
      options({
        adapters: [codex()],
        desired: [facet('dep', '1.1.0', { codex: 'dep-codex', 'claude-code': 'dep-claude' })],
      }),
    )
    if (result.ok) throw new Error('expected refusal')
    expect(result.failure).toEqual({
      code: 'blocked-by-unavailable-adapter',
      retirements: [],
      updates: [{ adapter: 'claude-code', facet: 'dep' }],
    })
    expect(first.claims).toHaveLength(2)
  })

  test('R1: retiring a facet that holds a claim on an unavailable host blocks everything', async () => {
    await installedBoth()
    const result = await planNativePlugins(options({ adapters: [codex()], desired: [] }))
    if (result.ok) throw new Error('expected refusal')
    if (result.failure.code !== 'blocked-by-unavailable-adapter') throw new Error('wrong failure')
    expect(result.failure.retirements).toEqual([{ adapter: 'claude-code', facet: 'dep' }])
  })

  test('E2: a host without plugin support is pending with its own reason', async () => {
    const plain = { ...claude(), plugins: undefined } as Adapter
    const result = await plan({ adapters: [plain], desired: [facet('dep', '1.0.0', { 'claude-code': 'p' })] })
    expect(result.pending[0]?.reason).toBe('adapter-missing-plugin-support')
    expect(result.claims).toEqual([])
  })
})

describe('removal', () => {
  test('E3: removal deletes exactly the receipt-owned files, unregisters first, receipt last (an empty receipt remains)', async () => {
    const desired = [facet('dep', '1.0.0', { codex: 'dep-codex' })]
    const first = await plan({ adapters: [codex()], desired })
    run(first.action)
    const removal = await plan({ adapters: [codex()], desired: [] })
    if (removal.action.kind !== 'mutate') throw new Error('expected mutations')
    const kinds = removal.action.mutations.map((m) => `${m.kind}:${m.path.replace(checkout, '')}`)
    expect(kinds[0]).toBe('write:/.codex-settings.json')
    expect(kinds.filter((k) => k.startsWith('delete:/.facets')).length).toBe(2)
    expect(kinds.at(-1)).toContain('write:')
    expect(kinds.at(-1)).toContain('/receipts/')
    expect(removal.claims).toEqual([])
  })

  test('E3: an owned file with a changed mode or bytes blocks removal', async () => {
    const first = await plan({ adapters: [codex()], desired: [facet('dep', '1.0.0', { codex: 'p' })] })
    run(first.action)
    const script = first.action.kind === 'mutate' ? first.action.mutations.find((m) => m.path.endsWith('run.sh')) : null
    if (!script) throw new Error('no script')
    chmodSync(script.path, 0o644)
    const mode = await planNativePlugins(options({ adapters: [codex()], desired: [] }))
    if (mode.ok) throw new Error('expected refusal')
    expect(mode.failure.code).toBe('conflict')
    chmodSync(script.path, 0o755)
    writeFileSync(script.path, 'edited')
    chmodSync(script.path, 0o755)
    const bytes = await planNativePlugins(options({ adapters: [codex()], desired: [] }))
    if (bytes.ok) throw new Error('expected refusal')
    expect(bytes.failure.code).toBe('conflict')
  })

  test('E3: an update keeps unowned neighbours and retires only the old release files', async () => {
    const first = await plan({ adapters: [codex()], desired: [facet('dep', '1.0.0', { codex: 'p' })] })
    run(first.action)
    writeFileSync(join(checkout, '.facets/native-plugins/codex/packages/p/stranger.txt'), 'mine')
    const update = await plan({ adapters: [codex()], desired: [facet('dep', '1.1.0', { codex: 'p' })] })
    if (update.action.kind !== 'mutate') throw new Error('expected mutations')
    const deletes = update.action.mutations.filter((m) => m.kind === 'delete').map((m) => m.path)
    expect(deletes.every((p) => !p.endsWith('stranger.txt'))).toBe(true)
    expect(deletes.length).toBe(2)
  })
})

describe('recovery', () => {
  async function lostReceipt() {
    const desired = [facet('dep', '1.0.0', { codex: 'dep-codex' })]
    const first = await plan({ adapters: [codex()], desired })
    run(first.action)
    rmSync(nativeReceiptPath(receipts, checkout))
    return desired
  }
  const scope = { adapters: ['codex'], facets: ['dep'] }

  test('R2: a missing receipt with an active namespace refuses install and cleanup without recovery scope', async () => {
    const desired = await lostReceipt()
    const before = snapshot(root)
    for (const want of [desired, []]) {
      const result = await planNativePlugins(options({ adapters: [codex()], desired: want }))
      if (result.ok) throw new Error('expected refusal')
      expect(result.failure.code).toBe('recovery-required')
    }
    expect(snapshot(root)).toBe(before)
  })

  test('R2: an unusable receipt is treated the same as a missing one', async () => {
    const desired = await lostReceipt()
    writeFileSync(nativeReceiptPath(receipts, checkout), '{broken')
    const result = await planNativePlugins(options({ adapters: [codex()], desired }))
    if (result.ok) throw new Error('expected refusal')
    expect(result.failure.code).toBe('recovery-required')
  })

  test('E4: explicit scope with exact files and registration rebuilds the receipt only', async () => {
    const desired = await lostReceipt()
    const result = await plan({ adapters: [codex()], desired, approval: { activation: false, recovery: scope } })
    if (result.action.kind !== 'mutate') throw new Error('expected the receipt write')
    expect(result.action.mutations.map((m) => m.path)).toEqual([nativeReceiptPath(receipts, checkout)])
    expect(result.claims).toHaveLength(1)
  })

  test('E4: recovery adopts an unusable receipt against its exact bytes', async () => {
    const desired = await lostReceipt()
    writeFileSync(nativeReceiptPath(receipts, checkout), '{broken')
    const result = await plan({ adapters: [codex()], desired, approval: { activation: false, recovery: scope } })
    const mutation = result.action.kind === 'mutate' ? result.action.mutations[0] : null
    expect(mutation?.kind === 'write' && mutation.expected.kind).toBe('regular-file')
  })

  test('E4: wrong mode, wrong path, missing file, wrong scope and unavailable adapter all fail', async () => {
    const desired = await lostReceipt()
    const base = options({ adapters: [codex()], desired, approval: { activation: false, recovery: scope } })
    const refused = async (over: Partial<PlanNativePluginsOptions>) => {
      const result = await planNativePlugins({ ...base, ...over })
      if (result.ok) throw new Error('expected refusal')
      return result.failure.code
    }
    expect(await refused({ adapters: [] })).toBe('recovery-refused')
    expect(await refused({ approval: { activation: false, recovery: { adapters: [], facets: ['dep'] } } })).toBe(
      'recovery-refused',
    )
    expect(await refused({ approval: { activation: false, recovery: { adapters: ['codex'], facets: [] } } })).toBe(
      'recovery-refused',
    )
    const dir = join(checkout, '.facets/native-plugins/codex/packages/dep-codex')
    const [address] = readdirSync(dir)
    const script = join(dir, address as string, 'bin/run.sh')
    chmodSync(script, 0o644)
    expect(await refused({})).toBe('recovery-refused')
    chmodSync(script, 0o755)
    writeFileSync(join(dir, address as string, 'extra.txt'), 'unproven')
    expect(await refused({})).toBe('recovery-refused')
    rmSync(join(dir, address as string, 'extra.txt'))
    expect((await planNativePlugins(base)).ok).toBe(true)
    rmSync(script)
    expect(await refused({})).toBe('recovery-refused')
  })

  test('E4: registration evidence that differs refuses recovery before any action', async () => {
    const desired = await lostReceipt()
    rmSync(join(checkout, '.codex-settings.json'))
    const result = await planNativePlugins(
      options({ adapters: [codex()], desired, approval: { activation: false, recovery: scope } }),
    )
    if (result.ok) throw new Error('expected refusal')
    expect(result.failure.code).toBe('recovery-refused')
  })

  test('R3: recovery approval does not activate a claim it did not recover', async () => {
    const desired = await lostReceipt()
    const both = [facet('dep', '1.0.0', { codex: 'dep-codex' }), facet('other', '1.0.0', { 'claude-code': 'o' })]
    const result = await planNativePlugins(
      options({
        adapters: [codex(), claude()],
        desired: both,
        approval: { activation: false, recovery: scope },
      }),
    )
    if (result.ok) throw new Error('expected refusal')
    if (result.failure.code !== 'approval-required') throw new Error(result.failure.code)
    expect(result.failure.candidates.map((c) => c.facet)).toEqual(['other'])
    expect(desired).toHaveLength(1)
  })
})

describe('replan at apply', () => {
  test('L1: a document changed after planning is planned against its new state', async () => {
    const desired = [facet('dep', '1.0.0', { codex: 'dep-codex' })]
    const adapter = codex()
    const first = await plan({ adapters: [adapter], desired })
    const stale =
      first.action.kind === 'mutate'
        ? first.action.mutations.find((m) => m.path.endsWith('.codex-settings.json'))
        : null
    expect(stale?.kind === 'write' && stale.expected.kind).toBe('absent')
    // Another planner (MCP) wrote the same document first.
    writeFileSync(join(checkout, '.codex-settings.json'), '[]')
    const replanned = await replanNativeRegistrations(first, [adapter])
    if (!replanned.ok) throw new Error(JSON.stringify(replanned.failure))
    const fresh =
      replanned.plan.action.kind === 'mutate'
        ? replanned.plan.action.mutations.find((m) => m.path.endsWith('.codex-settings.json'))
        : null
    expect(fresh?.kind === 'write' && fresh.expected.kind).toBe('regular-file')
    // Packages and receipt are unchanged from the first plan.
    expect(replanned.plan.parts.packages).toBe(first.parts.packages)
    expect(replanned.plan.parts.receipt).toBe(first.parts.receipt)
  })

  test('L1: replan refuses when the adapter has gone', async () => {
    const first = await plan({ adapters: [codex()], desired: [facet('dep', '1.0.0', { codex: 'p' })] })
    const replanned = await replanNativeRegistrations(first, [])
    expect(replanned.ok).toBe(false)
  })
})

describe('receipt precondition', () => {
  const receiptFile = () => nativeReceiptPath(receipts, checkout)
  const scope = { adapters: ['codex'], facets: ['dep'] }
  async function lost(bytes = '{broken') {
    const desired = [facet('dep', '1.0.0', { codex: 'dep-codex' })]
    run((await plan({ adapters: [codex()], desired })).action)
    writeFileSync(receiptFile(), bytes)
    chmodSync(receiptFile(), 0o640)
    return desired
  }

  test('R4: a loose-only plan leaves a malformed or future-version receipt untouched', async () => {
    for (const bytes of ['{broken', JSON.stringify({ version: 2, checkout, claims: [] })]) {
      rmSync(receiptFile(), { force: true })
      rmSync(join(checkout, '.facets'), { recursive: true, force: true })
      writeFileSync(receiptFile(), bytes)
      chmodSync(receiptFile(), 0o640)
      const result = await plan({ adapters: [codex()], desired: [] })
      expect(result.action).toEqual({ kind: 'unchanged' })
      expect(readFileSync(receiptFile(), 'utf8')).toBe(bytes)
      expect(statSync(receiptFile()).mode & 0o777).toBe(0o640)
    }
  })

  test('R4: new activation over an unusable receipt is refused without explicit recovery', async () => {
    writeFileSync(receiptFile(), '{broken')
    const result = await planNativePlugins(
      options({ adapters: [codex()], desired: [facet('dep', '1.0.0', { codex: 'p' })] }),
    )
    if (result.ok) throw new Error('expected refusal')
    expect(result.failure.code).toBe('recovery-required')
    expect(readFileSync(receiptFile(), 'utf8')).toBe('{broken')
  })

  test('R4: explicit recovery with an empty namespace writes against the exact unusable bytes', async () => {
    writeFileSync(receiptFile(), '{broken')
    const result = await plan({
      adapters: [codex()],
      desired: [facet('dep', '1.0.0', { codex: 'p' })],
      approval: { activation: true, recovery: { adapters: [], facets: [] } },
    })
    const mutation = result.action.kind === 'mutate' ? result.action.mutations.at(-1) : null
    expect(mutation?.kind === 'write' && mutation.expected.kind).toBe('regular-file')
  })

  test('E5: a receipt replaced between load and plan is refused and the fresh entry kept', async () => {
    const desired = await lost()
    const load = loadNativeReceipt(receiptFile(), checkout)
    writeFileSync(receiptFile(), '{"fresh":true}')
    const result = await planNativePlugins(
      options({ adapters: [codex()], desired, load, approval: { activation: false, recovery: scope } }),
    )
    if (result.ok) throw new Error('expected refusal')
    expect(result.failure.code).toBe('recovery-refused')
    expect(readFileSync(receiptFile(), 'utf8')).toBe('{"fresh":true}')
  })

  test('E5: a receipt replaced between plan and apply aborts the batch and is never overwritten', async () => {
    const desired = await lost()
    const planned = await plan({ adapters: [codex()], desired, approval: { activation: false, recovery: scope } })
    writeFileSync(receiptFile(), '{"fresh":true}')
    const applied = new FileTransaction(nodeFsSyscalls).apply(planned.action)
    expect(applied.ok).toBe(false)
    expect(readFileSync(receiptFile(), 'utf8')).toBe('{"fresh":true}')
  })

  test('E5: a symlinked receipt has no safe snapshot, so recovery is refused', async () => {
    const desired = await lost()
    const target = join(root, 'elsewhere.json')
    writeFileSync(target, '{broken')
    rmSync(receiptFile())
    symlinkSync(target, receiptFile())
    const result = await planNativePlugins(
      options({ adapters: [codex()], desired, approval: { activation: false, recovery: scope } }),
    )
    if (result.ok) throw new Error('expected refusal')
    expect(result.failure.code).toBe('recovery-refused')
  })
})

describe('final claim set', () => {
  test('R5: a facet name equal to another facet package name is a structured conflict naming both', async () => {
    const result = await planNativePlugins(
      options({
        adapters: [codex()],
        desired: [facet('alpha', '1.0.0', { codex: 'beta' }), facet('beta', '1.0.0', { codex: 'gamma' })],
      }),
    )
    if (result.ok) throw new Error('expected refusal')
    if (result.failure.code !== 'conflict') throw new Error(result.failure.code)
    expect(result.failure.detail).toContain('alpha')
    expect(result.failure.detail).toContain('beta')
    expect(snapshot(root)).toBe('')
  })

  test('R5: the same token on different adapters and a facet equal to its own package stay valid', async () => {
    const result = await plan({
      adapters: [codex(), claude()],
      desired: [facet('one', '1.0.0', { codex: 'shared' }), facet('two', '1.0.0', { 'claude-code': 'shared' })],
    })
    expect(result.claims).toHaveLength(2)
    const same = await plan({ adapters: [codex()], desired: [facet('same', '1.0.0', { codex: 'same' })] })
    expect(same.claims).toHaveLength(1)
  })
})

describe('package inventory', () => {
  async function pending() {
    const base = facet('dep', '1.0.0', { codex: 'dep-codex' })
    run((await plan({ adapters: [codex()], desired: [base] })).action)
    const added = facet('more', '1.0.0', { codex: 'more-codex' })
    const probe = await plan({ adapters: [codex()], desired: [base, added] })
    const leaf =
      probe.action.kind === 'mutate' ? probe.action.mutations.find((m) => m.path.endsWith('plugin.json')) : null
    if (!leaf?.path.includes('more-codex')) throw new Error('no leaf')
    return { desired: [base, added], dir: dirname(leaf.path) }
  }
  const plant = (dir: string, rel = 'skills/undeclared/SKILL.md') => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), '# undeclared\n')
  }

  test('R6: an undeclared nested file in a new package directory refuses planning and survives', async () => {
    const { desired, dir } = await pending()
    plant(dir)
    const result = await planNativePlugins(options({ adapters: [codex()], desired }))
    if (result.ok) throw new Error('expected refusal')
    expect(result.failure.code).toBe('conflict')
    expect(readFileSync(join(dir, 'skills/undeclared/SKILL.md'), 'utf8')).toBe('# undeclared\n')
  })

  test('R6: an undeclared directory shape or symlink is refused', async () => {
    const { desired, dir } = await pending()
    mkdirSync(join(dir, 'empty'), { recursive: true })
    const shape = await planNativePlugins(options({ adapters: [codex()], desired }))
    expect(shape.ok).toBe(false)
    rmSync(join(dir, 'empty'), { recursive: true })
    symlinkSync(join(root, 'nowhere'), join(dir, 'link'))
    const link = await planNativePlugins(options({ adapters: [codex()], desired }))
    expect(link.ok).toBe(false)
  })

  test('R6: sibling versions, other packages and their stranger files are preserved and ignored', async () => {
    const { desired, dir } = await pending()
    plant(dirname(dir), 'old-version/leftover.txt')
    writeFileSync(join(dirname(dirname(dir)), 'stranger.txt'), 'mine')
    const result = await planNativePlugins(options({ adapters: [codex()], desired }))
    expect(result.ok).toBe(true)
  })

  test('L2: a file inserted during the registration replan is caught before any native write', async () => {
    const base = facet('dep', '1.0.0', { codex: 'dep-codex' })
    let dir = ''
    let calls = 0
    const adapter = host('codex', {
      onPlan: () => {
        calls++
        if (calls === 2 && dir) plant(dir)
      },
    })
    run((await plan({ adapters: [adapter], desired: [base] })).action)
    const added = facet('more', '1.0.0', { codex: 'more-codex' })
    const first = await plan({ adapters: [adapter], desired: [base, added] })
    const leaf =
      first.action.kind === 'mutate' ? first.action.mutations.find((m) => m.path.includes('more-codex')) : null
    dir = dirname(leaf?.path as string)
    calls = 1
    expect(checkNativePackageInventory(first, 'planned')).toBeNull()
    const replanned = await replanNativeRegistrations(first, [adapter])
    if (!replanned.ok) throw new Error('replan failed')
    const refused = checkNativePackageInventory(replanned.plan, 'planned')
    expect(refused?.code).toBe('conflict')
    expect(readFileSync(join(dir, 'skills/undeclared/SKILL.md'), 'utf8')).toBe('# undeclared\n')
  })

  test('L3: a no-op leaf is still compared against its observation', async () => {
    const desired = [facet('dep', '1.0.0', { codex: 'dep-codex' })]
    const first = await plan({ adapters: [codex()], desired })
    run(first.action)
    const again = await plan({ adapters: [codex()], desired })
    expect(again.action).toEqual({ kind: 'unchanged' })
    expect(checkNativePackageInventory(again, 'planned')).toBeNull()
    expect(checkNativePackageInventory(again, 'written')).toBeNull()
    const leaf =
      first.action.kind === 'mutate' ? first.action.mutations.find((m) => m.path.endsWith('plugin.json')) : null
    writeFileSync(leaf?.path as string, 'drifted')
    expect(checkNativePackageInventory(again, 'planned')?.code).toBe('conflict')
  })

  test('L3: the written stage demands exact content and mode', async () => {
    const first = await plan({ adapters: [codex()], desired: [facet('dep', '1.0.0', { codex: 'p' })] })
    expect(checkNativePackageInventory(first, 'written')?.code).toBe('conflict')
    run(first.action)
    expect(checkNativePackageInventory(first, 'written')).toBeNull()
    const script = first.action.kind === 'mutate' ? first.action.mutations.find((m) => m.path.endsWith('run.sh')) : null
    chmodSync(script?.path as string, 0o644)
    expect(checkNativePackageInventory(first, 'written')?.code).toBe('conflict')
  })
})

describe('registration containment, repair and retirement', () => {
  /** A host whose registration plan targets whatever `target` returns. */
  function hostWriting(target: () => { path: string; boundary: string }): Adapter {
    const base = host('codex')
    return {
      ...base,
      plugins: {
        ...(base.plugins as NonNullable<Adapter['plugins']>),
        async planRegistration() {
          const { path, boundary } = target()
          const mutation: FileMutation = {
            kind: 'write',
            path,
            boundary,
            expected: { kind: 'absent' },
            contents: enc('x'),
          }
          return { ok: true, action: { kind: 'mutate', mutations: [mutation] } }
        },
      },
    }
  }

  const scriptOf = (planned: NativePluginPlan): string => {
    const found =
      planned.action.kind === 'mutate' ? planned.action.mutations.find((m) => m.path.endsWith('run.sh')) : null
    if (!found) throw new Error('no script')
    return found.path
  }

  test('R7: a registration path in an adjacent sibling that shares the checkout prefix is refused', async () => {
    const sibling = join(root, 'proj-sibling')
    const result = await planNativePlugins(
      options({
        adapters: [hostWriting(() => ({ path: join(sibling, 'x.txt'), boundary: sibling }))],
        desired: [facet('dep', '1.0.0', { codex: 'p' })],
      }),
    )
    if (result.ok) throw new Error('expected refusal')
    expect(result.failure.code).toBe('registration-failed')
    expect(readdirSync(root)).not.toContain('proj-sibling')
  })

  test('R7: dot-dot, relative and checkout-equal registration paths are refused', async () => {
    for (const path of [join(checkout, '..', 'proj-sibling', 'x.txt'), 'x.txt', checkout]) {
      const result = await planNativePlugins(
        options({
          adapters: [hostWriting(() => ({ path, boundary: checkout }))],
          desired: [facet('dep', '1.0.0', { codex: 'p' })],
        }),
      )
      expect(result.ok).toBe(false)
    }
  })

  test('R7: an adapter-supplied boundary is replaced by the checkout for every registration mutation', async () => {
    const inside = join(checkout, '.codex-extra.json')
    const planned = await plan({
      adapters: [hostWriting(() => ({ path: inside, boundary: join(checkout, 'deeper') }))],
      desired: [facet('dep', '1.0.0', { codex: 'p' })],
    })
    if (planned.action.kind !== 'mutate') throw new Error('expected mutations')
    const registered = planned.action.mutations.find((m) => m.path === inside)
    expect(registered?.boundary).toBe(checkout)
  })

  test('E6: an ordinary install repairs a receipt-owned file whose bytes and mode changed, from the verified source', async () => {
    const desired = [facet('dep', '1.0.0', { codex: 'p' })]
    const first = await plan({ adapters: [codex()], desired })
    run(first.action)
    const script = scriptOf(first)
    const verified = readFileSync(script)
    writeFileSync(script, 'tampered')
    chmodSync(script, 0o644)
    const prior = readFileSync(script, 'utf8')
    expect(prior).toBe('tampered')
    const repair = await plan({ adapters: [codex()], desired })
    run(repair.action)
    expect(readFileSync(script).equals(verified)).toBe(true)
    expect(statSync(script).mode & 0o777).toBe(0o755)
    expect(checkNativePackageInventory(repair, 'written')).toBeNull()
  })

  test('E6: an unrelated file in the package directory is not repaired or adopted', async () => {
    const desired = [facet('dep', '1.0.0', { codex: 'p' })]
    const first = await plan({ adapters: [codex()], desired })
    run(first.action)
    const stranger = join(dirname(dirname(scriptOf(first))), 'stranger.txt')
    writeFileSync(stranger, 'mine')
    const result = await planNativePlugins(options({ adapters: [codex()], desired }))
    expect(result.ok).toBe(false)
    expect(readFileSync(stranger, 'utf8')).toBe('mine')
  })

  test('E7: retiring the last claim keeps a valid empty receipt; a sibling file does not make the next install lost', async () => {
    const desired = [facet('dep', '1.0.0', { codex: 'p' })]
    const first = await plan({ adapters: [codex()], desired })
    run(first.action)
    const stranger = join(dirname(dirname(dirname(scriptOf(first)))), 'stranger.txt')
    writeFileSync(stranger, 'mine')
    run((await plan({ adapters: [codex()], desired: [] })).action)
    const receipt = nativeReceiptPath(receipts, checkout)
    const loaded = loadNativeReceipt(receipt, checkout)
    expect(loaded.kind).toBe('loaded')
    if (loaded.kind === 'loaded') expect(loaded.receipt.claims).toEqual([])
    expect(readFileSync(stranger, 'utf8')).toBe('mine')
    const again = await planNativePlugins(options({ adapters: [codex()], desired: [] }))
    if (!again.ok) throw new Error(`plan failed: ${JSON.stringify(again.failure)}`)
    expect(again.plan.action.kind).toBe('unchanged')
    const next = await plan({ adapters: [codex()], desired: [facet('more', '1.0.0', { codex: 'q' })] })
    expect(next.claims.length).toBe(1)
  })

  test('E7: a project that never installed native assets gets no receipt', async () => {
    const result = await plan({ adapters: [codex()], desired: [] })
    expect(result.action.kind).toBe('unchanged')
    expect(readdirSync(receipts)).toEqual([])
  })
})
