import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  encodeText,
  errorMessage,
  isPlainObject,
  type NativeCapability,
  type NativeManifestInfo,
  type PlanNativeRegistrationRequest,
} from '@agent-facets/adapter'
import {
  catalogSource,
  type PluginConfigEdit,
  planNativeRegistration,
  pluginTargetsAsEdits,
  readNativeManifest,
  readPluginText,
  reconcilePluginKeys,
  refuseNativePlan,
  type SettingsPlan,
} from '@agent-facets/adapter/plugin-registration'
import { parseDocument, TomlFormat } from '@decimalturn/toml-patch'
import { stringify as stringifyToml } from 'smol-toml'

const portableManifest = 'plugin.json'
const legacyManifest = '.codex-plugin/plugin.json'

/**
 * Codex native plugins: a project-local marketplace catalog under the request's
 * marketplace root, registered in the project's `.codex/config.toml`
 * (`marketplaces` plus `plugins`). Planning only reads.
 */
export const codexPlugins: NativeCapability = {
  readManifest(files) {
    const manifest = readNativeManifest(files, [portableManifest, legacyManifest])
    const paths = new Set(files.map((file) => file.path))
    if (!manifest.ok || !paths.has(portableManifest) || !paths.has(legacyManifest)) return manifest

    const legacy = readNativeManifest(files, [legacyManifest])
    if (!legacy.ok) return legacy
    const errors = (['identity', 'version'] as const satisfies readonly (keyof NativeManifestInfo)[]).flatMap(
      (field) => {
        const expected = manifest.data[field]
        const actual = legacy.data[field]
        if (expected === actual) return []
        return [
          {
            path: `${legacyManifest}.${field === 'identity' ? 'name' : field}`,
            expected,
            actual,
            message: `Codex manifests disagree on ${field === 'identity' ? 'name' : field}`,
          },
        ]
      },
    )
    return errors.length === 0 ? manifest : { ok: false, errors }
  },
  async planRegistration(request) {
    return planNativeRegistration(
      request,
      '.agents/plugins/marketplace.json',
      (targets) => ({
        name: request.marketplaceName,
        plugins: targets.map((target) => ({
          name: target.name,
          source: { source: 'local', path: catalogSource(target) },
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
          category: 'Developer Tools',
        })),
      }),
      () => planConfig(request),
    )
  },
}

function planConfig(request: PlanNativeRegistrationRequest): SettingsPlan {
  const path = join(request.projectRoot, '.codex/config.toml')
  const current = readPluginText(path)
  if (!current.ok) return current

  try {
    const document = parseDocument(current.text ?? '')
    const parsed: unknown = document.toJsObject
    if (!isPlainObject(parsed)) return refuseNativePlan(path, 'configuration root must be a TOML table')

    const marketplace = { source_type: 'local', source: request.marketplaceRoot }
    const edits = reconcilePluginKeys(path, parsed, [
      {
        table: 'marketplaces',
        key: request.marketplaceName,
        // Relocation evidence is only a comparison value; it is never written.
        previous:
          request.previousPlugins.length > 0
            ? { ...marketplace, source: request.previousMarketplaceRoot ?? marketplace.source }
            : undefined,
        desired: request.desiredPlugins.length > 0 ? marketplace : undefined,
      },
      ...pluginTargetsAsEdits(request, 'plugins', { enabled: true }),
    ])
    if (!edits.ok) return edits
    if (edits.changed.length === 0) return { ok: true }

    for (const edit of edits.changed) {
      const table = parsed[edit.table]
      const next = isPlainObject(table) ? table : {}
      // A parent table emptied by a removal stays as an empty table: the patcher
      // would drop its header yet keep its children, failing semantic verification.
      if (edit.desired === undefined) delete next[edit.key]
      else
        Object.defineProperty(next, edit.key, {
          value: edit.desired,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      parsed[edit.table] = next
    }

    const format = current.text === null ? TomlFormat.default() : TomlFormat.autoDetectFormat(current.text)
    format.inlineTableStart = 2
    document.patch(parsed, format)
    let rendered = withEmptyTables(document.toTomlString, parsed, edits.changed)
    if (!rendersIntended(rendered, parsed)) {
      // The patcher can place a new key in the root when its parent table
      // exists only implicitly (`[plugins."other"]` with no `[plugins]`). New
      // entries need no in-place edit, so append them as their own sections.
      const additions = edits.changed.every((edit) => edit.desired !== undefined && !hasEntry(current.text, edit))
      const base = current.text ?? ''
      const appended = additions ? appendSections(base, edits.changed) : null
      if (appended === null || !rendersIntended(appended, parsed)) {
        return refuseNativePlan(path, 'configuration edit did not produce the intended plugin entries')
      }
      rendered = appended
    }
    return {
      ok: true,
      mutation: {
        kind: 'write',
        path,
        boundary: request.projectRoot,
        expected: current.state,
        contents: encodeText(rendered),
      },
    }
  } catch (error) {
    return refuseNativePlan(path, errorMessage(error))
  }
}

/**
 * The patcher drops a parent table's header once its last child is removed, when
 * that parent existed only implicitly (`[marketplaces."x"]` with no `[marketplaces]`).
 * Re-add the header of each parent the edit emptied, so it renders as an empty table.
 */
function withEmptyTables(
  text: string,
  intended: Record<string, unknown>,
  changed: readonly PluginConfigEdit[],
): string {
  let rendered: Record<string, unknown>
  try {
    rendered = parseDocument(text).toJsObject
  } catch {
    return text
  }
  const absent = [...new Set(changed.map((edit) => edit.table))].filter((table) => {
    const value = intended[table]
    return isPlainObject(value) && Object.keys(value).length === 0 && !isPlainObject(rendered[table])
  })
  if (absent.length === 0) return text
  const separator = text === '' || text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n'
  const headers = absent.map((table) => stringifyToml({ [table]: {} }).trimEnd())
  return `${text}${separator}${headers.join('\n\n')}\n`
}

/** Whether the rendered text decodes to exactly the document that was intended. */
function rendersIntended(text: string, intended: Record<string, unknown>): boolean {
  try {
    const rendered: unknown = parseDocument(text).toJsObject
    return isDeepStrictEqual(JSON.parse(JSON.stringify(rendered)), JSON.parse(JSON.stringify(intended)))
  } catch {
    return false
  }
}

/** Whether the original text already holds a value at this key (so it is a change, not an addition). */
function hasEntry(text: string | null, edit: PluginConfigEdit): boolean {
  if (text === null) return false
  try {
    const table = parseDocument(text).toJsObject[edit.table]
    return isPlainObject(table) && Object.hasOwn(table, edit.key)
  } catch {
    return true
  }
}

function appendSections(text: string, changed: readonly PluginConfigEdit[]): string | null {
  const separator = text === '' || text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n'
  try {
    const sections = changed.map((edit) => stringifyToml({ [edit.table]: { [edit.key]: edit.desired } }).trimEnd())
    return `${text}${separator}${sections.join('\n\n')}\n`
  } catch {
    return null
  }
}
