import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const TOOL_USE_ID = 'toolu_facet_studio_native_probe'
const API_MODEL = 'claude-sonnet-4-6'

function messagesResponse(request, content, stopReason) {
  const message = {
    id: 'msg_facet_studio_native_probe',
    type: 'message',
    role: 'assistant',
    model: request.model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  }
  if (request.stream !== true) {
    return Response.json({ ...message, content: [content], stop_reason: stopReason })
  }

  const tool = content.type === 'tool_use'
  const events = [
    { type: 'message_start', message },
    {
      type: 'content_block_start',
      index: 0,
      content_block: tool ? { ...content, input: {} } : { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(content.input) }
        : { type: 'text_delta', text: content.text },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ]
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

/**
 * Exercise a read-only MCP tool in the actual Claude host against a disposable
 * checkout and plugin profile. The loopback fixture issues one deterministic
 * tool call, and checks Claude's returned tool result without logging model input.
 */
export async function verifyClaudeStudio(projectRoot, configDir, nativeStudioName) {
  const project = resolve(projectRoot)
  const profile = resolve(configDir)
  const plugin = nativeStudioName.split('@')[0]
  assert.match(plugin, /^[a-z0-9-]+$/)
  const toolName = `mcp__plugin_${plugin}_facet-studio__facet_manifest`
  const home = await mkdtemp(join(tmpdir(), 'facet-claude-mcp-home-'))
  let fixture
  let server
  try {
    fixture = await mkdtemp(join(project, 'facet-native-probe-'))
    const marker = `studio-native-${randomUUID()}`
    await writeFile(
      join(fixture, 'facet.json'),
      JSON.stringify({ name: marker, version: '1.0.0', skills: { probe: { description: 'Local Studio fixture' } } }),
    )
    await mkdir(join(fixture, 'skills/probe'), { recursive: true })
    await writeFile(join(fixture, 'skills/probe/SKILL.md'), 'Local Studio fixture.\n')

    let messages = 0
    let toolWasDeclared = false
    let resultReturned = false
    let failure
    const reportedMcp = new Set()
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url)
        if (request.method === 'POST' && pathname === '/v1/messages/count_tokens') {
          return Response.json({ input_tokens: 1 })
        }
        if (request.method !== 'POST' || pathname !== '/v1/messages') {
          return new Response('Fixture endpoint unavailable', { status: 404 })
        }
        const body = await request.json()
        const toolNames = (body.tools ?? []).map(({ name }) => name)
        for (const name of toolNames) {
          if (name?.startsWith('mcp__')) reportedMcp.add(name)
        }
        messages++
        const response = (text) => messagesResponse(body, { type: 'text', text }, 'end_turn')
        const result = (body.messages ?? [])
          .flatMap(({ content }) => (Array.isArray(content) ? content : []))
          .find((block) => block.type === 'tool_result' && block.tool_use_id === TOOL_USE_ID)
        if (result !== undefined) {
          resultReturned = result.is_error !== true && JSON.stringify(result.content).includes(marker)
          if (!resultReturned) failure = 'Claude returned a Studio tool result without the local marker.'
          return response(
            resultReturned ? 'The native Studio probe passed.' : 'The native Studio probe returned no marker.',
          )
        }

        if (!toolNames.includes(toolName)) {
          failure = 'Claude did not declare the scoped Studio MCP tool in the Messages request.'
          return response('The native Studio tool was unavailable.')
        }
        if (toolWasDeclared) {
          failure = 'Claude made a second request without returning the previous tool result.'
          return response('Claude returned no Studio tool result.')
        }
        toolWasDeclared = true
        return messagesResponse(
          body,
          { type: 'tool_use', id: TOOL_USE_ID, name: toolName, input: { directory: fixture } },
          'tool_use',
        )
      },
    })

    const claude = Bun.spawn(
      [
        'claude',
        '--print',
        'Run the authorized, read-only Studio manifest probe.',
        '--model',
        API_MODEL,
        '--output-format',
        'json',
        '--no-session-persistence',
        '--no-chrome',
        '--permission-mode',
        'dontAsk',
        '--permission-prompts',
        'none',
        '--tools',
        '',
        '--allowedTools',
        toolName,
      ],
      {
        cwd: project,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          CLAUDE_CONFIG_DIR: profile,
          ANTHROPIC_API_KEY: 'facet-studio-loopback-test',
          ANTHROPIC_BASE_URL: server.url.origin,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          ENABLE_TOOL_SEARCH: 'false',
          MCP_CONNECTION_NONBLOCKING: '0',
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const timeout = setTimeout(() => claude.kill('SIGKILL'), 30_000)
    const [status, stdout, stderr] = await Promise.all([
      claude.exited,
      new Response(claude.stdout).text(),
      new Response(claude.stderr).text(),
    ]).finally(() => clearTimeout(timeout))
    assert.equal(status, 0, `Claude probe exited ${status}: ${stderr || stdout}`)
    assert(
      resultReturned,
      `${failure ?? 'Claude did not complete the Studio MCP probe.'} Observed MCP tools: ${[...reportedMcp].join(', ')}`,
    )
    return { toolName, marker, messages, observedMcpTools: reportedMcp.size }
  } finally {
    server?.stop(true)
    if (fixture !== undefined) await rm(fixture, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [project, profile, name] = process.argv.slice(2)
  assert(
    project && profile && name,
    'Usage: bun scripts/plugin-facets/claude-probe.mjs <scratch project> <scratch Claude config> <native Studio name>',
  )
  console.log(JSON.stringify(await verifyClaudeStudio(project, profile, name), null, 2))
}
