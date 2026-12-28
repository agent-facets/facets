import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runBuildPipeline } from '../../build/pipeline.ts'
import { verifyPublishSource } from '../verify-publish-source.ts'

const originalFacetDir = process.env.FACET_DIR
let root: string
let facetDir: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'facet-source-test-'))
  facetDir = mkdtempSync(join(tmpdir(), 'facet-source-home-'))
  process.env.FACET_DIR = facetDir
  mkdirSync(join(root, 'skills/greet'), { recursive: true })
  writeFileSync(
    join(root, 'facet.json'),
    JSON.stringify({ name: 'test-facet', version: '1.0.0', skills: { greet: { description: 'greet' } } }),
  )
  writeFileSync(join(root, 'skills/greet/SKILL.md'), '# original')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(facetDir, { recursive: true, force: true })
  if (originalFacetDir === undefined) delete process.env.FACET_DIR
  else process.env.FACET_DIR = originalFacetDir
})

test('compares the source build without writing output and returns typed drift', async () => {
  const artifact = await runBuildPipeline(root)
  if (!artifact.ok) expect.unreachable()
  expect(await verifyPublishSource(root, artifact.integrity)).toEqual({ ok: true })
  writeFileSync(join(root, 'skills/greet/SKILL.md'), '# changed')
  const result = await verifyPublishSource(root, artifact.integrity)
  if (result.ok || result.kind !== 'drift') expect.unreachable()
  expect(result.expected).toBe(artifact.integrity)
  expect(result.observed).not.toBe(artifact.integrity)
  expect(existsSync(join(root, 'dist'))).toBe(false)
})

test('returns a typed build failure for missing source', async () => {
  rmSync(join(root, 'skills/greet/SKILL.md'))
  const result = await verifyPublishSource(root, 'sha256:unused')
  if (result.ok || result.kind !== 'build') expect.unreachable()
  expect(result.failure.kind).toBe('validation')
  expect(existsSync(join(root, 'dist'))).toBe(false)
})
