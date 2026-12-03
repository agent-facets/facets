import { describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FACET_STUDIO_VERSION, listPluginFiles, stageFacetStudio, writeFacetPlugin } from '../studio.mjs'

async function withGeneratedPlugin(exercise) {
  const scratch = await mkdtemp(join(tmpdir(), 'facet-studio-stage-test-'))
  const built = join(scratch, 'studio')
  const output = join(scratch, 'facet')
  const runtimeFiles = ['.claude-plugin/plugin.json', 'mcp/launch.sh', 'mcp/server.mjs']
  const inventory = [...runtimeFiles, '.facet-plugin-manifest', '.facet-plugin-output']
  try {
    await mkdir(join(built, '.claude-plugin'), { recursive: true })
    await mkdir(join(built, 'mcp'))
    await writeFile(
      join(built, '.claude-plugin/plugin.json'),
      JSON.stringify({
        name: 'facet-studio',
        version: FACET_STUDIO_VERSION,
        description: 'Test plugin',
        mcpServers: {
          'facet-studio': {
            command: '/bin/sh',
            // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude expands the literal token at launch.
            args: ['${CLAUDE_PLUGIN_ROOT}/mcp/launch.sh'],
            // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude expands the literal token at launch.
            env: { FACET_PROJECT_ROOT: '${CLAUDE_PROJECT_DIR}' },
          },
        },
      }),
    )
    await writeFile(
      join(built, '.facet-plugin-manifest'),
      JSON.stringify({ generator: 'facet build-plugin', paths: inventory }),
    )
    await writeFile(join(built, '.facet-plugin-output'), 'generated')
    await writeFile(join(built, 'mcp/launch.sh'), '#!/bin/sh\n')
    await writeFile(join(built, 'mcp/server.mjs'), 'export {}')
    await chmod(join(built, 'mcp/launch.sh'), 0o700)

    await exercise({ built, output, runtimeFiles })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

describe('stageFacetStudio', () => {
  test('declares precisely the generated native payload and preserves executable intent', async () => {
    await withGeneratedPlugin(async ({ built, output, runtimeFiles }) => {
      const staged = await stageFacetStudio(built, output)
      expect(staged.manifest.version).toEqual(FACET_STUDIO_VERSION)
      expect(staged.manifest.plugins['claude-code']).toEqual({ files: runtimeFiles, executables: ['mcp/launch.sh'] })
      expect((await listPluginFiles(staged.pluginRoot)).map(({ path }) => path)).toEqual(runtimeFiles)
      const launcher = (await listPluginFiles(staged.pluginRoot)).find(({ path }) => path === 'mcp/launch.sh')
      expect(launcher.executable).toBe(true)
    })
  })

  test('refuses a directory containing files outside its generator inventory', async () => {
    await withGeneratedPlugin(async ({ built, output }) => {
      await writeFile(join(built, 'unlisted'), 'not part of plugin output')
      await expect(stageFacetStudio(built, output)).rejects.toThrow('differs from its generator inventory')
    })
  })

  test('refuses a link even if the generator inventory declares the linked name', async () => {
    await withGeneratedPlugin(async ({ built, output }) => {
      await rm(join(built, 'mcp/server.mjs'))
      await symlink(join(built, 'mcp/launch.sh'), join(built, 'mcp/server.mjs'))
      await expect(stageFacetStudio(built, output)).rejects.toThrow('must be a regular unlinked file')
    })
  })

  test('refuses a plugin whose native manifest declares a different version', async () => {
    await withGeneratedPlugin(async ({ built, output }) => {
      await expect(stageFacetStudio(built, output, { expectedVersion: '99.0.0' })).rejects.toThrow(
        'must match the facet version',
      )
    })
  })

  test('the shared fixture writer refuses paths that escape the native root', async () => {
    await withGeneratedPlugin(async ({ output }) => {
      await expect(
        writeFacetPlugin(output, { name: 'fixture', version: '1.0.0' }, [
          { path: '../../../outside', content: 'escape' },
        ]),
      ).rejects.toThrow('Invalid plugin file path')
    })
  })
})
