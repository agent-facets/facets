import { declaredFiles, declaredNativePlugins, type FacetView } from '@agent-facets/engine'
import type { CliError } from '../../util/errors.ts'

const schemaVersion = '1'

function infoDocument(view: FacetView) {
  const { manifest, origin } = view
  const nativePlugins = declaredNativePlugins(manifest).map(({ adapter, files }) => ({
    adapter,
    files: files.map(({ path, executable }) => ({ path, executable })),
  }))
  const nativeFiles = nativePlugins.flatMap((target) => target.files)
  return {
    schemaVersion,
    ok: true,
    name: view.name,
    version: view.version,
    description: manifest.description,
    source:
      origin.kind === 'installed' ? { kind: origin.kind, from: origin.from, sourceKind: origin.sourceKind } : origin,
    counts: {
      skills: Object.keys(manifest.skills ?? {}).length,
      commands: Object.keys(manifest.commands ?? {}).length,
      agents: Object.keys(manifest.agents ?? {}).length,
      mcpServers: Object.keys(manifest.servers ?? {}).length,
      nativePluginTargets: nativePlugins.length,
      nativePluginFiles: nativeFiles.length,
      nativePluginExecutables: nativeFiles.filter((file) => file.executable).length,
      declaredFiles: declaredFiles(manifest).length,
    },
    nativePlugins,
  }
}

export function formatInfoJson(view: FacetView): string {
  return formatDocument(infoDocument(view))
}

export function formatInfoErrorJson(error: CliError): string {
  return formatDocument({ schemaVersion, ok: false, error })
}

/** Escape invisible characters without changing the strings a JSON consumer reads. */
function formatDocument(
  document: ReturnType<typeof infoDocument> | { schemaVersion: string; ok: false; error: CliError },
) {
  const text = JSON.stringify(document, null, 2).replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
    (character) =>
      character === '\n'
        ? character
        : character
            .split('')
            .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
            .join(''),
  )
  return `${text}\n`
}
