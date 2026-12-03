import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { verifyClaudeStudio } from './claude-probe.mjs'
import { verifyCodexPlugin, verifyCodexPluginAbsent } from './codex-probe.mjs'
import { stageProtocolFixture, verifyProtocolFixture } from './protocols.mjs'
import { stageFacetStudio, verifyFacetStudio } from './studio.mjs'

const scripts = dirname(fileURLToPath(import.meta.url))
const repository = resolve(scripts, '../..')
const { values } = parseArgs({
  options: {
    brigade: { type: 'string' },
    'brigade-history': { type: 'string' },
    'brigade-revision': { type: 'string' },
    studio: { type: 'string' },
  },
})

if (!values.brigade || !values.studio || !/^[0-9a-f]{40}$/.test(values['brigade-revision'] ?? '')) {
  console.error(
    'Usage: bun scripts/plugin-facets/e2e.mjs --brigade <candidate checkout> --brigade-revision <full candidate SHA> --studio <checkout or built plugin> [--brigade-history <full clone>]',
  )
  process.exit(2)
}

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'facet-native-e2e-')))
const project = join(scratch, 'project')
const vendor = join(project, 'vendor')
const env = {
  ...process.env,
  FACET_DIR: join(scratch, 'facet-home'),
  CLAUDE_CONFIG_DIR: join(scratch, 'claude-profile'),
}
mkdirSync(vendor, { recursive: true })
console.log(`Evidence directory ${scratch}`)

function run(
  command,
  args,
  { cwd = project, env: commandEnv = env, status = 0, log = command.split('/').at(-1), both = false } = {},
) {
  const result = spawnSync(command, args, { cwd, env: commandEnv, encoding: 'utf8', timeout: 120_000 })
  const output = (result.stdout ?? '') + (result.stderr ?? '')
  writeFileSync(join(scratch, `${log}.log`), output)
  if (result.error) throw result.error
  assert.equal(result.status, status, `${log} failed\n${output}`)
  return both ? output : result.stdout
}

// Terminal wrapping and box drawing must not decide whether a named result is present.
const flat = (text) =>
  text
    .replace(/[\u2500-\u259f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
const evidence = []
const note = (line) => {
  evidence.push(line)
  console.log(line)
}
const hostVersions = () => {
  const versions = {}
  for (const host of ['claude', 'codex']) {
    const probe = spawnSync(host, ['--version'], { env: process.env, encoding: 'utf8', timeout: 30_000 })
    if (probe.error || probe.status !== 0) {
      console.error(`The ${host} host binary is required and was not runnable: ${probe.error?.message ?? probe.stderr}`)
      process.exit(1)
    }
    versions[host] = probe.stdout.trim()
  }
  return versions
}
const hostsBefore = hostVersions()
note(`Host binaries before: claude ${hostsBefore.claude}; codex ${hostsBefore.codex}`)

const cli = join(repository, 'packages/cli/src/index.ts')
const facet = (args, options) => run('bun', [cli, ...args], options)
const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
const market = (adapter, root = project) => join(root, '.facets', 'native-plugins', adapter)
const manifestPath = (adapter, root = project) =>
  join(
    market(adapter, root),
    adapter === 'codex' ? '.agents/plugins/marketplace.json' : '.claude-plugin/marketplace.json',
  )
const installed = (adapter, name, root = project) => {
  const item = json(manifestPath(adapter, root)).plugins.find((candidate) => candidate.name === name)
  assert.ok(item, `${name} has no native marketplace entry in ${adapter}`)
  const source = typeof item.source === 'string' ? item.source : item.source.path
  return realpathSync(join(market(adapter, root), source))
}

run('git', ['init', '-q'], { log: 'git-init' })
for (const adapter of ['claude-code', 'codex']) {
  facet(['adapter', 'add', join(repository, 'packages', 'adapters', adapter)], { log: `adapter-${adapter}` })
}

const brigade = join(vendor, 'brigade')
const studio = join(vendor, 'studio')
const protocols = join(vendor, 'protocols')
run(
  'node',
  [
    join(scripts, 'brigade/package.mjs'),
    '--source',
    resolve(values.brigade),
    '--revision',
    values['brigade-revision'],
    '--out',
    brigade,
  ],
  {
    log: 'package-brigade',
  },
)
await stageFacetStudio(resolve(values.studio), studio)
await stageProtocolFixture(protocols)
const facetNames = [brigade, studio, protocols].map((path) => json(join(path, 'facet.json')).name)
const brigadeVersion = json(join(brigade, 'facet.json')).version
for (const [index, path] of [brigade, studio, protocols].entries()) {
  const output = facet(['build', '--verify'], { cwd: path, log: `verify-release-${facetNames[index]}` })
  assert.match(output, /facetVersion 0\.3/)
}

const sourceArgs = ['./vendor/brigade', './vendor/studio', './vendor/protocols']
// Negative control: no approval flag means no activation and no project state.
const refused = facet(['add', ...sourceArgs], { status: 1, log: 'activation-refused', both: true })
assert.match(flat(refused), /--accept-native-plugins/)
for (const absent of ['facets.json', 'facets.lock', '.facets', '.claude', '.codex']) {
  assert.equal(existsSync(join(project, absent)), false, `Refused activation created ${absent}`)
}
facet(['add', ...sourceArgs, '--accept-native-plugins'], { log: 'activation-authorized' })
const brigadeInfo = JSON.parse(facet(['info', 'brigade', '--json'], { log: 'info-brigade' }))
assert.equal(brigadeInfo.version, brigadeVersion)
assert.deepEqual(
  brigadeInfo.nativePlugins.map(({ adapter }) => adapter),
  ['claude-code', 'codex'],
)
const brigadeManifest = JSON.parse(
  facet(['cat', 'brigade', 'plugins/codex/plugin.json'], { log: 'cat-brigade-codex-manifest' }),
)
assert.equal(brigadeManifest.version, brigadeVersion)
const lockPath = join(project, 'facets.lock')
const lock = readFileSync(lockPath)

// Reproduce the shared dependency set without copying either host's local
// registrations, receipt, or cache to a checkout that has only Codex.
const codexOnlyProject = join(scratch, 'codex-only-project')
const codexOnlyEnv = {
  ...env,
  FACET_DIR: join(scratch, 'codex-only-facet-home'),
  CLAUDE_CONFIG_DIR: join(scratch, 'codex-only-claude-profile'),
}
mkdirSync(codexOnlyProject)
copyFileSync(join(project, 'facets.json'), join(codexOnlyProject, 'facets.json'))
copyFileSync(lockPath, join(codexOnlyProject, 'facets.lock'))
cpSync(vendor, join(codexOnlyProject, 'vendor'), { recursive: true })
const codexOnly = { cwd: codexOnlyProject, env: codexOnlyEnv }
run('git', ['init', '-q'], { ...codexOnly, log: 'codex-only-git-init' })
facet(['adapter', 'add', join(repository, 'packages', 'adapters', 'codex')], {
  ...codexOnly,
  log: 'codex-only-adapter',
})
const codexOnlyInstall = facet(['install', '--frozen-lockfile', '--accept-native-plugins'], {
  ...codexOnly,
  log: 'codex-only-frozen-install',
  both: true,
})
note('Codex-only reproduction: Brigade configured, Studio pending, lock bytes unchanged, no Claude writes')
assert.match(
  flat(codexOnlyInstall),
  new RegExp(`Native plugin for ${facetNames[1]}@\\S+ pending: claude-code is not selected`),
  'Studio must be reported pending, independent of line wrapping',
)
const codexOnlyBrigade = installed('codex', 'brigade', codexOnlyProject)
assert.equal(json(join(codexOnlyBrigade, 'plugin.json')).version, brigadeVersion)
assert.match(readFileSync(join(codexOnlyProject, '.codex', 'config.toml'), 'utf8'), /brigade@facets-/)
assert.deepEqual(readFileSync(join(codexOnlyProject, 'facets.lock')), lock)
assert.deepEqual(readFileSync(join(codexOnlyProject, 'facets.json')), readFileSync(join(project, 'facets.json')))
assert.equal(existsSync(join(codexOnlyProject, '.claude')), false)
assert.equal(existsSync(market('claude-code', codexOnlyProject)), false)
assert.equal(existsSync(codexOnlyEnv.CLAUDE_CONFIG_DIR), false)

const claudeBrigade = installed('claude-code', 'brigade')
const codexBrigade = installed('codex', 'brigade')
const helper = join(claudeBrigade, 'scripts', 'brigade-busser')
assert.ok(statSync(helper).mode & 0o111)
chmodSync(helper, 0o644)
facet(['install', '--frozen-lockfile'], { log: 'frozen-repair' })
assert.equal(statSync(helper).mode & 0o777, 0o755)
assert.deepEqual(readFileSync(lockPath), lock)
note('Frozen install repaired a tampered nonexecutable Brigade helper; lock bytes unchanged')

const claudeCatalog = json(manifestPath('claude-code'))
run('claude', ['plugin', 'marketplace', 'add', market('claude-code'), '--scope', 'local', '--json'], {
  log: 'claude-marketplace',
})
for (const item of claudeCatalog.plugins) {
  const qualified = `${item.name}@${claudeCatalog.name}`
  run('claude', ['plugin', 'install', qualified, '--scope', 'local', '--json'], { log: `claude-install-${item.name}` })
  assert.match(run('claude', ['plugin', 'details', qualified], { log: `claude-details-${item.name}` }), /Source:/)
}
const claudeInstalled = JSON.parse(run('claude', ['plugin', 'list', '--json'], { log: 'claude-installed' }))
assert.ok(
  claudeInstalled.some(
    (plugin) => plugin.id === `brigade@${claudeCatalog.name}` && plugin.version === brigadeVersion && plugin.enabled,
  ),
)
assert.match(run('claude', ['plugin', 'details', 'brigade'], { log: 'claude-brigade' }), /brigade-busser/)
run('node', [join(scripts, 'brigade/claude-workflow-probe.mjs'), '--plugin-dir', claudeBrigade], {
  log: 'claude-native-workflows',
})

const codex = await verifyCodexPlugin(project, { version: brigadeVersion })
writeFileSync(join(scratch, 'codex-runtime.json'), JSON.stringify(codex, null, 2))
note(`Codex native discovery and helper invocation: ${codex.pluginId} ${codex.version} on ${codex.codexVersion}`)
const smoke = run(
  'node',
  [
    join(scripts, 'brigade/e2e.mjs'),
    resolve(values.brigade),
    '--revision',
    values['brigade-revision'],
    '--history',
    resolve(values['brigade-history'] ?? values.brigade),
    '--claude-plugin',
    claudeBrigade,
    '--codex-plugin',
    codexBrigade,
  ],
  { log: 'brigade-resume' },
)
console.log(smoke.trim())
note(`Brigade resume (scripted workers, not a live cook): ${smoke.trim()}`)
const studioResult = await verifyFacetStudio(installed('claude-code', facetNames[1]))
writeFileSync(join(scratch, 'studio-runtime.json'), JSON.stringify(studioResult, null, 2))
const claudeStudio = await verifyClaudeStudio(project, env.CLAUDE_CONFIG_DIR, facetNames[1])
writeFileSync(join(scratch, 'studio-native-host.json'), JSON.stringify(claudeStudio, null, 2))
note(`Claude invoked ${claudeStudio.toolName} via loopback provider; read-only marker ${claudeStudio.marker}`)
const protocolRoot = installed('claude-code', facetNames[2])
const protocolResult = await verifyProtocolFixture(protocolRoot)
writeFileSync(join(scratch, 'protocol-runtime.json'), JSON.stringify(protocolResult, null, 2))
// Negative control: the same installed bytes with a tampered, nonexecutable launcher must fail the
// runtime check, and a frozen install must repair it from the verified archive.
const launcher = join(protocolRoot, 'bin/protocol-probe.mjs')
chmodSync(launcher, 0o644)
await assert.rejects(verifyProtocolFixture(protocolRoot), /executable mode/)
facet(['install', '--frozen-lockfile'], { log: 'frozen-repair-protocol' })
assert.equal(statSync(launcher).mode & 0o777, 0o755)
assert.deepEqual(readFileSync(lockPath), lock)
await verifyProtocolFixture(protocolRoot)
note('Negative control: tampered nonexecutable protocol launcher failed, then was repaired and passed')

const protocolFacetManifest = join(protocols, 'facet.json')
const protocolHostManifest = join(protocols, 'plugins/claude-code/.claude-plugin/plugin.json')
const previousProtocolPath = installed('claude-code', facetNames[2])
const newVersion = '1.0.1'
for (const path of [protocolFacetManifest, protocolHostManifest]) {
  writeFileSync(path, `${JSON.stringify({ ...json(path), version: newVersion }, null, 2)}\n`)
}
assert.match(flat(facet(['install'], { status: 1, log: 'update-refused', both: true })), /--accept-native-plugins/)
assert.equal(installed('claude-code', facetNames[2]), previousProtocolPath)
assert.deepEqual(readFileSync(lockPath), lock, 'A refused update must not touch the lock')
facet(['install', '--accept-native-plugins'], { log: 'update-authorized' })
const nextProtocolPath = installed('claude-code', facetNames[2])
assert.notEqual(nextProtocolPath, previousProtocolPath)
assert.equal(existsSync(join(previousProtocolPath, '.claude-plugin/plugin.json')), false)
const nativeUpdateId = `${facetNames[2]}@${claudeCatalog.name}`
const nativeUpdate = JSON.parse(
  run('claude', ['plugin', 'update', nativeUpdateId, '--scope', 'local', '--json'], { log: 'update-claude' }),
)
assert.equal(nativeUpdate.newVersion, newVersion)
await verifyProtocolFixture(nextProtocolPath)

renameSync(vendor, join(scratch, 'vendor-offline'))
const marker = join(project, '.brigade', 'operator-state')
mkdirSync(dirname(marker), { recursive: true })
writeFileSync(marker, 'keep')
facet(['remove', ...facetNames], { log: 'remove-offline' })
assert.equal(readFileSync(marker, 'utf8'), 'keep')
assert.equal(existsSync(join(claudeBrigade, '.claude-plugin/plugin.json')), false)
assert.equal(existsSync(join(codexBrigade, 'plugin.json')), false)
const after = JSON.parse(run('claude', ['plugin', 'list', '--json'], { log: 'claude-after-remove' }))
assert.ok(after.every((plugin) => !plugin.id.endsWith(`@${claudeCatalog.name}`) || !plugin.enabled))
const removed = await verifyCodexPluginAbsent(project)
writeFileSync(join(scratch, 'codex-after-remove.json'), JSON.stringify(removed, null, 2))
// Both host locations are clean after offline removal.
for (const adapter of ['claude-code', 'codex']) {
  // Removal may delete the generated catalog or leave it empty; either way no plugin remains.
  const left = existsSync(manifestPath(adapter)) ? (json(manifestPath(adapter)).plugins ?? []) : []
  assert.deepEqual(left, [], `${adapter} marketplace still lists plugins after removal`)
  for (const name of facetNames) {
    assert.equal(existsSync(join(market(adapter), 'packages', name)), false, `${adapter} still holds ${name} files`)
  }
}
const codexConfig = join(project, '.codex', 'config.toml')
if (existsSync(codexConfig)) assert.doesNotMatch(readFileSync(codexConfig, 'utf8'), /@facets-/)
const claudeSettings = join(project, '.claude', 'settings.local.json')
if (existsSync(claudeSettings)) {
  assert.doesNotMatch(readFileSync(claudeSettings, 'utf8'), /@facets-/)
}
const hostsAfter = hostVersions()
assert.deepEqual(hostsAfter, hostsBefore, 'A host binary changed during the run')
note(`Host binaries after: claude ${hostsAfter.claude}; codex ${hostsAfter.codex} (unchanged)`)
writeFileSync(
  join(scratch, 'EVIDENCE.md'),
  `# Installed native facet acceptance

Evidence directory: ${scratch}

${evidence.map((line) => `- ${line}`).join('\n')}

Boundary: Claude MCP and Codex discovery use real host binaries against a loopback model fixture.
The Brigade resume is a scripted-worker run over real signed Git history. None of this is an
authenticated live-provider cook or a native GUI rendering.

Files: *.log are retained command outputs; studio-native-host.json, studio-runtime.json,
protocol-runtime.json, codex-runtime.json and codex-after-remove.json are probe results.
`,
)
console.log(
  `Native install, mixed-harness reproduction, frozen repair, installed runtime checks, and offline removal passed. Evidence ${join(scratch, 'EVIDENCE.md')}`,
)
