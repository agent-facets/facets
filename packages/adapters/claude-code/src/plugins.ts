import { join } from 'node:path'
import {
  encodeText,
  isPlainObject,
  type NativeCapability,
  type PlanNativeRegistrationRequest,
} from '@agent-facets/adapter'
import {
  catalogSource,
  planNativeRegistration,
  pluginTargetsAsEdits,
  readNativeManifest,
  readPluginText,
  reconcilePluginKeys,
  refuseNativePlan,
  type SettingsPlan,
} from '@agent-facets/adapter/plugin-registration'
import {
  detectJsoncFormatting,
  editJsoncProperty,
  parseJsoncDocument,
  restoreJsoncBom,
  splitJsoncBom,
} from '@agent-facets/adapter-jsonc'

/**
 * Claude Code native plugins: a project-local marketplace catalog under the
 * request's marketplace root, registered through the project's local settings
 * (`extraKnownMarketplaces` plus `enabledPlugins`). Planning only reads.
 */
export const claudeCodePlugins: NativeCapability = {
  readManifest(files) {
    return readNativeManifest(files, ['.claude-plugin/plugin.json'])
  },
  async planRegistration(request) {
    return planNativeRegistration(
      request,
      '.claude-plugin/marketplace.json',
      (targets) => ({
        name: request.marketplaceName,
        owner: { name: 'Agent Facets' },
        plugins: targets.map((target) => ({ name: target.name, source: catalogSource(target) })),
      }),
      () => planSettings(request),
    )
  },
}

function planSettings(request: PlanNativeRegistrationRequest): SettingsPlan {
  const path = join(request.projectRoot, '.claude/settings.local.json')
  const current = readPluginText(path)
  if (!current.ok) return current
  const { bom, body } = splitJsoncBom(current.text ?? '{}\n')
  const parsed = parseJsoncDocument(body)
  if (!parsed.ok) return refuseNativePlan(path, parsed.message)
  if (!isPlainObject(parsed.value)) return refuseNativePlan(path, 'settings root must be an object')

  const marketplace = { source: { source: 'directory', path: request.marketplaceRoot } }
  const edits = reconcilePluginKeys(path, parsed.value, [
    {
      table: 'extraKnownMarketplaces',
      key: request.marketplaceName,
      // Relocation evidence is only a comparison value for what the settings
      // hold now; it is never written.
      previous:
        request.previousPlugins.length > 0
          ? { source: { ...marketplace.source, path: request.previousMarketplaceRoot ?? request.marketplaceRoot } }
          : undefined,
      desired: request.desiredPlugins.length > 0 ? marketplace : undefined,
    },
    ...pluginTargetsAsEdits(request, 'enabledPlugins', true),
  ])
  if (!edits.ok) return edits
  if (edits.changed.length === 0) return { ok: true }

  const formatting = detectJsoncFormatting(current.text === null ? null : body)
  let updated = body
  for (const edit of edits.changed) {
    updated = editJsoncProperty(updated, [edit.table, edit.key], edit.desired, formatting)
  }

  // Reject an ambiguous edit, including a duplicate key whose remaining value
  // would shadow the entry this planner believed it changed.
  const rendered = parseJsoncDocument(updated)
  if (!rendered.ok) return refuseNativePlan(path, rendered.message)
  if (!isPlainObject(rendered.value)) return refuseNativePlan(path, 'settings root must be an object')
  const verified = reconcilePluginKeys(
    path,
    rendered.value,
    edits.changed.map((edit) => ({ ...edit, previous: edit.desired })),
  )
  if (!verified.ok || verified.changed.length !== 0) {
    return refuseNativePlan(path, 'settings edit did not produce the intended plugin entries')
  }

  return {
    ok: true,
    mutation: {
      kind: 'write',
      path,
      boundary: request.projectRoot,
      expected: current.state,
      contents: encodeText(restoreJsoncBom(updated, bom)),
    },
  }
}
