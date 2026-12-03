import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const slugPattern = /^[a-z0-9][a-z0-9-]*$/
const branchPattern = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/
const shellPathPattern = /^\/[A-Za-z0-9/_.-]+$/

function exec(command, args, options) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim()
}

function subprocess(command, args, cwd, input, env) {
  return new Promise((complete, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let output = ''
    let errors = ''
    child.stdout.setEncoding('utf8').on('data', (part) => {
      output += part
    })
    child.stderr.setEncoding('utf8').on('data', (part) => {
      errors += part
    })
    child.once('error', reject)
    child.once('close', (status) => {
      if (status === 0) complete(output)
      else
        reject(
          new Error(`Worker process exited with ${status}: ${errors.split('\n').find(Boolean) || 'no diagnostic'}`),
        )
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

async function resolvePath(path) {
  try {
    return await realpath(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return join(await realpath(dirname(path)), basename(path))
  }
}

// Named per-invocation Codex permission profile for one worker, passed as argv (no shell). It replaces the
// fixed workspace-write sandbox, which cannot write the Git common directory of a linked checkout.
// The base is one explicit read-only root: system libraries, the OpenSSL config, tools, the codex install and
// Git config are all readable through it, so no per-platform or symlink-hop read discovery is needed. Writes are
// limited to the narrow data roots listed below.
export async function codexPermissionArgs({ repo, worktreeRoot, scratch, pluginRoot, env = process.env }) {
  for (const path of [repo, scratch, pluginRoot]) {
    if (!isAbsolute(path)) throw new Error(`Permission profile path must be absolute: ${path}`)
  }
  const commonDir = await realpath(resolve(repo, exec('git', ['-C', repo, 'rev-parse', '--git-common-dir'])))
  const write = new Set([repo, commonDir, scratch])
  if (worktreeRoot) write.add(await resolvePath(resolve(repo, worktreeRoot)))
  const sock = env.SSH_AUTH_SOCK
  let network = ''
  if (sock) {
    if (!isAbsolute(sock) || !(await stat(sock).catch(() => null))?.isSocket()) {
      throw new Error('SSH_AUTH_SOCK must name an existing local socket')
    }
    // Proxy mode with no allowed domains: only this exact Unix socket is reachable.
    network = `{enabled=true,mode="limited",unix_sockets={${JSON.stringify(sock)}="allow"}}`
  }
  // The read-only base also reaches the Codex home, which holds the private auth store: deny the default and the
  // effective (CODEX_HOME, relative to the worker cwd = repo) auth files, plus their canonical aliases.
  const authFiles = []
  if (env.HOME) authFiles.push(join(env.HOME, '.codex', 'auth.json'))
  if (env.CODEX_HOME) authFiles.push(join(resolve(repo, env.CODEX_HOME), 'auth.json'))
  const hiddenPaths = new Set()
  for (const file of authFiles) {
    hiddenPaths.add(file)
    hiddenPaths.add(await resolvePath(file).catch(() => file))
  }
  const hidden = [...hiddenPaths].map((path) => `${JSON.stringify(path)}="none"`)
  const entries = ['"/"="read"', ...hidden, ...[...write].map((path) => `${JSON.stringify(path)}="write"`)]
  const name = 'brigade_worker'
  return [
    '-c',
    `default_permissions=${JSON.stringify(name)}`,
    '-c',
    `permissions.${name}.filesystem={${entries.join(',')}}`,
    // features.network_proxy=true is load-bearing: without it the named profile enables command networking but
    // does not enforce the empty domain allowlist or the socket allowlist. Added only with a signer grant.
    ...(network ? ['-c', 'features.network_proxy=true', '-c', `permissions.${name}.network=${network}`] : []),
    '-c',
    `shell_environment_policy.set={TMPDIR=${JSON.stringify(join(scratch, 'tmp'))},TMPPREFIX=${JSON.stringify(join(scratch, 'tmp', 'zsh-'))}}`,
  ]
}

function strictSchema(schema) {
  if (schema.enum && !schema.type) return { type: 'string', ...schema }
  if (schema.type === 'array') return { ...schema, items: strictSchema(schema.items) }
  if (schema.type !== 'object') return schema
  const entries = Object.entries(schema.properties)
  return {
    ...schema,
    required: entries.map(([key]) => key),
    additionalProperties: false,
    properties: Object.fromEntries(
      entries.map(([key, property]) => {
        const spec = strictSchema(property)
        return [key, schema.required.includes(key) ? spec : { anyOf: [spec, { type: 'null' }] }]
      }),
    ),
  }
}

function cleanResult(spec, value) {
  if (spec.enum && !spec.enum.includes(value)) throw new Error('Worker returned an unknown enum value')
  if (spec.type === 'array') {
    if (!Array.isArray(value)) throw new Error('Expected an array from the worker')
    return value.map((item) => cleanResult(spec.items, item))
  }
  if (spec.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Expected an object from the worker')
    const result = {}
    for (const [key, member] of Object.entries(spec.properties)) {
      if (value[key] == null && !spec.required.includes(key)) continue
      result[key] = cleanResult(member, value[key])
    }
    return result
  }
  if (spec.type === 'integer' ? !Number.isInteger(value) : spec.type && typeof value !== spec.type) {
    throw new Error(`Expected ${spec.type} from worker`)
  }
  return value
}

function packetText(text, slug) {
  const lines = text.split('\n')
  const headings = []
  let fence = ''
  for (const [index, line] of lines.entries()) {
    const delimiter = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (delimiter && (!fence || (delimiter[0] === fence[0] && delimiter.length >= fence.length))) {
      fence = fence ? '' : delimiter
    } else if (!fence && /^##\s/.test(line)) headings.push(index)
  }
  const starts = headings.filter((index) => lines[index].trim() === `## Packet: ${slug}`)
  if (starts.length !== 1) throw new Error(`Expected one packet for ${slug}`)
  return lines
    .slice(
      starts[0],
      headings.find((index) => index > starts[0]),
    )
    .join('\n')
}

function lastSequence(text) {
  const events = text
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  for (const [index, event] of events.entries()) {
    if (event.seq !== index + 1) throw new Error('Existing event sequence is not contiguous')
  }
  return events.at(-1)?.seq ?? 0
}

function withCheckpoint(text, item, workerModels, inputModels) {
  const lines = text.split('\n')
  const end = lines.indexOf('---', 1)
  const prefix = new RegExp(`^(\\s+)- (\\{\\s*)?slug:\\s*["']?${item.slug}["']?(?=[\\s,}]|$)`)
  const slots = lines.slice(1, end).flatMap((line, index) => (prefix.test(line) ? [index + 1] : []))
  if (slots.length !== 1) throw new Error(`Cannot safely update the plan row for ${item.slug}`)
  const index = slots[0]
  const row = lines[index]
  const attempts = item.attempts.map((attempt, attemptIndex) => {
    const record = {
      model:
        workerModels[attempt.agentType] ?? inputModels?.[attempt.agentType] ?? inputModels?.cook ?? 'scripted-provider',
      trigger: ['initial', 'fail-retry'][attemptIndex] ?? 'escalation',
      result: attempt.result,
    }
    if (attempt.cause) record.cause = attempt.cause
    return record
  })
  if (attempts.length === 0) throw new Error(`Landable item lacks an attempt: ${item.slug}`)
  const attemptRows = attempts
    .map((record) => {
      const entries = Object.entries(record).map(([key, value]) => {
        if (!/^[A-Za-z0-9._:/-]+$/.test(value)) throw new Error('Attempt field needs manual reconciliation')
        return `${key}: ${value}`
      })
      return `{ ${entries.join(', ')} }`
    })
    .join(', ')
  const range = item.landedRange ?? 'null'
  if (prefix.exec(row)[2]) {
    if (!row.trimEnd().endsWith('}')) throw new Error('Multi-line flow mappings require manual reconciliation')
    const original = row.trimEnd().slice(0, -1)
    if (/\battempts:\s*(?!\[\])/.test(original) && !original.includes('attempts: []')) {
      throw new Error(`Unexpected attempts form for ${item.slug}`)
    }
    const base = original.replace(/,\s*attempts:\s*\[\]/, '').replace(/,\s*landed(?:Range|_range):\s*null/, '')
    lines[index] = `${base.trimEnd()}, attempts: [${attemptRows}], landedRange: ${range} }`
  } else {
    const padding = prefix.exec(row)[1]
    let after = index + 1
    const owned = new RegExp(`^${padding}  \\S`)
    while (after < end && owned.test(lines[after])) after++
    const block = lines.slice(index + 1, after)
    if (block.some((line) => /^\s+attempts:/.test(line) && !/^\s+attempts:\s*\[\]\s*$/.test(line))) {
      throw new Error(`Unexpected attempts form for ${item.slug}`)
    }
    const base = block.filter((line) => !/^\s+(attempts:\s*\[\]|landed(?:Range|_range):\s*null)\s*$/.test(line))
    lines.splice(
      index + 1,
      block.length,
      ...base,
      `${padding}  attempts: [${attemptRows}]`,
      `${padding}  landedRange: ${range}`,
    )
  }
  return lines.join('\n')
}

export async function executeCheckpoint(input, agentDriver) {
  if (input.approved !== true) throw new Error('An explicit approved checkpoint is required')
  if (typeof input.dish !== 'string' || !slugPattern.test(input.dish)) throw new Error('Invalid dish slug')
  if (!Array.isArray(input.wave) || input.wave.length === 0 || new Set(input.wave).size !== input.wave.length) {
    throw new Error('Name a finite wave of distinct approved item slugs')
  }

  const repo = await realpath(input.repoRoot)
  if (!shellPathPattern.test(repo))
    throw new Error('The upstream execute workflow requires shell-safe workspace paths in this bridge')
  if ((await realpath(exec('git', ['-C', repo, 'rev-parse', '--show-toplevel']))) !== repo) {
    throw new Error('repoRoot must name the canonical checkout')
  }
  if (exec('git', ['-C', repo, 'status', '--porcelain', '--untracked-files=normal'])) {
    throw new Error('The canonical checkout contains uncommitted changes')
  }
  const dish = join(repo, '.brigade', 'dishes', input.dish)
  if ((await realpath(dish)) !== dish) throw new Error('Dish path may not traverse a symlink')
  const helper = (name) => join(root, 'scripts', `brigade-${name}`)
  const env = {
    ...process.env,
    BRIGADE_PROJECT_DIR: repo,
    BRIGADE_PLUGIN_ROOT: root,
    CLAUDE_PROJECT_DIR: repo,
    CLAUDE_PLUGIN_ROOT: root,
  }
  const run = (name, ...args) => exec(helper(name), args, { cwd: repo, env })
  const optionFile = join(dish, 'PLAN.md')
  const { parsePlan } = await import('../scripts/lib/plan.mjs')
  const coord = (...args) => JSON.parse(run('coord', ...args))
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'brigade-codex-worker-')))
  let lease
  try {
    lease = coord('acquire', input.dish, 'codex')
    const text = await readFile(optionFile, 'utf8')
    const plan = parsePlan(text)
    const deliveryBranch = plan.frontmatter.delivery_branch
    if (plan.errors.length || plan.frontmatter.dish !== input.dish || !branchPattern.test(deliveryBranch ?? '')) {
      throw new Error('PLAN.md is invalid or belongs to a different dish')
    }
    const deliverySlug = deliveryBranch.split('/').at(-1)
    if (!slugPattern.test(deliverySlug)) throw new Error('Unsupported delivery branch slug')
    const validated = JSON.parse(run('validate', '--json', optionFile))
    if (!validated.ok || validated.checked !== 1) throw new Error('The shared validator rejected PLAN.md')
    const station = plan.frontmatter.station || 'code'
    const resolveConfig = (command, id) => JSON.parse(run('config', command, '--json', '--station', id))
    const overrides = resolveConfig('resolve', station)
    const promptOverrides = resolveConfig('prompts', station)
    const worktreeRoot = run('config', 'get', 'worktreeRoot')
    if (!shellPathPattern.test(worktreeRoot)) throw new Error('The workflow requires a shell-safe worktree root')
    if (!shellPathPattern.test(root)) throw new Error('The workflow requires a shell-safe installed plugin path')
    overrides.config.worktreeRoot = worktreeRoot
    const stations = {}
    const refs = (ref) => exec('git', ['-C', repo, 'rev-parse', '--verify', ref])
    refs(`refs/heads/${deliveryBranch}`)

    const known = new Map(plan.items.map((item) => [item.slug, item]))
    const selected = new Set(input.wave)
    for (const key of selected) {
      const item = known.get(key)
      if (item?.status !== 'todo') throw new Error(`Only todo items can start a new wave: ${key}`)
      if (item.attempts.length !== 0) throw new Error(`Reconcile existing attempts before resuming ${key}`)
      for (const dependency of item.depends_on) {
        if (!selected.has(dependency) && known.get(dependency)?.status !== 'done') {
          throw new Error(`Unmet dependency for ${key}: ${dependency}`)
        }
      }
      try {
        refs(`refs/heads/wip/${deliverySlug}/${key}`)
      } catch (error) {
        if (error.status !== 128) throw error
        continue
      }
      throw new Error(`Existing item ref requires reconciliation before dispatch: ${key}`)
    }

    const beforeArtifacts = new Map()
    const completedFiles = (slug) => ['cook', 'verdict'].map((type) => join(dish, 'reports', `${slug}-${type}.md`))
    async function verifyCompleted(item) {
      const files = completedFiles(item.slug)
      const validation = JSON.parse(run('validate', '--json', ...files))
      if (
        !validation.ok ||
        validation.checked !== 2 ||
        validation.results.some((result) => result.warnings.length > 0)
      ) {
        throw new Error(`Invalid completion artifacts for ${item.slug}`)
      }
      const [report, verdict] = await Promise.all(files.map((file) => readFile(file, 'utf8')))
      const verdictFrontmatter = verdict.split(/^---$/m)[1] ?? ''
      if (
        !/^verdict: PASS\s*$/m.test(verdictFrontmatter) &&
        !(/^verdict: FAIL\s*$/m.test(verdictFrontmatter) && /^trivial_only: true\s*$/m.test(verdictFrontmatter))
      )
        throw new Error(`No landable verdict for ${item.slug}`)
      return [report, verdict]
    }
    const items = []
    for (const item of plan.items) {
      if (item.status === 'done') {
        if (item.attempts.length === 0) throw new Error(`Completed item lacks attempts: ${item.slug}`)
        beforeArtifacts.set(item.slug, await verifyCompleted(item))
        const range = item.raw.landedRange || item.raw.landed_range
        if (range && range !== 'null') {
          const tip = range.split('..').at(-1)
          if (!/^[0-9a-f]{7,64}$/.test(tip)) throw new Error(`Invalid landed range for ${item.slug}`)
          exec('git', ['-C', repo, 'merge-base', '--is-ancestor', tip, deliveryBranch])
        }
      }
      if (!selected.has(item.slug) && item.status !== 'done') continue
      const itemStation = item.raw.station || station
      if (itemStation !== station && !Object.hasOwn(stations, itemStation)) {
        stations[itemStation] = {
          ...resolveConfig('resolve', itemStation),
          prompts: resolveConfig('prompts', itemStation),
        }
      }
      items.push({
        slug: item.slug,
        status: item.status,
        dependsOn: item.depends_on,
        heavy: item.heavy,
        kind: item.kind,
        station: itemStation,
        packet: packetText(text, item.slug),
      })
    }
    const events = await readFile(join(dish, 'events.jsonl'), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    const finalWave = plan.items.every((item) => item.status === 'done' || selected.has(item.slug))
    const args = {
      repoRoot: repo,
      dishDir: dish,
      deliveryBranch,
      deliverySlug,
      now: new Date().toISOString(),
      tier: plan.frontmatter.tier,
      station,
      stations,
      overrides,
      promptOverrides,
      writing: resolveConfig('writing', station),
      gate: overrides.config.gate,
      validator: helper('validate'),
      eventLog: true,
      eventSeq: lastSequence(events),
      busser: finalWave && input.busser === true,
      items,
    }
    const workerModels = Object.create(null)
    let taskNumber = 0
    const agent = async (prompt, options) => {
      const label = options.label
      if (!options.schema) throw new Error(`Missing structured role contract: ${label}`)
      if (agentDriver) {
        const output = await subprocess(agentDriver, [], repo, JSON.stringify({ prompt, options, args }), env)
        return cleanResult(options.schema, JSON.parse(output))
      }
      const role = label.split(':')[0]
      const model = input.models?.[options.agentType] ?? input.models?.[role]
      if (typeof model !== 'string' || !model) throw new Error(`Set a Codex model for ${options.agentType} (${role})`)
      const schema = join(scratch, `${++taskNumber}.schema.json`)
      const result = join(scratch, `${taskNumber}.result.json`)
      await writeFile(schema, JSON.stringify(strictSchema(options.schema)))
      const workerArgs = [
        'exec',
        '--ephemeral',
        '--ignore-user-config',
        ...(await codexPermissionArgs({ repo, worktreeRoot, scratch, pluginRoot: root, env })),
        '--cd',
        repo,
        '--model',
        model,
        '--json',
        '--output-schema',
        schema,
        '--output-last-message',
        result,
        '-',
      ]
      await mkdir(join(scratch, 'tmp'), { recursive: true })
      await subprocess('codex', workerArgs, repo, prompt, {
        ...env,
        TMPDIR: join(scratch, 'tmp'),
        TMPPREFIX: join(scratch, 'tmp', 'zsh-'),
      })
      if (label.startsWith('cook:')) workerModels[options.agentType] = model
      return cleanResult(options.schema, JSON.parse(await readFile(result, 'utf8')))
    }

    const program = (await readFile(join(root, 'workflows', 'brigade-execute.js'), 'utf8')).replace(
      'export const meta',
      'const meta',
    )
    const workflow = new Function('args', 'phase', 'log', 'agent', 'parallel', program)
    const result = await workflow(
      args,
      () => {},
      (line) => process.stderr.write(`${line}\n`),
      agent,
      (tasks) => Promise.all(tasks.map((task) => task())),
    )

    const persisted = await readFile(optionFile, 'utf8')
    const checkpoint = parsePlan(persisted)
    let nextPlan = persisted
    for (const item of result.items) {
      if (item.status === 'skipped') {
        const after = await verifyCompleted(item)
        if (JSON.stringify(after) !== JSON.stringify(beforeArtifacts.get(item.slug))) {
          throw new Error(`An already landed item's artifacts changed: ${item.slug}`)
        }
      } else if (item.status === 'done') {
        await verifyCompleted(item)
        if (checkpoint.items.find((current) => current.slug === item.slug)?.status !== 'done') {
          throw new Error(
            `Steward did not persist completion of ${item.slug}. Reconcile the retained evidence before retrying.`,
          )
        }
        if (checkpoint.items.find((current) => current.slug === item.slug)?.attempts.length === 0) {
          nextPlan = withCheckpoint(nextPlan, item, workerModels, input.models)
        }
        if (item.landedRange) {
          const tip = item.landedRange.split('..').at(-1)
          if (!/^[0-9a-f]{7,64}$/.test(tip)) throw new Error(`Invalid returned range for ${item.slug}`)
          exec('git', ['-C', repo, 'merge-base', '--is-ancestor', tip, deliveryBranch])
        }
      }
    }
    if (nextPlan !== persisted) {
      const candidate = join(dish, `.PLAN-${process.pid}.md`)
      await writeFile(candidate, nextPlan, { flag: 'wx' })
      try {
        const verified = JSON.parse(run('validate', '--json', candidate))
        if (!verified.ok || verified.checked !== 1) throw new Error('Cannot persist invalid completion records')
        if ((await readFile(optionFile, 'utf8')) !== persisted)
          throw new Error('The plan changed during reconciliation')
        await rename(candidate, optionFile)
      } finally {
        await rm(candidate, { force: true })
      }
    }
    return { ...result, workerModels }
  } finally {
    try {
      if (lease) coord('release', input.dish, lease.owner)
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'agent-driver': { type: 'string' },
    },
  })
  if (positionals[0] !== 'execute' || positionals.length !== 2) {
    throw new Error('Usage: node workflow.mjs execute <approved-input.json> [--agent-driver <fixture executable>]')
  }
  const input = JSON.parse(await readFile(positionals[1], 'utf8'))
  const driver = values['agent-driver'] ? await realpath(values['agent-driver']) : undefined
  const ledger = await executeCheckpoint(input, driver)
  console.log(JSON.stringify(ledger, null, 2))
  if (ledger.stoppedEarly || ledger.items.some((item) => !['done', 'skipped'].includes(item.status))) {
    process.exitCode = 1
  }
}
