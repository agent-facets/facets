/**
 * Packed-runtime coverage: the built `dist/index.mjs` (the exact artifact
 * published to npm and loaded by the CLI at install time) must satisfy the
 * adapter contract on its own, with no `node_modules` tree beside it.
 * Requires `bun run build` first — wired via the `test:e2e` script.
 */

import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NativeCapability } from '@agent-facets/adapter'
import {
  assertDistBundleContract,
  commitPlannedAction,
  loadDistMcpCapability,
  STDIO_SERVER,
} from '@agent-facets/adapter-test-kit'
import sourceAdapter from '../index.ts'

const bundlePath = join(import.meta.dir, '../../dist/index.mjs')

assertDistBundleContract({ bundlePath, sourceAdapter })

test('bundled capability reads a native document', async () => {
  const capability = await loadDistMcpCapability(bundlePath)
  const root = mkdtempSync(join(tmpdir(), 'claude-code-dist-'))
  try {
    await Bun.write(join(root, '.mcp.json'), '{ "mcpServers": {} }\n')
    const planned = await capability.plan({
      projectRoot: root,
      desired: [STDIO_SERVER],
      previouslyOwnedNames: [],
    })
    if (!planned.ok) expect.unreachable()
    expect(planned.plan.outcomes).toEqual([{ kind: 'absent', name: 'fs', ownership: 'untracked' }])

    commitPlannedAction(planned.plan.action)
    expect(JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8')).mcpServers.fs.command).toBe('srv')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('bundled native capability reads a manifest and plans a real registration', async () => {
  const loaded = (await import(bundlePath)) as { default?: { plugins?: NativeCapability } }
  const plugins = loaded.default?.plugins
  if (plugins === undefined) expect.unreachable()
  expect(
    plugins.readManifest([
      { path: '.claude-plugin/plugin.json', contents: new TextEncoder().encode('{"name":"tool","version":"1.0.0"}') },
    ]),
  ).toEqual({ ok: true, data: { identity: 'tool', version: '1.0.0' } })

  const root = mkdtempSync(join(tmpdir(), 'claude-code-native-'))
  try {
    const planned = await plugins.planRegistration({
      projectRoot: root,
      scope: 'project',
      desiredPlugins: [{ name: 'tool', path: 'packages/tool/abc' }],
      previousPlugins: [],
      marketplaceName: 'facets-0123456789abcdef0123',
      marketplaceRoot: join(root, '.facets/native-plugins/claude-code'),
    })
    if (!planned.ok) expect.unreachable()
    commitPlannedAction(planned.action)
    expect(readFileSync(join(root, '.claude/settings.local.json'), 'utf8')).toContain(
      'tool@facets-0123456789abcdef0123',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
