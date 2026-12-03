import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, copyFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { adaptRelease } from './adapt-release.mjs'

const pin = {
  version: '0.56.2',
  tag: 'v0.56.2',
  commit: '994e29458445392d38f85a6ecb8700bc3c40f548',
  url: 'https://github.com/jimador/brigade',
}
const claudeManifestPath = '.claude-plugin/plugin.json'
const included = [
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
const adapted = [
  '.claude-plugin/plugin.json',
  'scripts/brigade-busser',
  'workflows/src/brigade-execute.js',
  'workflows/brigade-execute.js',
]
const toolDir = dirname(fileURLToPath(import.meta.url))

function git(source, args) {
  return execFileSync('git', ['-C', source, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

async function filesUnder(root, entry = '') {
  const files = []
  for (const item of await readdir(join(root, entry), { withFileTypes: true })) {
    const relative = entry ? `${entry}/${item.name}` : item.name
    if (item.isDirectory()) files.push(...(await filesUnder(root, relative)))
    else if (item.isFile()) files.push(relative)
    else throw new Error(`Unsupported Brigade asset ${relative}`)
  }
  return files.sort()
}

async function copy(root, source, relative) {
  const target = join(root, relative)
  await mkdir(dirname(target), { recursive: true })
  await copyFile(join(source, relative), target)
}

const sha256 = async (path) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')

async function hashes(root) {
  return Object.fromEntries(await Promise.all(adapted.map(async (file) => [file, await sha256(join(root, file))])))
}

async function writeJson(target, document) {
  await writeFile(target, `${JSON.stringify(document, null, 2)}\n`)
}

async function collectSource(source, testCopy) {
  const manifest = JSON.parse(await readFile(join(source, claudeManifestPath), 'utf8'))
  if (manifest.name !== 'brigade' || manifest.version !== pin.version) {
    throw new Error(`Expected Brigade ${pin.version}`)
  }
  if (!testCopy) {
    for (const ref of ['HEAD', `refs/tags/${pin.tag}^{commit}`]) {
      if (git(source, ['rev-parse', '--verify', ref]).trim() !== pin.commit) {
        throw new Error(`Brigade ${ref} does not resolve to the pinned commit`)
      }
    }
    const changes = git(source, ['diff', 'HEAD', '--name-only', '--', ...included])
    if (changes.trim()) throw new Error('The Brigade checkout has modified release files')
    const tree = git(source, ['ls-tree', '-r', '-z', pin.commit, '--', ...included])
    return tree
      .split('\0')
      .filter(Boolean)
      .map((entry) => {
        const [metadata, ...name] = entry.split('\t')
        if (!/^100(644|755) blob /.test(metadata)) throw new Error(`Unsupported pinned asset ${entry}`)
        return name.join('\t')
      })
  }
  const files = []
  for (const relative of included) {
    const path = join(source, relative)
    if ((await stat(path)).isDirectory()) files.push(...(await filesUnder(source, relative)))
    else files.push(relative)
  }
  return files
}

async function codexSkills(root) {
  const commandDir = join(root, 'commands')
  const former = await readdir(commandDir)
  for (const file of former.sort()) {
    if (!file.endsWith('.md')) continue
    const command = basename(file, '.md')
    const name = `brigade-${command}`
    const target = join(root, 'skills', name)
    const raw = await readFile(join(commandDir, file), 'utf8')
    const description = /^description:\s*(.*)$/m.exec(raw)?.[1] || `Run Brigade ${command}`
    await mkdir(join(target, 'agents'), { recursive: true })
    await writeFile(join(target, 'agents', 'openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n')
    const invocation =
      command === 'busser'
        ? 'Run the shared brigade-busser dry run in the canonical repo and show what it would remove. Apply only after the operator approves the saved dry-run rows, then validate the cleanup report.'
        : `Read ../../commands/${file}. Resolve paths relative to the plugin root (two directories above this skill). Translate Claude Bash preludes to explicit shell calls using the plugin scripts. Treat the text after the skill name as the arguments. Preserve the original approval boundaries.`
    await writeFile(
      join(target, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${invocation}\n`,
    )
  }
  const resume = join(root, 'skills', 'brigade-resume')
  await mkdir(join(resume, 'agents'), { recursive: true })
  await writeFile(join(resume, 'agents', 'openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n')
  await writeFile(
    join(resume, 'SKILL.md'),
    `---
name: brigade-resume
description: Resume a Brigade dish from its validated on-disk plan in the current checkout.
---

Read the installed ../../skills/brigade/COORDINATION.md and ../../skills/brigade/EXECUTE.md.
Require an explicitly approved plan and canonical checkout. Use the bundled Brigade helpers from
../../scripts and the workflow bridge ../../codex/workflow.mjs. Do not claim, push, or approve
on the user's behalf. Start it with: node <plugin-root>/codex/workflow.mjs execute <input.json>.
The input names repoRoot, dishDir, the validated Plan-derived workflow args, and the remaining
approved wave. The bridge owns the Codex lease and releases it when the wave ends. Carry its
exit and ledger into the next checkpoint, preserving durable attempt and approval records.
`,
  )
}

async function inventory(variant, adapter) {
  const files = await filesUnder(variant)
  const executables = []
  for (const file of files) {
    if (Buffer.byteLength(`plugins/${adapter}/${file}`, 'utf8') > 100) {
      throw new Error(`Brigade archive path exceeds 100 UTF-8 bytes: ${adapter}/${file}`)
    }
    if ((await stat(join(variant, file))).mode & 0o111) executables.push(file)
  }
  return { files, executables }
}

async function buildFacet(source, out, testCopy) {
  const files = await collectSource(source, testCopy)
  const existing = await access(out, constants.F_OK).then(
    () => true,
    () => false,
  )
  if (existing) throw new Error(`Output already exists: ${out}`)
  await mkdir(dirname(out), { recursive: true })
  const stage = `${out}.building-${process.pid}`
  await mkdir(stage)
  try {
    const manifest = {
      name: 'brigade',
      version: pin.version,
      description: 'Brigade board-driven delivery workflows',
      plugins: {},
    }
    const baseProvenance = {
      ...pin,
      sourceVerification: testCopy ? 'unverified-test-copy' : 'pinned-clean-git-checkout',
      upstreamBusser: 'rejects --items-only at this release',
      changes: [
        'Bound automatic Busser to approved done item resources in the delivery history',
        'Add explicit Codex command skills and a structured workflow bridge',
        'Omit experimental Claude evals whose paths exceed the Facets archive limit',
      ],
    }
    for (const adapter of ['claude-code', 'codex']) {
      const variant = join(stage, 'plugins', adapter)
      for (const file of files) await copy(variant, source, file)
      const upstream = await hashes(variant)
      if ((await readFile(join(variant, 'scripts', 'brigade-busser'), 'utf8')).includes('--items-only')) {
        throw new Error(`Brigade ${pin.tag} Busser already accepts --items-only; drop the derivative`)
      }
      const nativeManifest = join(variant, claudeManifestPath)
      const claudeManifest = JSON.parse(await readFile(nativeManifest, 'utf8'))
      delete claudeManifest.experimental?.evals
      await writeJson(nativeManifest, claudeManifest)
      await adaptRelease(variant)
      if (adapter === 'codex') {
        await writeJson(join(variant, 'plugin.json'), {
          $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
          name: 'brigade',
          version: pin.version,
          description: manifest.description,
        })
        await mkdir(join(variant, 'codex'), { recursive: true })
        await copyFile(join(toolDir, 'workflow.mjs'), join(variant, 'codex', 'workflow.mjs'))
        await codexSkills(variant)
      }
      // Reproducible derivative: the upstream hashes of the touched files, the digest of the
      // transformation code, and the resulting hashes. Re-running the packer on the tagged
      // source must reproduce every digest.
      const provenance = {
        ...baseProvenance,
        derivative: {
          adapter: adapter,
          upstreamSha256: upstream,
          transformSha256: {
            'adapt-release.mjs': await sha256(join(toolDir, 'adapt-release.mjs')),
            'package.mjs': await sha256(join(toolDir, 'package.mjs')),
          },
          derivedSha256: await hashes(variant),
        },
      }
      await writeJson(join(variant, 'BRIGADE-PROVENANCE.json'), provenance)
      manifest.plugins[adapter] = await inventory(variant, adapter)
    }
    await writeJson(join(stage, 'facet.json'), manifest)
    await rename(stage, out)
  } catch (error) {
    await rm(stage, { recursive: true, force: true })
    throw error
  }
}

const { values } = parseArgs({
  options: {
    source: { type: 'string' },
    out: { type: 'string' },
    'test-copy': { type: 'boolean' },
  },
})
if (!values.source || !values.out) {
  throw new Error(`Usage: node package.mjs --source <Brigade ${pin.tag} checkout> --out <new directory> [--test-copy]`)
}
await buildFacet(await realpath(values.source), resolve(values.out), values['test-copy'] === true)
