import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { base as pinned } from './source.mjs'

const folder = dirname(fileURLToPath(import.meta.url))
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    history: { type: 'string' },
    revision: { type: 'string' },
    'no-op': { type: 'boolean' },
    'claude-plugin': { type: 'string' },
    'codex-plugin': { type: 'string' },
  },
})
if (
  positionals.length !== 1 ||
  !!values['claude-plugin'] !== !!values['codex-plugin'] ||
  !/^[0-9a-f]{40}$/.test(values.revision ?? '')
) {
  throw new Error(
    'Supply the Brigade candidate checkout, --revision <full 40-hex candidate SHA>, and either both installed plugin roots or neither.',
  )
}
const revision = values.revision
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

const gitIn = (dir, ...args) => run('git', ['-C', dir, ...args])
const packArgs = (src, rev, out) => [
  join(folder, 'package.mjs'),
  '--source',
  src,
  '--revision',
  rev,
  '--out',
  join(scratch, out),
]

// Negative controls: the packer must refuse every source that is not the exact clean candidate.
async function packagerRefusals() {
  const clone = join(scratch, 'refusal-source')
  run('git', ['clone', '-q', '--no-tags', '--', source, clone])
  gitIn(clone, 'checkout', '-q', '--detach', revision)
  const refuse = (name, pattern, src = clone, rev = revision) => {
    const result = spawnSync(process.execPath, packArgs(src, rev, `refused-${name}`), { encoding: 'utf8', env })
    assert.notEqual(result.status, 0, `${name} was accepted`)
    assert.match(result.stderr, pattern, name)
    assert.equal(existsSync(join(scratch, `refused-${name}`)), false, `${name} left output`)
  }
  refuse('missing-tag', /tag v0\.56\.2 is missing or does not resolve/)
  gitIn(clone, 'tag', pinned.tag, revision)
  refuse('moved-tag', /tag v0\.56\.2 is missing or does not resolve/)
  gitIn(clone, 'tag', '-f', pinned.tag, pinned.commit)
  const parent = gitIn(clone, 'rev-parse', `${revision}^`)
  refuse('wrong-head', /HEAD does not resolve to the requested candidate/, clone, parent)
  refuse('short-revision', /full 40-hex/, clone, revision.slice(0, 12))
  await writeFile(join(clone, 'README.md'), 'modified\n', { flag: 'a' })
  refuse('dirty', /modified tracked files/)
  gitIn(clone, 'checkout', '-q', '--', 'README.md')
  // Unpacked source: the same files without Git metadata.
  const unpacked = join(scratch, 'unpacked-source')
  await mkdir(unpacked)
  execFileSync('sh', ['-c', 'git -C "$1" archive HEAD | tar -x -C "$2"', 'sh', clone, unpacked], { env })
  refuse('unpacked', /not a Git checkout|top of its own Git checkout/, unpacked)
  // Stock v0.56.2 has no Busser items-only support.
  gitIn(clone, 'checkout', '-q', '--detach', pinned.commit)
  refuse('stock-base', /Stock Brigade v0\.56\.2 has no Busser items-only support/, clone, pinned.commit)
  // A commit that is not a descendant of the base, even with a matching HEAD.
  const orphan = gitIn(
    clone,
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=f@example.invalid',
    'commit-tree',
    '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
    '-m',
    'orphan',
  )
  gitIn(clone, 'checkout', '-q', '--detach', orphan)
  refuse('not-descendant', /not a descendant/, clone, orphan)
  // The removed option stays removed.
  const testCopy = spawnSync(process.execPath, [...packArgs(clone, revision, 'refused-test-copy'), '--test-copy'], {
    encoding: 'utf8',
    env,
  })
  assert.notEqual(testCopy.status, 0)
  assert.match(testCopy.stderr, /test-copy/)
  // A replacement object must not change the packaged bytes.
  gitIn(clone, 'checkout', '-q', '--detach', revision)
  const decoy = run('git', ['-C', clone, 'hash-object', '-w', '--stdin'], {
    input: 'decoy\n',
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  gitIn(clone, 'replace', gitIn(clone, 'rev-parse', `${revision}:scripts/brigade-busser`), decoy)
  run(process.execPath, packArgs(clone, revision, 'replaced'))
  const original = execFileSync('git', [
    '--no-replace-objects',
    '-C',
    source,
    'cat-file',
    'blob',
    `${revision}:scripts/brigade-busser`,
  ])
  assert.ok(original.equals(await readFile(join(scratch, 'replaced', 'plugins', 'codex', 'scripts', 'brigade-busser'))))
  await rm(clone, { recursive: true, force: true })
}

// Installed bytes and modes must equal the candidate's Git objects; only the Claude manifest differs.
async function assertCandidateBytes(directory, adapter) {
  const entries = execFileSync(
    'git',
    ['--no-replace-objects', '-C', source, 'ls-tree', '-r', '-z', '--full-tree', revision],
    { encoding: 'utf8' },
  )
    .split('\0')
    .filter(Boolean)
  let compared = 0
  for (const entry of entries) {
    const tab = entry.indexOf('\t')
    const [mode, , oid] = entry.slice(0, tab).split(' ')
    const path = entry.slice(tab + 1)
    const target = join(directory, path)
    if (!existsSync(target)) continue // not part of the packaged runtime set
    const expected = execFileSync('git', ['--no-replace-objects', '-C', source, 'cat-file', 'blob', oid], {
      maxBuffer: 1 << 28,
    })
    if (path === '.claude-plugin/plugin.json') {
      const upstream = JSON.parse(expected.toString('utf8'))
      delete upstream.experimental?.evals
      assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), upstream, `${adapter} manifest`)
    } else assert.ok(expected.equals(await readFile(target)), `${adapter} ${path} bytes differ from ${oid}`)
    assert.equal(Boolean((await stat(target)).mode & 0o111), mode === '100755', `${adapter} ${path} mode`)
    compared++
  }
  for (const path of ['scripts/brigade-busser', 'workflows/src/brigade-execute.js', 'workflows/brigade-execute.js']) {
    assert.ok(existsSync(join(directory, path)), `${adapter} lacks ${path}`)
  }
  assert.ok(compared > 100, `${adapter} compared only ${compared} files`)
}

try {
  if (!values['claude-plugin'])
    run(process.execPath, [join(folder, 'package.mjs'), '--source', source, '--revision', revision, '--out', built])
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
    assert.equal(provenance.version, metadata.version)
    assert.equal(provenance.candidate.revision, revision)
    assert.deepEqual(provenance.base, { tag: pinned.tag, commit: pinned.commit })
    for (const [path, record] of Object.entries(provenance.upstreamBlobs)) {
      const blob = execFileSync('git', ['--no-replace-objects', '-C', source, 'rev-parse', `${revision}:${path}`], {
        encoding: 'utf8',
      }).trim()
      assert.equal(record.gitBlob, blob)
      assert.equal(
        createHash('sha256')
          .update(await readFile(join(directory, path)))
          .digest('hex'),
        record.sha256,
      )
    }
    for (const [path, sha] of Object.entries(provenance.nativeSha256)) {
      assert.equal(
        createHash('sha256')
          .update(await readFile(join(directory, path)))
          .digest('hex'),
        sha,
        path,
      )
    }
    await assertCandidateBytes(directory, provenance.adapter)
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
  // No automatic cleanup ran before the final selected wave: the landed Alpha item is still there.
  const alphaBranch = 'wip/native-proof/alpha'
  const alphaTree = join(worktreeRoot, 'native-proof--alpha')
  if (!git('branch', '--list', alphaBranch)) {
    // The original steward already removed its item: add the same harmless landed Alpha remnant.
    git('worktree', 'add', '-q', '-b', alphaBranch, alphaTree, fixture.alpha.commit || base)
  }
  assert.ok(git('branch', '--list', alphaBranch))
  // A manual preview on the unfinished dish may propose the already landed Alpha item; it only previews.
  const unfinished = JSON.parse(cli(claude, 'busser', '--dish', 'local-proof', '--items-only', '--json'))
  assert.deepEqual(unfinished.dishes[0].would_remove.map((row) => [row.kind, row.branch]).sort(), [
    ['branch', alphaBranch],
    ['worktree', alphaBranch],
  ])
  assert.ok(git('branch', '--list', alphaBranch))
  const alphaPlanRow = (await readFile(planPath, 'utf8')).split('\n').find((line) => line.includes('slug: alpha'))
  const alphaReport = await readFile(join(reportDir, 'alpha-cook.md'), 'utf8')
  const alphaVerdict = await readFile(join(reportDir, 'alpha-verdict.md'), 'utf8')
  const input = join(scratch, 'approved-wave.json')
  const skill = await readFile(join(codex, 'skills', 'brigade-resume', 'SKILL.md'), 'utf8')
  assert.doesNotMatch(skill, /dishDir/)
  const template = /```json\n([\s\S]*?)\n```/.exec(skill)?.[1]
  assert.ok(template, 'installed brigade-resume skill carries a JSON input template')
  const substitutions = {
    '<repoRoot>': repo,
    '<dish-slug>': 'local-proof',
    '<remaining-item>': 'beta',
    '<codex-model>': 'scripted-provider',
  }
  const filled = JSON.parse(template, (_key, value) =>
    typeof value === 'string' ? (substitutions[value] ?? value) : value,
  )
  assert.deepEqual(
    { ...filled, models: undefined },
    { repoRoot: repo, dish: 'local-proof', approved: true, wave: ['beta'], busser: true, models: undefined },
  )
  assert.deepEqual(Object.keys(filled.models).sort(), [
    'busser',
    'commit',
    'cook',
    'events',
    'inspect',
    'probe',
    'steward-create',
    'steward-land',
  ])
  await writeFile(input, JSON.stringify(filled))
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
  const receipt = await readFile(join(reportDir, cleanup[0]), 'utf8')
  assert.match(receipt, /removed: .*refs\/heads\/wip\/native-proof\/beta/)
  assert.match(receipt, /removed: .*refs\/heads\/wip\/native-proof\/alpha/)
  // Alpha's durable evidence is untouched by the final cleanup.
  assert.ok(existsSync(join(reportDir, 'alpha-cook.md')))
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
