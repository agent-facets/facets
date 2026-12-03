import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { access, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const marketplaceDirectory = '.facets/native-plugins/codex'
const marketplaceManifest = '.agents/plugins/marketplace.json'
const configPath = '.codex/config.toml'
const proofDish = 'facet-codex-native-proof'

export function verifyCodexPlugin(projectRoot, options) {
  const {
    requiredSkills = ['brigade-status'],
    pluginName = 'brigade',
    version,
    codex = 'codex',
    runHelper = true,
  } = options
  return probe(projectRoot, {
    requiredSkills,
    pluginName,
    version,
    codex,
    runHelper,
    absent: false,
  })
}

export function verifyCodexPluginAbsent(projectRoot, { pluginName = 'brigade', codex = 'codex' } = {}) {
  return probe(projectRoot, { pluginName, codex, absent: true })
}

async function probe(projectRoot, options) {
  const sourceRoot = await realpath(projectRoot)
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'facet-codex-native-')))
  try {
    const checkout = join(scratch, 'project')
    const codexHome = join(scratch, 'codex-home')
    const env = {
      CODEX_HOME: codexHome,
      HOME: join(scratch, 'home'),
      LANG: 'en_US.UTF-8',
      PATH: [dirname(process.execPath), process.env.PATH ?? '/usr/bin:/bin'].join(':'),
      TERM: 'dumb',
      TMPDIR: join(scratch, 'tmp'),
    }
    await Promise.all([mkdir(checkout), mkdir(codexHome), mkdir(env.HOME), mkdir(env.TMPDIR)])
    execFileSync('git', ['init', '-q'], { cwd: checkout, env, timeout: 10_000 })
    const codexVersion = execFileSync(options.codex, ['--version'], {
      cwd: checkout,
      encoding: 'utf8',
      env,
      timeout: 10_000,
    }).trim()
    const sourceMarketplace = join(sourceRoot, marketplaceDirectory)
    const marketplace = join(checkout, marketplaceDirectory)
    const config = await optionalFile(join(sourceRoot, configPath))
    const catalogText = await optionalFile(join(sourceMarketplace, marketplaceManifest))
    const catalog = catalogText === null ? null : JSON.parse(catalogText)
    const sourceString = JSON.stringify(sourceMarketplace)
    if (!options.absent) {
      assert(
        catalog?.plugins.some((entry) => entry.name === options.pluginName),
        'Facets marketplace is missing the plugin',
      )
      assert(config?.includes(sourceString), 'Facets project config is missing the installed marketplace path')
    }
    if (catalog !== null) await cp(sourceMarketplace, marketplace, { recursive: true })
    if (config !== null) {
      // The Facets config uses an absolute marketplace path. Rebase just that
      // path so the real host sees the installed configuration in our copy.
      await mkdir(join(checkout, '.codex'))
      await writeFile(join(checkout, configPath), config.replaceAll(sourceString, JSON.stringify(marketplace)))
    }
    const isolatedConfig = join(codexHome, 'config.toml')
    const initialConfig = `[features]\nremote_plugin = false\napps = false\n[analytics]\nenabled = false\n[projects.${JSON.stringify(checkout)}]\ntrust_level = "trusted"\n`
    await writeFile(isolatedConfig, initialConfig)
    const fixture = await startResponsesFixture()
    try {
      const result = await runCodex(options, { catalog, checkout, codexHome, codexVersion, env, fixture, marketplace })
      assert.equal(
        await readFile(isolatedConfig, 'utf8'),
        initialConfig,
        'Codex wrote user settings during project activation',
      )
      return result
    } finally {
      fixture.server.closeAllConnections()
      await new Promise((resolve) => fixture.server.close(resolve))
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

async function optionalFile(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function runCodex(options, context) {
  const { catalog, checkout, codexHome, codexVersion, env, fixture, marketplace } = context
  const child = spawn(
    options.codex,
    [
      'app-server',
      '--stdio',
      '-c',
      'model_provider="fixture"',
      '-c',
      'model_providers.fixture.name="Local Facets test fixture"',
      '-c',
      `model_providers.fixture.base_url="http://127.0.0.1:${fixture.server.address().port}/v1"`,
      '-c',
      'model_providers.fixture.wire_api="responses"',
      '-c',
      'model_providers.fixture.request_max_retries=0',
      '-c',
      'model_providers.fixture.stream_max_retries=0',
    ],
    { cwd: checkout, env, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  const exited = new Promise((resolve) => child.once('close', resolve))
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4000)
  })
  const receive = jsonRpc(child)
  try {
    await once(child, 'spawn')
    await receive.call('initialize', {
      clientInfo: { name: 'facet-native-plugin-proof', version: '1' },
      capabilities: { experimentalApi: true },
    })
    receive.send('initialized')
    await receive.call('plugin/list', { cwds: [checkout] })
    const { thread } = await receive.call('thread/start', {
      cwd: checkout,
      ephemeral: true,
      model: 'gpt-5',
      approvalPolicy: 'never',
      sandbox: 'read-only',
    })
    const qualified = (name) => (name.includes(':') ? name : `${options.pluginName}:${name}`)
    const expectedSkills = options.absent
      ? []
      : [...options.requiredSkills, ...(options.runHelper ? ['brigade-status'] : [])].map(qualified)
    const { pluginSkills, candidates } = await waitForDiscovery(receive, checkout, options, expectedSkills)

    if (options.absent) {
      assert.equal(pluginSkills.length, 0, 'removed plugin still exposes native skills')
      assert.equal(candidates.length, 0, 'removed plugin is still listed in a native marketplace')
      return { codexVersion, pluginName: options.pluginName, absent: true }
    }

    assert.equal(candidates.length, 1, 'expected exactly one native marketplace entry')
    const [{ entry, plugin }] = candidates
    assert.equal(entry.name, catalog.name)
    assert.equal(entry.path, join(marketplace, marketplaceManifest))
    assert.equal(plugin.id, `${options.pluginName}@${entry.name}`)
    assert.equal(plugin.localVersion, options.version)
    assert.equal(plugin.enabled, true, 'Codex did not read the project plugin enablement')
    assert.equal(
      plugin.installed,
      true,
      'Codex did not install the project-enabled plugin before the discovery deadline',
    )
    const installedSkills = new Map(pluginSkills.map((skill) => [skill.name, skill]))
    const cache = join(codexHome, 'plugins/cache')
    for (const skillName of options.requiredSkills) {
      const name = qualified(skillName)
      const skill = installedSkills.get(name)
      assert(
        skill?.enabled && skill.pluginId === plugin.id,
        `missing native installed skill ${name}: ${JSON.stringify(skill)}`,
      )
      const cachePath = relative(cache, await realpath(skill.path))
      assert(
        cachePath && !isAbsolute(cachePath) && !cachePath.startsWith('..'),
        `skill is not under Codex's isolated cache: ${name}`,
      )
    }

    const proof = {
      codexVersion,
      pluginId: plugin.id,
      version: plugin.localVersion,
      activation: 'project',
      skills: [...installedSkills.keys()].sort(),
    }
    if (!options.runHelper) return proof

    const statusSkill = installedSkills.get(`${options.pluginName}:brigade-status`)
    assert(statusSkill?.enabled && statusSkill.pluginId === plugin.id, 'missing installed status skill')
    const helper = join(dirname(statusSkill.path), '../../scripts/brigade-status')
    const cachePath = relative(cache, await realpath(helper))
    assert(
      cachePath && !isAbsolute(cachePath) && !cachePath.startsWith('..'),
      'helper is outside the isolated native plugin',
    )
    await access(helper, constants.X_OK)
    const dishPath = join(checkout, '.brigade/dishes', proofDish)
    await mkdir(dishPath, { recursive: true })
    await writeFile(join(dishPath, 'PLAN.md'), '---\nitems:\n  - slug: checkpoint\n    status: todo\n---\n')

    const invocation = `$${statusSkill.name} --json`
    fixture.invocation = { text: invocation, helper, checkout }
    const { turn } = await receive.call('turn/start', {
      threadId: thread.id,
      input: [{ type: 'text', text: invocation, text_elements: [] }],
    })
    const completed = await receive.until(
      (message) => message.method === 'turn/completed' && message.params.turn.id === turn.id,
    )
    if (fixture.failure) throw fixture.failure
    assert.equal(completed.params.turn.status, 'completed', JSON.stringify(completed.params.turn.error))
    assert.equal(fixture.status?.brigade, true, 'native shell tool did not return Brigade status')
    const dish = fixture.status.dishes.find(({ dish }) => dish === proofDish)
    assert.deepEqual(
      dish?.items,
      [{ slug: 'checkpoint', status: 'todo' }],
      'native status helper did not read the proof dish',
    )
    return { ...proof, invocation, helper: 'scripts/brigade-status', dish }
  } catch (error) {
    throw new Error(`Codex native plugin proof failed: ${error.message}${stderr ? `\n${stderr}` : ''}`, {
      cause: error,
    })
  } finally {
    receive.close()
    child.stdin.end()
    child.kill()
    const force = setTimeout(() => child.kill('SIGKILL'), 1000)
    await exited
    clearTimeout(force)
  }
}

async function waitForDiscovery(receive, checkout, options, expectedSkills) {
  // Codex reconciles project plugin state asynchronously after thread start.
  // Both the catalog and the skill view can be visible first.
  const deadline = Date.now() + 5000
  while (true) {
    const skillsList = await receive.call('skills/list', { cwds: [checkout], forceReload: true })
    const inventory = await receive.call('plugin/list', { cwds: [checkout] })
    const pluginSkills = skillsList.data
      .flatMap((directory) => directory.skills)
      .filter((skill) => skill.name.startsWith(`${options.pluginName}:`))
    const candidates = inventory.marketplaces.flatMap((entry) =>
      entry.plugins.filter((plugin) => plugin.name === options.pluginName).map((plugin) => ({ entry, plugin })),
    )
    const candidate = candidates[0]?.plugin
    const ready =
      candidate?.enabled &&
      candidate.installed &&
      expectedSkills.every((name) =>
        pluginSkills.some((skill) => skill.name === name && skill.enabled && skill.pluginId === candidate.id),
      )
    if (options.absent || ready || Date.now() >= deadline) return { pluginSkills, candidates }
    await delay(75)
  }
}

function jsonRpc(child) {
  const lines = createInterface({ input: child.stdout })
  const iterator = lines[Symbol.asyncIterator]()
  let nextId = 0
  const pending = []
  function send(method, params, id) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params, id })}\n`)
  }
  async function until(matches) {
    const buffered = pending.findIndex(matches)
    if (buffered !== -1) return pending.splice(buffered, 1)[0]
    let timeout
    const deadline = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('timed out reading Codex app-server messages')), 20_000)
    })
    try {
      while (true) {
        const line = await Promise.race([iterator.next(), deadline])
        assert(!line.done, 'Codex app-server closed its output')
        const message = JSON.parse(line.value)
        if (matches(message)) return message
        if (message.id !== undefined || message.method === 'turn/completed') pending.push(message)
      }
    } finally {
      clearTimeout(timeout)
    }
  }
  return {
    send,
    until,
    close: () => lines.close(),
    async call(method, params) {
      const id = ++nextId
      send(method, params, id)
      const response = await until((message) => message.id === id)
      assert(Object.hasOwn(response, 'result'), `${method}: ${JSON.stringify(response.error)}`)
      return response.result
    },
  }
}

async function startResponsesFixture() {
  const fixture = { requests: 0 }
  fixture.server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/v1/responses')
      let text = ''
      for await (const chunk of request) text += chunk
      const body = JSON.parse(text)
      const id = ++fixture.requests
      assert(fixture.invocation, 'unexpected model request outside the test turn')
      assert(id <= 2, 'unexpected extra model request')
      const item = id === 1 ? shellCall(body, fixture.invocation) : finalOutput(body, fixture)
      const events = [
        { type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.output_item.done', output_index: 0, item },
        {
          type: 'response.completed',
          response: {
            id: `resp_facet_${id}`,
            object: 'response',
            created_at: 1,
            status: 'completed',
            output: [],
            error: null,
            incomplete_details: null,
            usage: { input_tokens: 20, output_tokens: 12, total_tokens: 32 },
          },
        },
      ]
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
    } catch (error) {
      fixture.failure = error
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end('{"error":{"message":"local fixture assertion failed"}}')
    }
  })
  fixture.server.listen(0, '127.0.0.1')
  await once(fixture.server, 'listening')
  return fixture
}

function shellCall(body, invocation) {
  const input = body.input.flatMap((item) => item.content ?? []).map(({ text }) => text)
  assert(input.includes(invocation.text), 'Codex did not forward the command arguments verbatim')
  assert(
    input.some((text) => text?.includes('Read ../../commands/status.md.')),
    'Codex did not inject the installed Brigade status skill',
  )
  const names = new Set(body.tools.map(({ name }) => name))
  const command = `'${invocation.helper.replaceAll("'", "'\\''")}' --json`
  const name = names.has('shell_command') ? 'shell_command' : 'exec_command'
  assert(names.has(name), 'Codex did not expose a native shell tool')
  const args = name === 'shell_command' ? { command } : { cmd: command }
  return {
    type: 'function_call',
    id: 'fc_facet_status',
    call_id: 'call_facet_status',
    name,
    arguments: JSON.stringify({ ...args, workdir: invocation.checkout }),
    status: 'completed',
  }
}

function finalOutput(body, fixture) {
  const result = body.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_facet_status')
  assert.equal(typeof result?.output, 'string', 'Codex did not return native shell output')
  const start = result.output.indexOf('{')
  const end = result.output.lastIndexOf('}')
  assert(start !== -1 && end > start, `status helper returned no JSON: ${result.output}`)
  fixture.status = JSON.parse(result.output.slice(start, end + 1))
  return {
    id: 'msg_facet_proof',
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'LOCAL_CODEX_PROOF_COMPLETE', annotations: [] }],
  }
}
