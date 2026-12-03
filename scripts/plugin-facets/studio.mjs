import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

export const FACET_STUDIO_REVISION = 'e4a67d6c263bce1f88daa228419b31dd1fcccd71'
export const FACET_STUDIO_VERSION = '0.6.1'
const CLAUDE_MANIFEST = '.claude-plugin/plugin.json'
const OUTPUT_INVENTORY = '.facet-plugin-manifest'
const OUTPUT_MARKER = '.facet-plugin-output'
const PANEL_URI = 'ui://facet-studio/panel.html'
const UI_MIME_TYPE = 'text/html;profile=mcp-app'

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

async function exists(path) {
  return lstat(path).then(
    () => true,
    (error) => {
      if (error?.code === 'ENOENT') return false
      throw error
    },
  )
}

export async function listPluginFiles(root, prefix = '') {
  const dir = join(root, prefix)
  const result = []
  for (const name of await readdir(dir)) {
    const path = prefix === '' ? name : `${prefix}/${name}`
    const stats = await lstat(join(root, path))
    if (stats.isDirectory()) {
      result.push(...(await listPluginFiles(root, path)))
    } else {
      assert(stats.isFile() && stats.nlink === 1, `Plugin source must be a regular unlinked file: ${path}`)
      result.push({ path, executable: (stats.mode & 0o111) !== 0 })
    }
  }
  return result.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}

export async function writeFacetPlugin(outputDir, manifest, files) {
  const facetDir = resolve(outputDir)
  const keys = new Set()
  for (const { path } of files) {
    const segments = path.split('/')
    assert(
      !path.includes('\\') &&
        !path.includes(':') &&
        segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
      `Invalid plugin file path: ${path}`,
    )
    const key = path.normalize('NFC').toLowerCase()
    assert(!keys.has(key), `Plugin file paths collide: ${path}`)
    keys.add(key)
  }
  await mkdir(facetDir, { recursive: true })
  assert.deepEqual(await readdir(facetDir), [], `Facet output must be empty: ${facetDir}`)
  const pluginRoot = join(facetDir, 'plugins', 'claude-code')

  for (const { path, executable, copyFrom, content } of files) {
    const target = join(pluginRoot, path)
    await mkdir(dirname(target), { recursive: true })
    if (copyFrom === undefined) {
      await writeFile(target, content, { flag: 'wx' })
    } else {
      await copyFile(copyFrom, target, constants.COPYFILE_EXCL)
    }
    await chmod(target, executable ? 0o755 : 0o644)
  }

  const paths = files.map(({ path }) => path)
  const executables = files.filter(({ executable }) => executable).map(({ path }) => path)
  const facetManifest = { ...manifest, plugins: { 'claude-code': { files: paths, executables } } }
  await writeFile(join(facetDir, 'facet.json'), `${JSON.stringify(facetManifest, null, 2)}\n`, { flag: 'wx' })
  return { facetDir, pluginRoot, manifest: facetManifest }
}

/** Stage the exact outputs of the Studio generator as a plugin-only facet. */
export async function stageFacetStudio(sourceDir, outputDir, { expectedVersion = FACET_STUDIO_VERSION } = {}) {
  const source = resolve(sourceDir)
  let plugin = source
  let scratch
  try {
    if (!(await exists(join(plugin, CLAUDE_MANIFEST)))) {
      const checkoutManifest = await readJson(join(source, 'facet.json'))
      assert.equal(checkoutManifest.name, 'facet-studio')
      assert.equal(checkoutManifest.version, expectedVersion)
      plugin = join(source, 'plugin')
      if (!(await exists(join(plugin, CLAUDE_MANIFEST)))) {
        scratch = await mkdtemp(join(tmpdir(), 'facet-studio-build-'))
        plugin = join(scratch, 'plugin')
        const child = spawn('bun', ['scripts/build-plugin.ts', '--out', plugin], { cwd: source, stdio: 'inherit' })
        const [code] = await once(child, 'exit')
        assert.equal(code, 0, 'Building the Facet Studio Claude plugin failed')
      }
    }

    assert((await lstat(plugin)).isDirectory(), 'Studio output must be a physical directory')
    const files = await listPluginFiles(plugin)
    const inventory = await readJson(join(plugin, OUTPUT_INVENTORY))
    assert.equal(inventory.generator, 'facet build-plugin')
    assert(Array.isArray(inventory.paths), 'Studio output inventory has no paths array')
    assert.deepEqual(
      files.map(({ path }) => path),
      [...inventory.paths].sort(),
      'Studio output differs from its generator inventory',
    )
    const native = await readJson(join(plugin, CLAUDE_MANIFEST))
    assert.equal(native.name, 'facet-studio')
    assert.equal(native.version, expectedVersion, 'Studio native manifest version must match the facet version')
    assert.deepEqual(native.mcpServers?.['facet-studio'], {
      command: '/bin/sh',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude expands the literal token at launch.
      args: ['${CLAUDE_PLUGIN_ROOT}/mcp/launch.sh'],
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude expands the literal token at launch.
      env: { FACET_PROJECT_ROOT: '${CLAUDE_PROJECT_DIR}' },
    })
    const excluded = new Set([OUTPUT_MARKER, OUTPUT_INVENTORY])
    return await writeFacetPlugin(
      outputDir,
      { name: native.name, version: native.version, description: native.description },
      files.filter(({ path }) => !excluded.has(path)).map((file) => ({ ...file, copyFrom: join(plugin, file.path) })),
    )
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true })
  }
}

async function withStudioMcp(pluginRoot, fixture, capabilities, exercise) {
  // Give the server a sterile profile and run outside the fixture project. The
  // native manifest supplies the project root when Claude launches this command.
  const child = spawn('/bin/sh', [join(pluginRoot, 'mcp/launch.sh')], {
    cwd: fixture.root,
    env: {
      PATH: process.env.PATH,
      HOME: fixture.root,
      SHELL: '/bin/sh',
      FACET_DIR: join(fixture.root, '.facet'),
      FACET_PROJECT_ROOT: fixture.project,
    },
    signal: AbortSignal.timeout(15_000),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.on('error', () => {})
  const closed = once(child, 'close').catch(() => [])
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4096)
  })
  let nextId = 0
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  const request = async (method, params = {}) => {
    const id = ++nextId
    send({ id, method, params })
    while (true) {
      const next = await lines.next()
      assert(!next.done, `Studio exited before ${method}: ${stderr}`)
      const message = JSON.parse(next.value)
      if (message.id !== id) continue
      assert.equal(message.error, undefined, JSON.stringify(message.error))
      return message.result
    }
  }

  try {
    const initialized = await request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities,
      clientInfo: { name: 'facet-studio-native-smoke', version: '1.0.0' },
    })
    assert.equal(initialized.serverInfo.name, 'facet-studio')
    send({ method: 'notifications/initialized' })
    return await exercise(request)
  } finally {
    child.stdin.end()
    child.kill()
    await closed
  }
}

/** Launch the copied plugin exactly as declared and exercise both MCP client modes. */
export async function verifyFacetStudio(pluginRoot) {
  const root = await mkdtemp(join(tmpdir(), 'facet-studio-smoke-'))
  const project = join(root, 'project')
  const fixture = { root, project }
  const marker = `studio-native-${randomUUID()}`
  try {
    await mkdir(project)
    await writeFile(
      join(project, 'facet.json'),
      JSON.stringify({ name: marker, version: '1.0.0', skills: { verify: { description: 'Local smoke fixture' } } }),
    )

    const check = (ui) =>
      withStudioMcp(
        resolve(pluginRoot),
        fixture,
        ui ? { extensions: { 'io.modelcontextprotocol/ui': {} } } : {},
        async (request) => {
          const { tools } = await request('tools/list')
          const tool = tools.find(({ name }) => name === 'facet_manifest')
          assert(tool, 'The installed Studio server did not list facet_manifest')
          const served = await request('tools/call', { name: 'facet_manifest', arguments: {} })
          assert(!served.isError, JSON.stringify(served))
          assert(JSON.stringify(served).includes(marker), 'The Studio tool did not read the unique local facet marker')

          const { resources } = await request('resources/list')
          const panel = resources.find(({ uri }) => uri === PANEL_URI)
          if (ui) {
            assert.equal(tool._meta?.ui?.resourceUri, PANEL_URI)
            assert.equal(panel?.mimeType, UI_MIME_TYPE)
            const { contents } = await request('resources/read', { uri: PANEL_URI })
            assert.equal(contents[0]?.mimeType, UI_MIME_TYPE)
            assert.match(contents[0]?.text ?? '', /Facet Studio/i)
          } else {
            assert.equal(tool._meta?.ui, undefined)
            assert.equal(panel, undefined)
            assert(JSON.stringify(served.content).includes(marker), 'Text client did not receive the fixture marker')
          }
          return { toolCount: tools.length, panel: panel?.uri ?? null }
        },
      )
    const text = await check(false)
    const app = await check(true)
    return { marker, text, app }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [action, source, output] = process.argv.slice(2)
  if (action === 'stage' && source && output) {
    console.log(JSON.stringify(await stageFacetStudio(source, output), null, 2))
  } else if (action === 'verify' && source && !output) {
    console.log(JSON.stringify(await verifyFacetStudio(source), null, 2))
  } else {
    throw new Error(
      'Usage: bun scripts/plugin-facets/studio.mjs stage <Studio checkout or built plugin> <facet output> | verify <installed plugin root>',
    )
  }
}
