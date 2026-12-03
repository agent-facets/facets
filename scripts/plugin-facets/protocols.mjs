import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeFacetPlugin } from './studio.mjs'

const dependencies = {
  '@a2ui/web_core': '0.17.0',
  '@ag-ui/core': '1.0.5',
  '@ag-ui/encoder': '1.0.5',
  'axi-sdk-js': '0.1.14',
}
const entrypoint = 'bin/protocol-probe.mjs'
const manifest = {
  name: 'facet-protocol-examples',
  version: '1.0.0',
  description: 'Read-only AG-UI, A2UI and AXI protocol fixtures',
}
const skill = `---
name: protocol-probe
description: Run the packaged protocol test commands.
---

Run the installed executable in \`bin/protocol-probe.mjs\` under this plugin root.
Use \`ag-ui <marker>\` for run events, pipe \`a2ui <marker>\` into \`a2ui-receive\`
for renderer state, or use \`show <marker>\` for structured CLI output.
`

/**
 * Build one local test bundle from official SDKs and stage it as an ordinary
 * native-plugin facet. An existing pinned dependency directory allows offline
 * fixture generation. The installed bundle does not need it.
 */
export async function stageProtocolFixture(outputDir, { dependenciesDir = process.env.FACET_PROTOCOL_SDK_DIR } = {}) {
  const buildDir = await mkdtemp(join(tmpdir(), 'facet-protocol-example-'))
  try {
    if (dependenciesDir === undefined) {
      await writeFile(join(buildDir, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies }))
      const installed = spawnSync(process.execPath, ['install', '--ignore-scripts'], {
        cwd: buildDir,
        env: { PATH: process.env.PATH, HOME: buildDir },
        timeout: 60_000,
        encoding: 'utf8',
      })
      assert.equal(installed.status, 0, installed.error?.message ?? installed.stderr)
    } else {
      const nodeModules = resolve(dependenciesDir, 'node_modules')
      for (const [name, expected] of Object.entries(dependencies)) {
        const installed = JSON.parse(await readFile(join(nodeModules, name, 'package.json'), 'utf8'))
        assert.equal(installed.version, expected, `Expected ${name}@${expected}`)
      }
      await symlink(nodeModules, join(buildDir, 'node_modules'), 'dir')
    }

    const input = join(buildDir, 'protocol-runtime.mjs')
    await copyFile(fileURLToPath(new URL('./studio/protocol-runtime.mjs', import.meta.url)), input)
    const built = await Bun.build({ entrypoints: [input], target: 'node', format: 'esm' })
    assert(built.success && built.outputs.length === 1, 'Protocol fixture did not build to one Node executable')
    const runtime = await built.outputs[0].text()
    assert(runtime.startsWith('#!/usr/bin/env node\n'))

    return await writeFacetPlugin(outputDir, manifest, [
      { path: '.claude-plugin/plugin.json', content: `${JSON.stringify(manifest, null, 2)}\n` },
      { path: entrypoint, executable: true, content: runtime },
      { path: 'skills/protocol-probe/SKILL.md', content: skill },
    ])
  } finally {
    await rm(buildDir, { recursive: true, force: true })
  }
}

/** Execute the installed script directly, including its preserved executable mode. */
export async function verifyProtocolFixture(pluginRoot) {
  const executable = resolve(pluginRoot, entrypoint)
  const stats = await lstat(executable)
  assert(stats.isFile() && (stats.mode & 0o111) !== 0, 'Plugin launcher is missing its executable mode')
  const marker = `native-protocol-${randomUUID()}`
  const outside = await mkdtemp(join(tmpdir(), 'facet-protocol-run-'))
  try {
    const run = (args, { input, status = 0 } = {}) => {
      const result = spawnSync(executable, args, {
        cwd: outside,
        env: { PATH: process.env.PATH, HOME: outside },
        input,
        encoding: 'utf8',
        timeout: 10_000,
      })
      assert.equal(result.status, status, `${args[0]}: ${result.error?.message ?? result.stderr}`)
      return result.stdout
    }

    const frames = run(['ag-ui', marker]).trim().split('\n\n')
    const events = frames.map((frame) => {
      assert(frame.startsWith('data: '))
      return JSON.parse(frame.slice('data: '.length))
    })
    assert.deepEqual(
      events.map(({ type }) => type),
      ['RUN_STARTED', 'STATE_SNAPSHOT', 'RUN_FINISHED'],
    )
    assert.equal(events[0].runId, marker)
    assert.equal(events[1].snapshot.marker, marker)
    assert.equal(events[2].runId, marker)

    const outgoing = run(['a2ui', marker])
    const rendered = JSON.parse(run(['a2ui-receive'], { input: outgoing }))
    assert.deepEqual(rendered, { surfaceId: 'protocol-probe', marker })

    const cli = run(['show', marker])
    assert.match(cli, /^count: 1$/m)
    assert(cli.includes(`marker: ${marker}\n`))
    const invalid = run(['show', 'not a marker'], { status: 2 })
    assert(invalid.includes('VALIDATION_ERROR'))
    return { marker, agUiEvents: events.map(({ type }) => type), a2uiSurface: rendered.surfaceId, axiExitOnInvalid: 2 }
  } finally {
    await rm(outside, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [action, directory] = process.argv.slice(2)
  if (action === 'stage' && directory) {
    console.log(JSON.stringify(await stageProtocolFixture(directory), null, 2))
  } else if (action === 'verify' && directory) {
    console.log(JSON.stringify(await verifyProtocolFixture(directory), null, 2))
  } else {
    throw new Error(
      'Usage: bun scripts/plugin-facets/protocols.mjs stage <facet output> | verify <installed plugin root>',
    )
  }
}
