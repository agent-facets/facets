import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const folder = dirname(fileURLToPath(import.meta.url))
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    history: { type: 'string' },
    'no-op': { type: 'boolean' },
    'claude-plugin': { type: 'string' },
    'codex-plugin': { type: 'string' },
  },
})
if (positionals.length !== 1 || !!values['claude-plugin'] !== !!values['codex-plugin']) {
  throw new Error('Supply the pinned Brigade checkout and either both installed plugin roots or neither.')
}
const source = await realpath(positionals[0])
const history = await realpath(values.history || source)
const fixture = values['no-op']
  ? { alpha: { files: ['README.md'] }, beta: { files: ['LICENSE'] } }
  : {
      base: 'fde7aa8fba7e587d6b475a8742a48ff3cf257b3f',
      alpha: {
        commit: '43588926b964a262b6eb7c45c5ca89a4d77086d5',
        files: ['scripts/lib/roadmap.mjs', 'test/scripts/roadmap-lib.test.mjs'],
      },
      beta: {
        commit: '7f0dd46e77ac953a77548b099cf0af559e931a0a',
        files: ['commands/roadmap.md', 'skills/roadmap/SKILL.md'],
      },
    }
const scratch = await realpath(await mkdtemp(join(tmpdir(), 'brigade-native-e2e-')))
const built = join(scratch, 'brigade')
const repo = join(scratch, 'repo')
const state = join(repo, '.brigade')
const dish = join(state, 'dishes', 'local-proof')
const reportDir = join(dish, 'reports')
const worktreeRoot = join(state, 'worktrees')
const planPath = join(dish, 'PLAN.md')
const driver = join(folder, 'worker-fixture.mjs')
const env = {
  ...process.env,
  BRIGADE_HOME: join(scratch, 'brigade-home'),
  BRIGADE_PROJECT_DIR: repo,
  CLAUDE_PROJECT_DIR: repo,
  BRIGADE_FIXTURE_COMMITS: JSON.stringify(fixture),
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env, ...options }).trim()
}

const git = (...args) => run('git', ['-C', repo, ...args])
const ref = (value) => git('rev-parse', '--verify', value)

function packet(slug) {
  const target = fixture[slug]
  const names = target.files.join(', ')
  return `## Packet: ${slug}

### Goal
Verify the pinned fixture for ${names}.

### Contracts you code against
Apply only the designated immutable revision, when present, and leave the item workspace clean.

### Current behavior (pasted anchors)
Git tracks the named files in the base.

### Steps
1. Explore: read the named files.
2. Implement: apply the designated revision or retain the existing contents in the no-op fixture.
3. Verify: git status --porcelain.

### Acceptance criteria
- [ ] The tracked files match the expected revision and the worktree is clean.

### Conventions
Preserve the original signed fixture objects.

### Out of scope
Everything else.
`
}

// E1 negative controls: the packer must refuse a wrong release and a modified tracked input.
async function packagerRefusals() {
  const clone = join(scratch, 'refusal-source')
  run('git', ['clone', '-q', '--no-tags', '--', source, clone])
  const pack = (out) =>
    spawnSync(process.execPath, [join(folder, 'package.mjs'), '--source', clone, '--out', join(scratch, out)], {
      encoding: 'utf8',
      env,
    })
  const inClone = (...args) => run('git', ['-C', clone, ...args])
  inClone('checkout', '-q', '--detach', 'HEAD')
  // A clone has no release tag, so the pinned tag check refuses it before anything is copied.
  const untagged = pack('refused-untagged')
  assert.notEqual(untagged.status, 0)
  assert.match(untagged.stderr, /does not resolve to the pinned commit|Needed a single revision/)
  inClone('tag', 'v0.56.2', 'HEAD')
  const base = inClone('rev-parse', 'HEAD')
  // A modified tracked release file.
  await writeFile(join(clone, 'README.md'), 'modified\n', { flag: 'a' })
  const modified = pack('refused-modified')
  assert.notEqual(modified.status, 0)
  assert.match(modified.stderr, /modified release files/)
  inClone('checkout', '-q', '--', 'README.md')
  // A different commit with the same manifest version.
  inClone(
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=f@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'other',
  )
  assert.notEqual(inClone('rev-parse', 'HEAD'), base)
  const wrongCommit = pack('refused-commit')
  assert.notEqual(wrongCommit.status, 0)
  assert.match(wrongCommit.stderr, /does not resolve to the pinned commit/)
  // A different release version.
  inClone('reset', '-q', '--hard', base)
  const manifestPath = join(clone, '.claude-plugin', 'plugin.json')
  const manifestText = await readFile(manifestPath, 'utf8')
  await writeFile(manifestPath, manifestText.replace('0.56.2', '0.56.1'))
  const wrongRelease = pack('refused-version')
  assert.notEqual(wrongRelease.status, 0)
  assert.match(wrongRelease.stderr, /Expected Brigade 0\.56\.2/)
  await rm(clone, { recursive: true, force: true })
}

try {
  if (!values['claude-plugin']) run(process.execPath, [join(folder, 'package.mjs'), '--source', source, '--out', built])
  if (!values['claude-plugin'] && !values['no-op']) await packagerRefusals()
  const claude = await realpath(values['claude-plugin'] || join(built, 'plugins', 'claude-code'))
  const codex = await realpath(values['codex-plugin'] || join(built, 'plugins', 'codex'))
  for (const [directory, manifest] of [
    [claude, '.claude-plugin/plugin.json'],
    [codex, 'plugin.json'],
  ]) {
    const metadata = JSON.parse(await readFile(join(directory, manifest), 'utf8'))
    assert.equal(metadata.name, 'brigade')
    assert.equal(metadata.version, '0.56.2')
    assert.equal(metadata.experimental?.evals, undefined)
    const provenance = JSON.parse(await readFile(join(directory, 'BRIGADE-PROVENANCE.json'), 'utf8'))
    assert.equal(provenance.version, '0.56.2')
    assert.equal(provenance.tag, 'v0.56.2')
    assert.equal(provenance.commit, '994e29458445392d38f85a6ecb8700bc3c40f548')
    assert.match(provenance.upstreamBusser, /rejects --items-only/)
    assert.notEqual(
      provenance.derivative.upstreamSha256['scripts/brigade-busser'],
      provenance.derivative.derivedSha256['scripts/brigade-busser'],
    )
    const busser = await readFile(join(directory, 'scripts', 'brigade-busser'))
    assert.equal(
      createHash('sha256').update(busser).digest('hex'),
      provenance.derivative.derivedSha256['scripts/brigade-busser'],
    )
    if (!values['claude-plugin']) {
      // Unmodified tagged bytes: the upstream digest must equal the tag's blob.
      const upstream = execFileSync('git', ['-C', source, 'show', 'HEAD:scripts/brigade-busser'])
      assert.equal(
        createHash('sha256').update(upstream).digest('hex'),
        provenance.derivative.upstreamSha256['scripts/brigade-busser'],
      )
    }
  }
  const cli = (plugin, name, ...args) => run(join(plugin, 'scripts', `brigade-${name}`), args, { cwd: repo })
  const coord = (plugin, ...args) => JSON.parse(cli(plugin, 'coord', ...args))

  // Reuse an immutable upstream Git object as the fixture base without creating unsigned commits.
  run('git', ['clone', '-q', '--no-tags', '--', history, repo])
  git('remote', 'remove', 'origin')
  if (fixture.base) {
    assert.equal(ref(`${fixture.alpha.commit}^`), fixture.base)
    assert.equal(ref(`${fixture.beta.commit}^`), fixture.alpha.commit)
    for (const state of [fixture.alpha, fixture.beta]) {
      assert.match(git('cat-file', '-p', state.commit), /^gpgsig /m)
      assert.deepEqual(git('diff', '--name-only', `${state.commit}^`, state.commit).split('\n'), state.files)
    }
    git('checkout', '-q', '--detach', fixture.base)
    git('checkout', '-q', '-B', 'main', fixture.base)
  } else git('branch', '-M', 'main')
  await mkdir(reportDir, { recursive: true })
  await mkdir(join(state, 'board'), { recursive: true })
  await writeFile(join(repo, '.git', 'info', 'exclude'), '.brigade/\n', { flag: 'a' })
  await writeFile(
    join(state, 'config.md'),
    `# Brigade config

## Source
- type: local
- board_dir: .brigade/board
- user: fixture

## Repo
- main_branch: main
- tier: two-star
- verification_gate: git status --porcelain
`,
  )
  await writeFile(join(state, 'config.local.json'), JSON.stringify({ gate: ['git status --porcelain'] }))
  await writeFile(join(state, 'board', 'proof.md'), '# Fixture board ticket\n\nKeep the checkout clean.\n')
  await mkdir(join(dish, 'scratch'))
  await writeFile(join(dish, 'scratch', 'note.txt'), 'This file must survive items-only cleanup.\n')
  await writeFile(
    planPath,
    `---
doc: plan
schema: 1
dish: local-proof
role: planner
model: scripted-provider
created: 2026-12-01T00:00:00Z
ticket: proof
ticket_url: null
delivery_branch: james/feat/native-proof
source: local
tier: two-star
station: code
items:
  - { slug: alpha, status: todo, depends_on: [], heavy: false, files: [${fixture.alpha.files.join(', ')}], attempts: [] }
  - { slug: beta, status: todo, depends_on: [alpha], heavy: false, files: [${fixture.beta.files.join(', ')}], attempts: [] }
---

## Dish
Resume the immutable sequence with exact preservation of previous evidence.

## Waves
Alpha, then beta.

${packet('alpha')}
${packet('beta')}
`,
  )
  cli(claude, 'validate', '--json', planPath)
  await mkdir(worktreeRoot, { recursive: true })
  git('worktree', 'add', '-q', '-b', 'james/feat/native-proof', join(worktreeRoot, 'native-proof'), 'main')
  const base = ref('main')
  const options = {
    repoRoot: repo,
    dishDir: dish,
    deliveryBranch: 'james/feat/native-proof',
    deliverySlug: 'native-proof',
    now: '2026-12-01T00:00:00Z',
    tier: 'two-star',
    station: 'code',
    stations: {},
    overrides: { config: { worktreeRoot } },
    gate: ['git status --porcelain'],
    maxParallel: 1,
    validator: join(claude, 'scripts', 'brigade-validate'),
    eventLog: true,
    busser: false,
    items: [{ slug: 'alpha', status: 'todo', dependsOn: [], heavy: false, packet: packet('alpha') }],
  }
  const script = (await readFile(join(claude, 'workflows', 'brigade-execute.js'), 'utf8')).replace(
    'export const meta',
    'const meta',
  )
  const invoke = new Function('args', 'phase', 'log', 'agent', 'parallel', script)
  let firstRange
  const lease = coord(claude, 'acquire', 'local-proof', 'claude')
  try {
    const contest = spawnSync(join(codex, 'scripts', 'brigade-coord'), ['acquire', 'local-proof', 'codex'], {
      cwd: repo,
      env,
      encoding: 'utf8',
    })
    assert.equal(contest.status, 3)
    assert.equal(JSON.parse(contest.stdout).runtime, 'claude')
    const first = await invoke(
      options,
      () => {},
      () => {},
      (prompt, opts) =>
        JSON.parse(
          run(driver, [], {
            cwd: repo,
            stdio: ['pipe', 'pipe', 'pipe'],
            input: JSON.stringify({ prompt, options: opts, args: options }),
          }),
        ),
      (tasks) => Promise.all(tasks.map((task) => task())),
    )
    assert.deepEqual(
      first.items.map((item) => item.status),
      ['done'],
      JSON.stringify(first),
    )
    firstRange = fixture.base ? `${base}..${fixture.alpha.commit}` : null
    assert.equal(first.items[0].landedRange, firstRange)
    assert.equal(ref('james/feat/native-proof'), fixture.alpha.commit || base)
    const saved = await readFile(planPath, 'utf8')
    const alpha = `slug: alpha, status: done, depends_on: [], heavy: false, files: [${fixture.alpha.files.join(', ')}], attempts: []`
    assert.ok(saved.includes(alpha))
    await writeFile(
      planPath,
      saved.replace(
        alpha,
        alpha.replace(
          'attempts: []',
          `attempts: [{ model: scripted-provider, trigger: initial, result: done }], landedRange: ${firstRange ?? 'null'}`,
        ),
      ),
    )
  } finally {
    coord(claude, 'release', 'local-proof', lease.owner)
  }
  const unfinished = JSON.parse(cli(claude, 'busser', '--dish', 'local-proof', '--items-only', '--json'))
  assert.equal(unfinished.dishes[0].finished, false)
  assert.deepEqual(unfinished.dishes[0].would_remove, [])
  const alphaPlanRow = (await readFile(planPath, 'utf8')).split('\n').find((line) => line.includes('slug: alpha'))
  const alphaReport = await readFile(join(reportDir, 'alpha-cook.md'), 'utf8')
  const alphaVerdict = await readFile(join(reportDir, 'alpha-verdict.md'), 'utf8')
  const input = join(scratch, 'approved-wave.json')
  await writeFile(
    input,
    JSON.stringify({ repoRoot: repo, dish: 'local-proof', approved: true, wave: ['beta'], busser: true }),
  )
  const bridge = join(codex, 'codex', 'workflow.mjs')
  const next = JSON.parse(run(process.execPath, [bridge, 'execute', input, '--agent-driver', driver]))
  assert.deepEqual(
    next.items.map((item) => [item.slug, item.status]),
    [
      ['alpha', 'skipped'],
      ['beta', 'done'],
    ],
  )
  assert.equal(next.items[1].landedRange, fixture.base ? `${fixture.alpha.commit}..${fixture.beta.commit}` : null)
  const nextPlan = await readFile(planPath, 'utf8')
  assert.equal(
    nextPlan.split('\n').find((line) => line.includes('slug: alpha')),
    alphaPlanRow,
  )
  assert.ok(nextPlan.includes(`landedRange: ${firstRange ?? 'null'}`))
  assert.equal(await readFile(join(reportDir, 'alpha-cook.md'), 'utf8'), alphaReport)
  assert.equal(await readFile(join(reportDir, 'alpha-verdict.md'), 'utf8'), alphaVerdict)
  const events = (await readFile(join(dish, 'events.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.deepEqual(
    events.map((event) => event.seq),
    [1, 2, 3, 4, 5, 6],
  )
  assert.deepEqual(
    events.filter((event) => event.event === 'dispatched').map((event) => event.item),
    ['alpha', 'beta'],
  )
  const cleanup = (await readdir(reportDir)).filter((name) => name.startsWith('cleanup-'))
  assert.equal(cleanup.length, 1)
  cli(codex, 'validate', '--json', join(reportDir, cleanup[0]))
  assert.match(await readFile(join(reportDir, cleanup[0]), 'utf8'), /removed: .*refs\/heads\/wip\/native-proof\/beta/)
  assert.doesNotMatch(git('worktree', 'list'), /native-proof--/)
  assert.equal(
    await readFile(join(dish, 'scratch', 'note.txt'), 'utf8'),
    'This file must survive items-only cleanup.\n',
  )
  assert.equal(ref('main'), base)
  assert.equal(ref('james/feat/native-proof'), fixture.beta.commit || base)
  assert.equal(git('rev-list', '--count', 'main..james/feat/native-proof'), fixture.base ? '2' : '0')
  assert.equal(coord(codex, 'status', 'local-proof').held, false)
  assert.throws(() => run(process.execPath, [bridge, 'execute', input, '--agent-driver', driver]), /Only todo items/)
  const gone = git('worktree', 'list')
  assert.doesNotMatch(gone, /native-proof--/)
  const dirtyWorktree = join(worktreeRoot, 'native-proof--alpha')
  git('worktree', 'add', '-q', '-b', 'wip/native-proof/alpha', dirtyWorktree, fixture.alpha.commit || base)
  await writeFile(planPath, nextPlan)
  const proposed = cli(codex, 'busser', '--dish', 'local-proof', '--items-only', '--json')
  const snapshot = join(scratch, 'cleanup-dry.json')
  await writeFile(snapshot, proposed)
  assert.equal(JSON.parse(proposed).dishes[0].would_remove.length, 2)
  const dirtyFile = join(dirtyWorktree, 'fixture-dirty-file')
  await writeFile(dirtyFile, 'Keep the changed item.')
  const recheck = JSON.parse(
    cli(codex, 'busser', '--dish', 'local-proof', '--items-only', '--json', '--apply', '--from', snapshot),
  )
  assert.deepEqual(recheck.dishes[0].removed, [])
  assert.equal(await readFile(dirtyFile, 'utf8'), 'Keep the changed item.')

  const deliveryBranch = 'james/feat/native-proof'
  git('merge', '--ff-only', deliveryBranch)
  const fullCleanup = JSON.parse(cli(codex, 'busser', '--dish', 'local-proof', '--json'))
  const itemsCleanup = JSON.parse(cli(codex, 'busser', '--dish', 'local-proof', '--items-only', '--json'))
  assert.deepEqual(
    fullCleanup.dishes[0].would_remove.filter((row) => row.branch === deliveryBranch).map((row) => row.kind),
    ['worktree', 'branch'],
  )
  assert.deepEqual(itemsCleanup.dishes[0].would_remove, [])
  console.log(
    JSON.stringify({
      proof:
        'scripted workers with real packaged workflows, Git, leases, artifacts, event continuation and items-only Busser',
      evidence: 'deterministic-scripted-worker',
      liveCookRecord: false,
      fixture: fixture.base ? 'signed fast-forward history' : 'no-op',
      releaseSource: values['claude-plugin'] ? 'provided installed plugin roots' : 'packager output',
      firstRange,
      secondRange: next.items[1].landedRange,
    }),
  )
} finally {
  if (process.env.BRIGADE_KEEP_E2E === '1') console.log(`Kept fixture at ${resolve(scratch)}`)
  else await rm(scratch, { recursive: true, force: true })
}
