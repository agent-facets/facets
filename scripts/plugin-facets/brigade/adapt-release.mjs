import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

function replace(source, before, after) {
  if (source.split(before).length !== 2) {
    throw new Error(`The Brigade Busser adaptation expected exactly one occurrence of ${JSON.stringify(before)}`)
  }
  return source.replace(before, () => after)
}

export async function adaptRelease(root) {
  const busser = join(root, 'scripts', 'brigade-busser')
  let source = await readFile(busser, 'utf8')
  const replaceBusser = (before, after) => {
    source = replace(source, before, after)
  }
  replaceBusser(
    '//   --record       also write',
    '//   --items-only   only done, recorded item refs/worktrees in the delivery history\n//   --record       also write',
  )
  replaceBusser('function dishState(ctx, slug) {', 'function dishState(ctx, slug, itemsOnly) {')
  replaceBusser(
    '  return { dir, delivery, finished, finishedAt }',
    `  const targets = itemsOnly ? [delivery] : [ctx.main, delivery]
  let branches = null
  if (itemsOnly) {
    const deliverySlug = delivery && delivery.split('/').at(-1)
    const eligible = !!deliverySlug && ctx.branches.has(delivery) &&
      plan.items.length > 0 && plan.items.every(item => item.status === 'done')
    finished = eligible ? 'all-items-done-in-delivery' : null
    finishedAt = fs.existsSync(planFile) ? fs.statSync(planFile).mtimeMs : Infinity
    branches = new Map()
    if (eligible) for (const item of plan.items) {
      if (!SLUG.test(item.slug)) continue
      const branch = 'wip/' + deliverySlug + '/' + item.slug
      const report = path.join(dir, 'reports', item.slug + '-cook.md')
      if (isSymlink(path.dirname(report)) || isSymlink(report)) continue
      if (frontmatterValue(report, 'doc') === 'report' && frontmatterValue(report, 'branch') === branch) {
        branches.set(branch, path.join(ctx.wtRoot, deliverySlug + '--' + item.slug))
      }
    }
  }
  return { dir, delivery, finished, finishedAt, targets, itemsOnly, branches }`,
  )
  replaceBusser(
    "function survey(ctx, slug) {\n  const report = emptyReport(slug, 'dry-run')\n  const state = dishState(ctx, slug)",
    "function survey(ctx, slug, itemsOnly) {\n  const report = emptyReport(slug, 'dry-run')\n  const state = dishState(ctx, slug, itemsOnly)",
  )
  replaceBusser(
    '  const recorded = recordedBranches(state.dir)\n  const protectedNames',
    '  const recorded = state.branches || recordedBranches(state.dir)\n  const protectedNames',
  )
  replaceBusser('  const targets = [ctx.main, state.delivery]', '  const targets = state.targets')
  replaceBusser(
    '      !protectedNames.has(wt.branch) && worktreeCreatedAt(wt.path) <= state.finishedAt',
    '      !protectedNames.has(wt.branch) && worktreeCreatedAt(wt.path) <= state.finishedAt &&\n      (!itemsOnly || realOrNull(state.branches.get(wt.branch)) === real)',
  )
  replaceBusser(
    '  for (const branch of [...recorded].sort()) {',
    '  for (const branch of [...recorded.keys()].sort()) {',
  )
  replaceBusser(
    "    if (wt) report.would_remove.push({ kind: 'worktree', path: wt, branch, bytes: sizeOf(wt) })\n    report.would_remove.push({ kind: 'branch', path: ref, branch, bytes: 0 })\n  }",
    `    const revision = itemsOnly ? { oid: git(ctx.root, ['rev-parse', '--verify', ref]) } : {}
    if (wt) report.would_remove.push({ kind: 'worktree', path: wt, branch, bytes: sizeOf(wt), ...revision })
    report.would_remove.push({ kind: 'branch', path: ref, branch, bytes: 0, ...revision })
  }`,
  )
  replaceBusser(
    '  surveyDelivery(ctx, state, report)',
    '  if (itemsOnly) return { report, state }\n\n  surveyDelivery(ctx, state, report)',
  )
  replaceBusser(
    '    const recorded = recordedBranches(state.dir)',
    '    const recorded = state.branches || recordedBranches(state.dir)',
  )
  replaceBusser(
    '    const check = isContained(null, row.branch, { root: ctx.root, targets: [ctx.main, state.delivery] })',
    '    const check = isContained(null, row.branch, { root: ctx.root, targets: state.targets })',
  )
  replaceBusser(
    "    } else if (!recordedBranches(state.dir).has(row.branch)) return 'not-created-by-dish'",
    `    } else if (!(state.branches || recordedBranches(state.dir)).has(row.branch)) return 'not-created-by-dish'
    if (state.itemsOnly && realOrNull(state.branches.get(row.branch)) !== real) return 'not-created-by-dish'`,
  )
  replaceBusser(
    '    const targets = delivery ? [ctx.main] : [ctx.main, state.delivery]',
    '    const targets = delivery ? [ctx.main] : state.targets',
  )
  replaceBusser(
    "    git(ctx.root, ['branch', '-d', row.branch])",
    `    const target = state.itemsOnly && worktrees(ctx.root).find(wt => wt.branch === state.delivery)
    git(target ? target.path : ctx.root, ['branch', '-d', row.branch])`,
  )
  replaceBusser('function surveyAll(ctx, slug, manifest) {', 'function surveyAll(ctx, slug, manifest, itemsOnly) {')
  replaceBusser('({ report, state } = survey(ctx, slug))', '({ report, state } = survey(ctx, slug, itemsOnly))')
  replaceBusser(
    'function apply(ctx, slug, fromRows, manifest) {\n  const { report, state } = surveyAll(ctx, slug, manifest)',
    'function apply(ctx, slug, fromRows, manifest, itemsOnly) {\n  const { report, state } = surveyAll(ctx, slug, manifest, itemsOnly)',
  )
  replaceBusser(
    '  report.would_remove = []\n  // An unfinished dish',
    `  if (itemsOnly) {
    const approved = new Set(report.would_remove.map(row => JSON.stringify([row.kind, row.path, row.branch, row.oid])))
    rows = rows.filter(row => row && approved.has(JSON.stringify([row.kind, row.path, row.branch, row.oid])))
  }
  report.would_remove = []
  // An unfinished dish`,
  )
  replaceBusser('  let envelope = false', '  let envelope = false\n  let itemsOnly = false')
  replaceBusser(
    "    else if (a === '--record') doRecord = true",
    "    else if (a === '--record') doRecord = true\n    else if (a === '--items-only') itemsOnly = true",
  )
  replaceBusser(
    "  if (all && dish !== null) die('pass only one of --dish <slug> or --all')",
    `  if (itemsOnly && (dish === null || all || manifestFile)) die('--items-only needs one --dish and no --manifest')
  if (itemsOnly && doApply && !from) die('--items-only --apply needs --from <dry-run.json>')
  if (all && dish !== null) die('pass only one of --dish <slug> or --all')`,
  )
  replaceBusser(
    'if (doApply) report = apply(ctx, slug, fromRows ? (fromRows.get(slug) || []) : null, manifest)\n    else report = surveyAll(ctx, slug, manifest).report',
    'if (doApply) report = apply(ctx, slug, fromRows ? (fromRows.get(slug) || []) : null, manifest, itemsOnly)\n    else report = surveyAll(ctx, slug, manifest, itemsOnly).report',
  )
  await writeFile(busser, source)

  for (const file of ['workflows/src/brigade-execute.js', 'workflows/brigade-execute.js']) {
    const filename = join(root, file)
    let workflow = await readFile(filename, 'utf8')
    workflow = replace(
      workflow,
      `\${BUSSER} --dish \${dishSlug()} --items-only\n   It prints`,
      `saved=$(mktemp -t brigade-busser.XXXXXXXX)\n     \${BUSSER} --dish \${dishSlug()} --items-only --json > "$saved"\n   Read the saved report. It prints`,
    )
    workflow = replace(workflow, '--items-only --apply --record', '--items-only --apply --from "$saved" --record')
    workflow = replace(
      workflow,
      "  if (!results.some((r) => r && r.status === 'done')) return null",
      "  if (!results.some((r) => r && r.status === 'done')) return null\n  if (!results.every((r) => r && ['done', 'skipped'].includes(r.status))) return null",
    )
    await writeFile(filename, workflow)
  }
}
