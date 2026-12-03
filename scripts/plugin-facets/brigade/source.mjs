import { execFileSync } from 'node:child_process'
import { realpath } from 'node:fs/promises'

// The one place that decides which upstream Brigade bytes may be packaged. Everything is read
// from the immutable Git objects of a caller-named revision, never from the checkout's files.
export const base = {
  version: '0.56.2',
  tag: 'v0.56.2',
  commit: '994e29458445392d38f85a6ecb8700bc3c40f548',
  url: 'https://github.com/jimador/brigade',
}
export const claudeManifestPath = '.claude-plugin/plugin.json'
export const included = [
  claudeManifestPath,
  'CONNECTORS.md',
  'LICENSE',
  'README.md',
  'agents',
  'commands',
  'config',
  'docs',
  'hooks',
  'monitors',
  'output-styles',
  'schemas',
  'scripts',
  'settings.json',
  'skills',
  'types',
  'workflows',
]
export const executeScripts = ['workflows/src/brigade-execute.js', 'workflows/brigade-execute.js']
export const busserPath = 'scripts/brigade-busser'

const fullRevision = /^[0-9a-f]{40}$/

const gitEnv = () => {
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1' }
  for (const name of Object.keys(env)) {
    if (
      /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE)$/.test(name)
    )
      delete env[name]
  }
  return env
}

export function git(source, args, options = {}) {
  return execFileSync('git', ['--no-replace-objects', '-C', source, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
    env: gitEnv(),
    ...options,
  })
}

const text = (source, args) => git(source, args, { encoding: 'utf8' }).trim()

function resolves(source, ref) {
  try {
    return text(source, ['rev-parse', '--verify', '--quiet', ref])
  } catch {
    return null
  }
}

// Returns { source, revision, files: [{ path, mode, oid }], read(path) -> Buffer }.
export async function selectUpstream(sourceInput, revision) {
  if (typeof revision !== 'string' || !fullRevision.test(revision)) {
    throw new Error('Supply the full 40-hex immutable upstream candidate revision with --revision')
  }
  const source = await realpath(sourceInput)
  let top
  try {
    top = await realpath(text(source, ['rev-parse', '--show-toplevel']))
  } catch {
    throw new Error('The Brigade source is not a Git checkout; an unpacked copy cannot be verified')
  }
  if (top !== source) throw new Error('The Brigade source must be the top of its own Git checkout')
  if (resolves(source, 'HEAD') !== revision) {
    throw new Error('Brigade HEAD does not resolve to the requested candidate revision')
  }
  if (revision === base.commit) {
    throw new Error(
      `Stock Brigade ${base.tag} has no Busser items-only support; supply a reviewed descendant candidate`,
    )
  }
  if (resolves(source, `refs/tags/${base.tag}^{commit}`) !== base.commit) {
    throw new Error(`Brigade tag ${base.tag} is missing or does not resolve to the known base commit ${base.commit}`)
  }
  try {
    git(source, ['merge-base', '--is-ancestor', base.commit, revision])
  } catch {
    throw new Error(`Brigade candidate is not a descendant of ${base.tag}`)
  }
  if (git(source, ['diff', 'HEAD', '--name-only', '-z']).length > 0) {
    throw new Error('The Brigade checkout has modified tracked files')
  }
  const listing = git(source, ['ls-tree', '-r', '-z', '--full-tree', revision, '--', ...included], { encoding: 'utf8' })
  const files = listing
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf('\t')
      const [mode, type, oid] = entry.slice(0, tab).split(' ')
      if (type !== 'blob' || !['100644', '100755'].includes(mode))
        throw new Error(`Unsupported upstream asset ${entry}`)
      return { path: entry.slice(tab + 1), mode: mode === '100755' ? 0o755 : 0o644, oid }
    })
  const byPath = new Map(files.map((file) => [file.path, file]))
  const read = (path) => {
    const file = byPath.get(path)
    if (!file) throw new Error(`The candidate has no ${path}`)
    return git(source, ['cat-file', 'blob', file.oid])
  }
  const manifest = JSON.parse(read(claudeManifestPath).toString('utf8'))
  if (manifest.name !== 'brigade' || manifest.version !== base.version)
    throw new Error(`Expected Brigade ${base.version}`)
  for (const path of [busserPath, ...executeScripts]) {
    if (!read(path).includes('--items-only')) throw new Error(`The candidate ${path} has no --items-only support`)
  }
  return { source, revision, files, byPath, read }
}
