import { type InstalledAdapterFailure, loadInstalledAdapters } from '../adapters/loader.ts'
import { type BuildFailure, runBuildPipeline } from '../build/pipeline.ts'

export type VerifyPublishSourceResult =
  | { ok: true }
  | { ok: false; kind: 'adapters'; failures: InstalledAdapterFailure[] }
  | { ok: false; kind: 'build'; failure: BuildFailure }
  | { ok: false; kind: 'drift'; expected: string; observed: string }

/** Compare the source build to an already verified artifact without writing output. */
export async function verifyPublishSource(
  rootDir: string,
  artifactIntegrity: string,
): Promise<VerifyPublishSourceResult> {
  const loaded = await loadInstalledAdapters()
  if (!loaded.ok) return { ok: false, kind: 'adapters', failures: loaded.failures }

  const current = await runBuildPipeline(rootDir, loaded.adapters)
  if (!current.ok) return { ok: false, kind: 'build', failure: current }
  if (current.integrity !== artifactIntegrity) {
    return { ok: false, kind: 'drift', expected: artifactIntegrity, observed: current.integrity }
  }
  return { ok: true }
}
