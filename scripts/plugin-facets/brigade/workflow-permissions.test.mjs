// Contract for codexPermissionArgs(options) -> argv fragment for `codex exec`.
// R1: repo, scratch and pluginRoot must be absolute; SSH_AUTH_SOCK, when set, must name an existing socket.
// E1: write grants are exactly the repo, its resolved Git common directory (a linked checkout's .git is a file),
//     the scratch directory and the configured worktree root; the base is one explicit read-only root "/".
// E4: the Codex auth file under HOME is denied ("none") even though the read-only base reaches it.
// E5: the effective auth file under a custom CODEX_HOME (absolute, repo-relative, or a symlinked dir) is denied too.
// E2: the only network grant is the exact socket, in limited proxy mode; with no socket there is no network entry.
// E6: features.network_proxy=true is passed (once, before the network entry) iff a socket is granted; it makes the
//     empty domain allowlist and socket allowlist enforced.
// E3: values are TOML-quoted so spaces and quotes in absolute paths survive as single argv entries.
// I1: no sandbox flag, unrestricted mode, wildcard socket or home/temp-root grant is ever emitted.
// I2: the scripted agent-driver route stays ahead of the Codex launch.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexPermissionArgs } from './workflow.mjs'

let base
let repo
let linked
let scratch
let sock
let server
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' })

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'bw-perm-')))
  repo = join(base, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(
    repo,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'i',
  )
  linked = join(base, 'linked repo')
  git(repo, 'worktree', 'add', '-q', linked, '-b', 'other', 'main')
  scratch = join(base, 'scratch')
  mkdirSync(scratch)
  mkdirSync(join(base, 'sock dir'))
  sock = join(base, 'sock dir', 'agent.sock')
  server = createServer()
  await new Promise((done) => server.listen(sock, done))
})
afterAll(() => {
  server.close()
  rmSync(base, { recursive: true, force: true })
})

const options = (extra = {}) => ({
  repo,
  scratch,
  pluginRoot: join(base, 'plugin'),
  env: { PATH: '', SSH_AUTH_SOCK: sock },
  platform: 'linux',
  ...extra,
})
const profile = (args) => args[args.indexOf(args.find((a) => a.startsWith('permissions.brigade_worker.filesystem=')))]

test('E1 grants write to repo, common dir, scratch and worktree root only', async () => {
  const args = await codexPermissionArgs(options({ worktreeRoot: join(base, 'trees') }))
  expect(args[0]).toBe('-c')
  expect(args[1]).toBe('default_permissions="brigade_worker"')
  const fs = profile(args)
  const writes = [...fs.matchAll(/"([^"]+)"="write"/g)].map((m) => m[1]).sort()
  expect(writes).toEqual([repo, join(repo, '.git'), scratch, join(base, 'trees')].sort())
  expect(fs).toContain('"/"="read"')
  expect(fs).not.toContain('"/"="write"')
})

test('E1 resolves the common directory of a linked checkout, not its .git file', async () => {
  const args = await codexPermissionArgs(options({ repo: linked }))
  const writes = [...profile(args).matchAll(/"([^"]+)"="write"/g)].map((m) => m[1])
  expect(writes).toContain(join(repo, '.git'))
  expect(writes).not.toContain(join(linked, '.git'))
})

test('E4 denies the Codex auth file under HOME and grants no write under HOME', async () => {
  const args = await codexPermissionArgs(options({ env: { PATH: '', SSH_AUTH_SOCK: sock, HOME: base } }))
  const fs = profile(args)
  expect(fs).toContain(`"${join(base, '.codex', 'auth.json')}"="none"`)
  expect(fs).not.toContain(`"${base}"="write"`)
})

test('E5 denies auth under absolute, repo-relative and symlinked custom CODEX_HOME', async () => {
  const real = join(base, 'custom-home')
  mkdirSync(real)
  const alias = join(base, 'custom-alias')
  symlinkSync(real, alias)
  const run = async (CODEX_HOME) =>
    profile(await codexPermissionArgs(options({ env: { PATH: '', SSH_AUTH_SOCK: sock, HOME: base, CODEX_HOME } })))
  const abs = await run(real)
  expect(abs).toContain(`"${join(real, 'auth.json')}"="none"`)
  expect(abs).toContain(`"${join(base, '.codex', 'auth.json')}"="none"`)
  const rel = await run('codex-home')
  expect(rel).toContain(`"${join(repo, 'codex-home', 'auth.json')}"="none"`)
  const viaAlias = await run(alias)
  expect(viaAlias).toContain(`"${join(alias, 'auth.json')}"="none"`)
  expect(viaAlias).toContain(`"${join(real, 'auth.json')}"="none"`)
  expect(viaAlias).not.toContain(`"${base}"="none"`)
})

test('E2 and E3 permit only the exact socket and keep a path with spaces intact', async () => {
  const args = await codexPermissionArgs(options())
  const network = args.find((a) => a.startsWith('permissions.brigade_worker.network='))
  expect(network).toBe(
    `permissions.brigade_worker.network={enabled=true,mode="limited",unix_sockets={${JSON.stringify(sock)}="allow"}}`,
  )
  expect(network).toContain('sock dir')
  expect(network).not.toContain('domains')
})

test('E6 network_proxy feature is enabled exactly when a socket is granted, before the network entry', async () => {
  const args = await codexPermissionArgs(options())
  const f = args.indexOf('features.network_proxy=true')
  expect(f).toBeGreaterThan(0)
  expect(args[f - 1]).toBe('-c')
  expect(args.filter((a) => a === 'features.network_proxy=true')).toHaveLength(1)
  expect(f).toBeLessThan(args.findIndex((a) => a.startsWith('permissions.brigade_worker.network=')))
})

test('E6 without a socket the network_proxy feature is absent', async () => {
  const args = await codexPermissionArgs(options({ env: { PATH: '' } }))
  expect(args.some((a) => a.includes('network_proxy'))).toBe(false)
})

test('E2 without a signing socket there is no network entry', async () => {
  const args = await codexPermissionArgs(options({ env: { PATH: '' } }))
  expect(args.some((a) => a.includes('.network='))).toBe(false)
})

test('R1 rejects a missing socket and relative paths', async () => {
  await expect(
    codexPermissionArgs(options({ env: { PATH: '', SSH_AUTH_SOCK: join(base, 'none.sock') } })),
  ).rejects.toThrow('existing local socket')
  await expect(codexPermissionArgs(options({ env: { PATH: '', SSH_AUTH_SOCK: repo } }))).rejects.toThrow(
    'existing local socket',
  )
  await expect(codexPermissionArgs(options({ scratch: 'relative' }))).rejects.toThrow('absolute')
})

test('I1 never emits broad, unrestricted or home grants', async () => {
  const args = await codexPermissionArgs(options({ env: { PATH: '', SSH_AUTH_SOCK: sock, HOME: base } }))
  const all = args.join('\n')
  expect(all).not.toMatch(/--sandbox|danger|full-access|:root|\*|allow_all|dangerously/)
  expect(all).not.toMatch(new RegExp(`"${tmpdir()}"=`))
  expect(all).not.toContain(`"${base}"=`)
  expect(all.match(/="write"/g) ?? []).toHaveLength(3)
})

test('I2 the scripted driver route precedes the Codex launch and the legacy sandbox flag is gone', () => {
  const source = readFileSync(new URL('./workflow.mjs', import.meta.url), 'utf8')
  expect(source.indexOf('if (agentDriver)')).toBeGreaterThan(0)
  expect(source.indexOf('if (agentDriver)')).toBeLessThan(source.indexOf('await codexPermissionArgs({ repo'))
  expect(source).not.toContain("'workspace-write'")
  expect(source).toContain("'--ignore-user-config'")
})

test('E7 shell environment points TMPDIR and zsh TMPPREFIX into the private scratch tmp, worker env too', async () => {
  const args = await codexPermissionArgs(options())
  const policy = args.find((arg) => arg.startsWith('shell_environment_policy.set='))
  expect(policy).toContain(`TMPDIR=${JSON.stringify(join(scratch, 'tmp'))}`)
  expect(policy).toContain(`TMPPREFIX=${JSON.stringify(join(scratch, 'tmp', 'zsh-'))}`)
  const source = readFileSync(new URL('./workflow.mjs', import.meta.url), 'utf8')
  expect(source).toContain("TMPPREFIX: join(scratch, 'tmp', 'zsh-')")
})
