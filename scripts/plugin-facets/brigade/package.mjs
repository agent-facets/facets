import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { base, busserPath, claudeManifestPath, executeScripts, selectUpstream } from './source.mjs'

const toolDir = dirname(fileURLToPath(import.meta.url))
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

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

async function put(root, relative, bytes, mode = 0o644) {
  const target = join(root, relative)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, bytes)
  await chmod(target, mode)
}

const json = (document) => `${JSON.stringify(document, null, 2)}\n`

// Generated Codex skills: relative path -> text. Command descriptions come from the candidate's blobs.
function codexSkills(upstream) {
  const out = new Map()
  const yaml = 'policy:\n  allow_implicit_invocation: false\n'
  for (const { path } of upstream.files) {
    const match = /^commands\/([^/]+)\.md$/.exec(path)
    if (!match) continue
    const command = match[1]
    const name = `brigade-${command}`
    const raw = upstream.read(path).toString('utf8')
    const description = /^description:\s*(.*)$/m.exec(raw)?.[1] || `Run Brigade ${command}`
    const invocation =
      command === 'busser'
        ? 'Run the shared brigade-busser dry run in the canonical repo and show what it would remove. Apply only after the operator approves the saved dry-run rows, then validate the cleanup report.'
        : `Read ../../commands/${match[1]}.md. Resolve paths relative to the plugin root (two directories above this skill). Translate Claude Bash preludes to explicit shell calls using the plugin scripts. Treat the text after the skill name as the arguments. Preserve the original approval boundaries.`
    out.set(`skills/${name}/agents/openai.yaml`, yaml)
    out.set(
      `skills/${name}/SKILL.md`,
      `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${invocation}\n`,
    )
  }
  out.set('skills/brigade-resume/agents/openai.yaml', yaml)
  out.set(
    'skills/brigade-resume/SKILL.md',
    `---
name: brigade-resume
description: Resume a Brigade dish from its validated on-disk plan in the current checkout.
---

Read the installed ../../skills/brigade/COORDINATION.md and ../../skills/brigade/EXECUTE.md.
Require an explicitly approved plan and canonical checkout. Use the bundled Brigade helpers from
../../scripts and the workflow bridge ../../codex/workflow.mjs. Do not claim, push, or approve
on the user's behalf. Prepare an input.json from this template, replacing every angle-bracket
placeholder (repoRoot is the canonical checkout, dish the dish slug, wave the remaining todo items
of the next wave, and each model a live Codex model name; approved stays true only after the
operator approved the plan), then start it with: node <plugin-root>/codex/workflow.mjs execute <input.json>.

\`\`\`json
{
  "repoRoot": "<repoRoot>",
  "dish": "<dish-slug>",
  "approved": true,
  "wave": ["<remaining-item>"],
  "busser": true,
  "models": {
    "steward-create": "<codex-model>",
    "commit": "<codex-model>",
    "cook": "<codex-model>",
    "inspect": "<codex-model>",
    "probe": "<codex-model>",
    "steward-land": "<codex-model>",
    "busser": "<codex-model>",
    "events": "<codex-model>"
  }
}
\`\`\`

The bridge derives every other workflow argument from the validated PLAN.md, so the input carries no
dish directory or Plan-derived arguments. Busser runs only when the wave finishes the plan. The bridge
owns the Codex lease and releases it when the wave ends. Carry its
exit and ledger into the next checkpoint, preserving durable attempt and approval records.
`,
  )
  for (const path of out.keys()) {
    if (upstream.byPath.has(path)) throw new Error(`Generated Codex skill collides with upstream ${path}`)
  }
  return out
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

async function buildFacet(sourceInput, revision, out) {
  const upstream = await selectUpstream(sourceInput, revision)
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
      version: base.version,
      description: 'Brigade board-driven delivery workflows',
      plugins: {},
    }
    const claudeManifest = JSON.parse(upstream.read(claudeManifestPath).toString('utf8'))
    delete claudeManifest.experimental?.evals
    const claudeManifestBytes = Buffer.from(json(claudeManifest))
    const bridge = await readFile(join(toolDir, 'workflow.mjs'))
    const skills = codexSkills(upstream)
    const oid = (path) => upstream.byPath.get(path).oid
    for (const adapter of ['claude-code', 'codex']) {
      const variant = join(stage, 'plugins', adapter)
      for (const file of upstream.files) {
        // Raw blob bytes and the declared mode; only the Claude manifest is rewritten.
        const bytes = file.path === claudeManifestPath ? claudeManifestBytes : upstream.read(file.path)
        await put(variant, file.path, bytes, file.mode)
      }
      const native = { [claudeManifestPath]: digest(claudeManifestBytes) }
      if (adapter === 'codex') {
        const codexManifest = Buffer.from(
          json({
            $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
            name: 'brigade',
            version: base.version,
            description: manifest.description,
          }),
        )
        await put(variant, 'plugin.json', codexManifest)
        await put(variant, 'codex/workflow.mjs', bridge)
        native['plugin.json'] = digest(codexManifest)
        native['codex/workflow.mjs'] = digest(bridge)
        for (const [path, text] of [...skills].sort(([left], [right]) => left.localeCompare(right))) {
          await put(variant, path, text)
          native[path] = digest(text)
        }
      }
      const upstreamBlobs = {}
      for (const path of [busserPath, ...executeScripts]) {
        upstreamBlobs[path] = { gitBlob: oid(path), sha256: digest(upstream.read(path)) }
        const installed = digest(await readFile(join(variant, path)))
        if (installed !== upstreamBlobs[path].sha256) throw new Error(`${path} is not byte-identical to the candidate`)
      }
      const provenance = {
        name: 'brigade',
        version: base.version,
        url: base.url,
        sourceVerification: 'immutable-candidate-git-objects',
        candidate: { revision: upstream.revision },
        base: { tag: base.tag, commit: base.commit },
        adapter,
        upstreamBlobs,
        changes: [
          'Omit experimental Claude evals whose paths exceed the Facets archive limit',
          'Add an Agent Plugins manifest, explicit command skills and a structured workflow bridge (Codex only)',
        ],
        nativeSha256: native,
        transformSha256: {
          'package.mjs': digest(await readFile(join(toolDir, 'package.mjs'))),
          'source.mjs': digest(await readFile(join(toolDir, 'source.mjs'))),
        },
      }
      await put(variant, 'BRIGADE-PROVENANCE.json', json(provenance))
      manifest.plugins[adapter] = await inventory(variant, adapter)
    }
    await put(stage, 'facet.json', json(manifest))
    await rename(stage, out)
  } catch (error) {
    await rm(stage, { recursive: true, force: true })
    throw error
  }
}

const { values } = parseArgs({
  options: {
    source: { type: 'string' },
    revision: { type: 'string' },
    out: { type: 'string' },
  },
})
if (!values.source || !values.out || !values.revision) {
  throw new Error(
    'Usage: node package.mjs --source <Brigade checkout> --revision <full candidate SHA> --out <new directory>',
  )
}
await buildFacet(values.source, values.revision, resolve(values.out))
