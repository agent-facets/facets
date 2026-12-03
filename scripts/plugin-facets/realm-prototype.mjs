import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { writeFacetPlugin } from './studio.mjs'

const shinarRevision = 'f59b790010fa8896cac1b8ad2f09a6defe687758'
const realmName = 'trail-status'
const version = '1.0.0'
const realmZip = 'trail-status-wasm.zip'
const realmDigest = '8e8d55afa8684d1828c9b9baba2c197ac0e13504ecd713dda21e9add0d563c6f'
const release = `https://github.com/embabel-worlds/realm-trail-status/releases/download/v${version}/${realmZip}`
const payloadPath = `realms/${realmZip}`
const testClass = 'TrailStatusOnTheWorkerTest'
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const { values } = parseArgs({
  options: {
    'shinar-source': { type: 'string' },
    bundle: { type: 'string' },
    'maven-repository': { type: 'string', default: join(homedir(), '.m2', 'repository') },
    help: { type: 'boolean' },
  },
})

if (values.help || !values['shinar-source']) {
  console.log(
    `Usage: bun scripts/plugin-facets/realm-prototype.mjs --shinar-source <Me checkout> [--bundle <release.zip>] [--maven-repository <offline cache>]
The source must contain Me commit ${shinarRevision} and prepared shinar/.shinar-cache/{javy,boomslang}.
Requires Bun dependencies, mise with Java 25 and Node 26.11.1, Maven, Git, and tar.`,
  )
  process.exit(values.help ? 0 : 2)
}

const source = resolve(values['shinar-source'])
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'facet-realm-prototype-')))
const project = join(scratch, 'project')
const profile = join(scratch, 'profile')
const isolated = {
  PATH: process.env.PATH,
  HOME: profile,
  XDG_CONFIG_HOME: join(profile, 'config'),
  XDG_CACHE_HOME: join(profile, 'cache'),
  XDG_DATA_HOME: join(profile, 'data'),
  FACET_DIR: join(profile, 'facets'),
  CLAUDE_CONFIG_DIR: join(profile, 'claude'),
  GIT_CONFIG_NOSYSTEM: '1',
}
mkdirSync(project)
mkdirSync(profile)
console.log(`Evidence directory ${scratch}`)

function run(command, args, { cwd = project, env = isolated, log = command, input } = {}) {
  const result = spawnSync(command, args, { cwd, env, input, maxBuffer: 16 * 1024 * 1024, timeout: 300_000 })
  const output = Buffer.concat([result.stdout ?? Buffer.alloc(0), result.stderr ?? Buffer.alloc(0)])
  writeFileSync(join(scratch, `${log}.log`), output)
  if (result.error) throw result.error
  assert.equal(result.status, 0, `${log} failed. See ${join(scratch, `${log}.log`)}`)
  return result.stdout
}

const facet = (args, options) => run('bun', [join(repository, 'packages/cli/src/index.ts'), ...args], options)
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const json = (path) => JSON.parse(readFileSync(path, 'utf8'))

const bytes = values.bundle
  ? readFileSync(resolve(values.bundle))
  : await fetch(release, { signal: AbortSignal.timeout(30_000) }).then(async (response) => {
      assert(response.ok, `Release download returned HTTP ${response.status}`)
      return Buffer.from(await response.arrayBuffer())
    })
assert.equal(sha256(bytes), realmDigest, 'Trail Status release SHA-256 mismatch')

const vendor = 'vendor/trail-status'
const facetDir = join(project, vendor)
const manifest = { name: realmName, version, description: 'Carry the published Trail Status Shinar realm ZIP.' }
await writeFacetPlugin(facetDir, manifest, [
  { path: '.claude-plugin/plugin.json', content: `${JSON.stringify(manifest, null, 2)}\n` },
  { path: payloadPath, content: bytes },
])

run('git', ['init', '-q'], { log: 'git-init' })
facet(['adapter', 'add', join(repository, 'packages/adapters/claude-code')], { log: 'facet-adapter' })
facet(['build'], { cwd: facetDir, log: 'facet-build' })
const artifact = join(facetDir, 'dist', `${realmName}-${version}.facet`)
const innerTar = run('tar', ['-xOf', artifact, 'archive.tar.gz'], { log: 'facet-archive' })
const archivePayload = run('tar', ['-xzOf', '-', `plugins/claude-code/${payloadPath}`], {
  input: innerTar,
  log: 'facet-archive-payload',
})
assert.deepEqual(archivePayload, bytes)

facet(['add', `./${vendor}`, '--accept-native-plugins'], { log: 'facet-add' })
const market = join(project, '.facets/native-plugins/claude-code')
const installed = json(join(market, '.claude-plugin/marketplace.json')).plugins.find(({ name }) => name === realmName)
assert.ok(installed, 'Facet install did not create the native marketplace entry')
const installedRoot = realpathSync(
  join(market, typeof installed.source === 'string' ? installed.source : installed.source.path),
)
const installedZip = join(installedRoot, payloadPath)
assert.deepEqual(readFileSync(installedZip), bytes)
console.log(`Facet archive and native market carry the exact release bytes, SHA-256 ${realmDigest}`)

const shinarTree = join(scratch, 'shinar-source.tar')
run('git', ['archive', '--output', shinarTree, shinarRevision, 'shinar'], { cwd: source, log: 'shinar-source' })
run('tar', ['-xf', shinarTree], { cwd: scratch, log: 'shinar-extract' })
const shinar = join(scratch, 'shinar')
// The published guest imports Python's typing library. Give its cold worker more
// wall time than the small fixture while retaining the install and dispatch assertions.
const testPath = join(shinar, `shinar-harness/src/test/java/com/embabel/shinar/harness/worker/${testClass}.java`)
const originalTest = readFileSync(testPath, 'utf8')
// The pinned test is the authority for the result: it dispatches trailstatus.lookup and compares the
// completed payload with the exact expectation below, so a passing run proves river-loop=open.
assert(
  originalTest.includes('{\\"trailId\\":\\"river-loop\\",\\"status\\":\\"open\\",\\"note\\":\\"Dry and clear.\\"}'),
  'The pinned Shinar test no longer expects river-loop=open',
)
const referenceSettings = 'DefaultHostSettings.of(HostPolicy.reference()),'
const referenceWallClock = 'reference.wallClock(), reference.cpuInstructions()'
assert(originalTest.includes(referenceSettings) && originalTest.includes(referenceWallClock))
writeFileSync(
  testPath,
  originalTest
    .replace(referenceWallClock, 'Duration.ofSeconds(120), reference.cpuInstructions()')
    .replace(referenceSettings, 'prototypeSettings(),')
    .replace(
      '    private ShinarHost host(RealmInstaller installer) {',
      `    private static com.embabel.shinar.contract.host.HostSettings prototypeSettings() {
        var policy = HostPolicy.reference();
        var limit = policy.ceiling();
        var deadline = Duration.ofSeconds(120);
        var ceiling = new ExecutionLimits(deadline, limit.cpuInstructions(), limit.memoryBytes(),
                limit.payloadBytes(), limit.outputBytes(), limit.hostCalls(), limit.logLines(),
                limit.moduleBytes(), limit.modelTokens());
        return DefaultHostSettings.of(new HostPolicy(ceiling, policy.preference(),
                policy.killSwitches(), policy.requiredContainment(), policy.egress()),
                com.embabel.shinar.contract.limit.AdmissionLimits.reference(), deadline);
    }

    private ShinarHost host(RealmInstaller installer) {`,
    ),
)
console.log('Shinar probe uses a 120-second worker deadline for the cold release guest.')
const cache = join(shinar, '.shinar-cache')
for (const asset of ['javy', 'boomslang']) {
  cpSync(join(source, 'shinar/.shinar-cache', asset), join(cache, asset), {
    mode: constants.COPYFILE_FICLONE,
    recursive: true,
  })
}
const tool = (name) =>
  run('mise', ['which', name], { cwd: source, env: process.env, log: `shinar-${name}` })
    .toString()
    .trim()
const java = tool('java')
const node = tool('node')
const shinarState = join(scratch, 'shinar-state')
mkdirSync(shinarState)
run(
  'mvn',
  [
    '-o',
    '-q',
    '-pl',
    'shinar-harness',
    '-am',
    `-Dmaven.repo.local=${resolve(values['maven-repository'])}`,
    `-Dtest=${testClass}#installedLookupRunsInAWorkerChild`,
    '-Dsurefire.failIfNoSpecifiedTests=false',
    '-Dshinar.requireBoomslang=true',
    `-Dshinar.trailStatusBundle=${installedZip}`,
    '-Djunit.jupiter.tempdir.cleanup.mode.default=NEVER',
    'test',
  ],
  {
    cwd: shinar,
    env: {
      ...isolated,
      PATH: [dirname(java), dirname(node), isolated.PATH].join(':'),
      JAVA_HOME: dirname(dirname(java)),
      JAVA_TOOL_OPTIONS: `-Djava.io.tmpdir=${shinarState} -Duser.home=${profile}`,
    },
    log: 'shinar-run',
  },
)
const report = join(shinar, `shinar-harness/target/surefire-reports/com.embabel.shinar.harness.worker.${testClass}.txt`)
assert.match(readFileSync(report, 'utf8'), /Tests run: 1, Failures: 0, Errors: 0, Skipped: 0/)
const stored = readdirSync(shinarState)
  .map((entry) => join(shinarState, entry, 'trail-status.zip'))
  .find(existsSync)
assert.ok(stored, 'Shinar did not retain the installed bundle in its own scratch state')
const storedDigest = sha256(readFileSync(stored))
// Shinar's installer writes its own bundle (its digest differs from the input release), so the pinned
// release digest is checked on the facet-installed input instead, both here and by the Shinar test itself.
assert.equal(sha256(readFileSync(installedZip)), realmDigest, 'The facet-installed ZIP is not the pinned release')
console.log(
  'Shinar installed and dispatched trailstatus.lookup on the Python worker. river-loop returned open and Dry and clear.',
)

facet(['remove', realmName], { log: 'facet-remove' })
assert.equal(existsSync(installedZip), false, 'Facet removal must remove the transported realm bytes')
assert.equal(sha256(readFileSync(stored)), storedDigest, 'Facet removal must leave the Shinar artifact intact')
console.log(`Facet removal left the separate Shinar install artifact intact at ${stored}`)
