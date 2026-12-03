import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const marker = 'FACET_CLAUDE_NATIVE_SCOUT_71D8'

function modelResponse(index, model, tool) {
  const event = (type, data = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const message = {
    id: `msg_brigade_probe_${index}`,
    type: 'message',
    role: 'assistant',
    content: [],
    model,
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 1 },
  }
  const content = tool
    ? { type: 'tool_use', id: `toolu_brigade_probe_${index}`, name: tool.name, input: {} }
    : { type: 'text', text: '' }
  const delta = tool
    ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) }
    : { type: 'text_delta', text: 'FACET_CLAUDE_PROVIDER_ACK' }
  return [
    event('message_start', { message }),
    event('content_block_start', { index: 0, content_block: content }),
    event('content_block_delta', { index: 0, delta }),
    event('content_block_stop', { index: 0 }),
    event('message_delta', {
      delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 12 },
    }),
    event('message_stop'),
  ].join('')
}

function scopedEnvironment(profile, work, localTemp, port) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(?:ANTHROPIC_|CLAUDE|BRIGADE_|HTTPS?_PROXY|ALL_PROXY)/i.test(key)),
  )
  return {
    ...env,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    ANTHROPIC_AUTH_TOKEN: 'disposable-loopback-test',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CONFIG_DIR: profile,
    BRIGADE_HOME: join(profile, 'brigade-home'),
    BRIGADE_PROJECT_DIR: work,
    CLAUDE_CODE_TMPDIR: localTemp,
    TMPDIR: localTemp,
    NO_PROXY: '127.0.0.1',
  }
}

function runClaude(args, cwd, env) {
  return new Promise((fulfill, reject) => {
    const child = spawn('/usr/bin/sandbox-exec', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    let errors = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), 25_000)
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      errors += chunk
    })
    child.once('error', reject)
    child.once('close', (status, signal) => {
      clearTimeout(timer)
      if (status === 0) fulfill(output)
      else reject(new Error(`Claude exited ${signal || status}: ${errors.slice(0, 400)}`))
    })
  })
}

async function runCase(root, plugin, kind) {
  const caseDir = join(root, kind)
  const work = join(caseDir, 'repo')
  const profile = join(caseDir, 'profile')
  const localTemp = join(caseDir, 'tmp')
  const dish = join(work, '.brigade', 'dishes', 'local-probe')
  const brief = join(dish, 'briefs', '1-native-research-canary.md')
  for (const directory of [join(dish, 'briefs'), profile, localTemp]) {
    await mkdir(directory, { recursive: true })
  }
  execFileSync('git', ['init', '--quiet', '--template=', work], {
    cwd: caseDir,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
  const research = kind === 'research'
  const workflowName = `brigade:brigade-${kind}`
  const baseArgs = { repoRoot: work, dishDir: dish, now: '2026-12-02T00:00:00Z', tier: 'one-star' }
  const question = 'What harmless acknowledgement marker should this fixture write?'
  const args = research
    ? {
        ...baseArgs,
        questions: [
          { n: 1, topic: 'native-research-canary', question, why: 'Prove named workflow dispatch.', allowWeb: false },
        ],
      }
    : {
        ...baseArgs,
        deliveryBranch: 'james/feat/native-probe',
        deliverySlug: 'native-probe',
        gate: ['git status --porcelain'],
        busser: false,
        eventLog: false,
        items: [{ slug: 'retained-control', status: 'done', dependsOn: [], packet: 'Already landed canary.' }],
      }
  const artifact = [
    '---',
    'doc: brief',
    'schema: 1',
    'dish: local-probe',
    'item: native-research-canary',
    'role: scout',
    'model: sonnet',
    'created: 2026-12-02T00:00:00Z',
    `question: ${question}`,
    'confidence: high',
    'sources: []',
    'urls: []',
    '---',
    '',
    '## Answer',
    '',
    marker,
    '',
    '## Contracts',
    '',
    'No external work.',
    '',
    '## Anchors',
    '',
    'One local artifact.',
    '',
    '## Conventions',
    '',
    'Disposable workspace.',
    '',
    '## Risks',
    '',
    'None.',
    '',
    '## Not verified',
    '',
    'Model reasoning was scripted.',
    '',
  ].join('\n')
  const report = {
    requests: 0,
    workflowOffered: false,
    workflowRequested: false,
    originalScoutObserved: false,
    writeRequested: false,
    structuredRequested: false,
  }
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url?.split('?')[0] !== '/v1/messages') {
        response.writeHead(404).end()
        return
      }
      if (++report.requests > 14) {
        response.writeHead(409).end()
        return
      }
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const tools = (payload.tools || []).map((tool) => tool.name)
      const messages = JSON.stringify(payload.messages)
      const system = JSON.stringify(payload.system)
      const observeScout = messages.includes('native-research-canary') && system.includes('Brigade Scout')
      report.workflowOffered ||= tools.includes('Workflow')
      report.originalScoutObserved ||= observeScout
      let selected
      if (observeScout && tools.includes('Write') && !report.writeRequested) {
        report.writeRequested = true
        selected = { name: 'Write', input: { file_path: brief, content: artifact } }
      } else if (observeScout && tools.includes('StructuredOutput')) {
        report.structuredRequested = true
        selected = { name: 'StructuredOutput', input: { answer: marker, confidence: 'high', briefPath: brief } }
      } else if (tools.includes('Workflow') && !report.workflowRequested) {
        report.workflowRequested = true
        selected = { name: 'Workflow', input: { name: workflowName, args } }
      }
      const body = modelResponse(report.requests, payload.model, selected)
      response
        .writeHead(200, { 'Content-Type': 'text/event-stream', 'Content-Length': Buffer.byteLength(body) })
        .end(body)
    } catch {
      response.writeHead(400).end()
    }
  })
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready))
  const { port } = server.address()
  try {
    const sandbox = join(caseDir, 'local.sb')
    await writeFile(
      sandbox,
      [
        '(version 1)',
        '(allow default)',
        '(deny file-write*)',
        `(allow file-write* (subpath ${JSON.stringify(root)}) (literal "/dev/null") (literal "/dev/tty"))`,
        '(deny network*)',
        `(allow network-outbound (remote ip "localhost:${port}"))`,
        '',
      ].join('\n'),
    )
    const allowances = research ? [`Edit(/${brief})`, 'StructuredOutput'] : []
    const argv = [
      '-f',
      sandbox,
      'claude',
      '--plugin-dir',
      plugin,
      '--strict-mcp-config',
      '--no-session-persistence',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      'haiku',
      '--permission-mode',
      'dontAsk',
      '--settings',
      '{"disableWorkflows":false}',
      '--tools',
      'Workflow,Write,StructuredOutput',
      '--allowed-tools',
      `Workflow(${workflowName})`,
      ...allowances,
      '--max-turns',
      '8',
      '-p',
      `PROBE_ROOT. Run the named workflow ${workflowName} with this JSON input: ${JSON.stringify(args)}`,
    ]
    const stdout = await runClaude(argv, work, scopedEnvironment(profile, work, localTemp, port))
    await writeFile(join(caseDir, 'session.jsonl'), stdout)
    const stream = stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    assert.equal(report.workflowOffered && report.workflowRequested, true)
    const start = stream.find((entry) => entry.subtype === 'task_started' && entry.workflow_name === `brigade-${kind}`)
    assert.equal(start?.task_type, 'local_workflow')
    const completion = stream.find((entry) => entry.subtype === 'task_notification' && entry.task_id === start.task_id)
    assert.equal(completion?.status, 'completed')
    assert.equal(
      stream.some((entry) => entry.subtype === 'permission_denied'),
      false,
    )
    const result = await realpath(completion.output_file)
    const resultName = relative(root, result)
    assert.ok(!isAbsolute(resultName) && resultName !== '..' && !resultName.startsWith('../'))
    const output = JSON.parse(await readFile(result, 'utf8'))
    if (research) {
      assert.equal(report.originalScoutObserved && report.writeRequested && report.structuredRequested, true)
      assert.equal(output.agentCount, 1)
      assert.deepEqual(output.result.briefs, [
        { n: 1, topic: 'native-research-canary', answer: marker, confidence: 'high', briefPath: brief },
      ])
      assert.equal(output.result.failed, 0)
      assert.equal(
        output.workflowProgress.find((event) => event.type === 'workflow_agent')?.agentType,
        'brigade:brigade-scout',
      )
      assert.equal(await readFile(brief, 'utf8'), artifact)
      const validation = JSON.parse(
        execFileSync(
          '/usr/bin/sandbox-exec',
          ['-f', sandbox, join(plugin, 'scripts', 'brigade-validate'), '--json', brief],
          {
            cwd: work,
            encoding: 'utf8',
            env: scopedEnvironment(profile, work, localTemp, port),
          },
        ),
      )
      assert.equal(validation.ok && validation.checked === 1, true)
    } else {
      assert.equal(output.agentCount, 0)
      assert.deepEqual(
        output.result.items.map(({ slug, status }) => [slug, status]),
        [['retained-control', 'skipped']],
      )
      assert.equal(output.result.stoppedEarly, false)
      assert.equal(completion.usage.tool_uses, 0)
    }
    return {
      workflow: workflowName,
      taskType: start.task_type,
      completion: completion.status,
      observedWorker: report.originalScoutObserved,
      validatedBrief: research,
      requests: report.requests,
    }
  } finally {
    server.closeAllConnections()
    await new Promise((done) => server.close(done))
  }
}

export async function verifyClaudeBrigadeWorkflow(pluginRoot, keep = false) {
  if (process.platform !== 'darwin') throw new Error('This native host probe requires macOS sandbox-exec')
  const plugin = await realpath(pluginRoot)
  const manifest = JSON.parse(await readFile(join(plugin, '.claude-plugin', 'plugin.json'), 'utf8'))
  assert.equal(manifest.name, 'brigade')
  assert.equal(manifest.version, '0.56.2')
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'brigade-claude-workflow-')))
  try {
    return {
      execute: await runCase(scratch, plugin, 'execute'),
      research: await runCase(scratch, plugin, 'research'),
      ...(keep ? { scratch } : {}),
    }
  } finally {
    if (!keep) await rm(scratch, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { 'plugin-dir': { type: 'string' }, keep: { type: 'boolean' } } })
  if (!values['plugin-dir'])
    throw new Error('Usage: node claude-workflow-probe.mjs --plugin-dir <native Claude plugin root> [--keep]')
  console.log(JSON.stringify(await verifyClaudeBrigadeWorkflow(values['plugin-dir'], values.keep), null, 2))
}
