#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const { args, options, prompt } = JSON.parse(readFileSync(0, 'utf8'))
const [role, item] = options.label.split(':')
const dish = args.dishDir.split('/').at(-1)
const report = join(args.dishDir, 'reports', `${item}-cook.md`)
const verdict = join(args.dishDir, 'reports', `${item}-verdict.md`)
const worktreeRoot = args.overrides.config.worktreeRoot
const worktree = join(worktreeRoot, `${args.deliverySlug}--${item}`)
const branch = `wip/${args.deliverySlug}/${item}`
const plan = join(args.dishDir, 'PLAN.md')
const helpers = dirname(args.validator)
const fixture = JSON.parse(process.env.BRIGADE_FIXTURE_COMMITS || '{}')
const spec = fixture[item]
const git = (at, ...argv) => execFileSync('git', ['-C', at, ...argv], { encoding: 'utf8' }).trim()
const run = (name, ...argv) => execFileSync(join(helpers, `brigade-${name}`), argv, { encoding: 'utf8' })
const gate = () => {
  for (const file of spec.files) git(worktree, 'cat-file', '-e', `HEAD:${file}`)
  if (spec.commit && git(worktree, 'rev-parse', 'HEAD') !== spec.commit) {
    throw new Error('The item worktree has an unexpected revision')
  }
  const observed = git(worktree, 'status', '--porcelain')
  if (observed !== '') throw new Error('Fixture worktree is dirty')
  return 'git status --porcelain returned empty output'
}
const envelope = (type, roleName, lines) =>
  [
    '---',
    `doc: ${type}`,
    'schema: 1',
    `dish: ${dish}`,
    `item: ${item}`,
    `role: ${roleName}`,
    'model: scripted-provider',
    `created: ${args.now.replace(/\.\d+Z$/, 'Z')}`,
    ...lines,
    '---',
    '',
  ].join('\n')

let result
switch (role) {
  case 'steward-create':
    git(args.repoRoot, 'worktree', 'add', '-q', '-b', branch, worktree, args.deliveryBranch)
    result = { ok: true, detail: 'Created the item worktree' }
    break
  case 'cook': {
    if (spec.commit) git(worktree, 'merge', '--ff-only', '-q', spec.commit)
    const changed = spec.commit ? spec.files : []
    const summary = spec.commit
      ? 'Fast-forwarded to the signed fixture revision.'
      : 'Clean no-op. The requested content already exists.'
    writeFileSync(
      report,
      envelope('report', 'cook', [
        'status: done',
        'attempt: 1',
        `branch: ${branch}`,
        `files_changed: [${changed.map((file) => `{ path: ${file}, change: fast-forwarded to the fixture commit }`).join(', ')}]`,
        'committed: true',
        'commands: ["git status --porcelain"]',
      ]) +
        `\n## Summary\n\n${summary}\n\n## Evidence\n\n${gate()}\n\n## Decisions\n\nNo change required.\n\n## Out of scope\n\nNone.\n`,
    )
    result = { status: 'done', attempt: 1, branch, reportPath: report, filesChanged: changed, summary }
    break
  }
  case 'commit':
    gate()
    result = { ok: true, detail: 'There is no staged work to commit' }
    break
  case 'inspect':
    writeFileSync(
      verdict,
      envelope('verdict', 'inspector', [
        'verdict: PASS',
        'attempt_reviewed: 1',
        'reran_gate: true',
        'findings: []',
        'trivial_only: false',
      ]) +
        `\n## Verdict\n\nPASS. The worktree matches the expected state.\n\n## Findings\n\nNone.\n\n## Evidence check\n\n${gate()}\n`,
    )
    result = { verdict: 'PASS', verdictPath: verdict, trivialOnly: false, findings: [] }
    break
  case 'probe': {
    const verdictItem = item
    const path = join(args.dishDir, 'reports', `${verdictItem}-verdict.md`)
    const raw = readFileSync(path, 'utf8')
    result = {
      exists: true,
      valid: true,
      detail: 'Validator executed against the on-disk verdict',
      frontmatter: `---${raw.split(/^---$/m)[1]}---`,
      validatorOutput: run('validate', '--json', path),
    }
    break
  }
  case 'steward-land': {
    gate()
    run('validate', '--json', report, verdict)
    const delivery = join(worktreeRoot, args.deliverySlug)
    const beforeTip = git(delivery, 'rev-parse', 'HEAD')
    if (spec.commit) git(delivery, 'merge', '--ff-only', '-q', branch)
    git(delivery, 'merge-base', '--is-ancestor', branch, args.deliveryBranch)
    const afterTip = git(delivery, 'rev-parse', 'HEAD')
    const text = readFileSync(plan, 'utf8')
    const before = `slug: ${item}, status: todo`
    if (text.split(before).length !== 2) throw new Error('Expected exactly one fixture status')
    writeFileSync(plan, text.replace(before, `slug: ${item}, status: done`))
    // Leave the clean item worktree in place so the final workflow invokes the real Busser on it.
    result = { ok: true, detail: 'Retained fixture worktree for Busser recheck' }
    if (beforeTip !== afterTip) result.landedRange = `${beforeTip}..${afterTip}`
    break
  }
  case 'busser': {
    const snapshot = run('busser', '--dish', dish, '--items-only', '--json')
    const snapshotPath = join(args.dishDir, 'approved-fixture-cleanup.json')
    writeFileSync(snapshotPath, snapshot)
    const output = JSON.parse(
      run('busser', '--dish', dish, '--items-only', '--json', '--apply', '--from', snapshotPath, '--record'),
    )
    result = { ok: true, detail: JSON.stringify(output.dishes[0].removed) }
    break
  }
  case 'events': {
    const start = prompt.indexOf("node -e '")
    const delimiter = '\nBRIGADE_EVENTS_EOF'
    const end = prompt.indexOf(delimiter, start)
    if (start < 0 || end < start) throw new Error('Upstream event command missing')
    const detail = execFileSync('/bin/sh', ['-c', `${prompt.slice(start, end + delimiter.length)}\n`], {
      encoding: 'utf8',
    })
    result = { ok: true, detail }
    break
  }
  default:
    throw new Error(`Unexpected fixture dispatch ${options.label}`)
}
console.log(JSON.stringify(result))
