/**
 * Packed-artifact coverage for the SDK's dependency invariant.
 *
 * `@agent-facets/adapter` is the one package third-party adapter authors
 * install. Its published declarations inline every workspace type they
 * reference — `@agent-facets/common` for the asset primitives, and
 * `@agent-facets/protocol`'s portable MCP declaration — so an author needs
 * neither package, and neither package's own dependencies.
 *
 * That invariant is invisible in source: it holds or breaks purely as a
 * function of how the declaration bundler resolves a type. It broke once
 * already, when the MCP declaration type was inferred from an arktype schema
 * and the inferred form carried a deep `import("arktype/internal/...")` node
 * into the emitted declarations. This test is the tripwire.
 *
 * Requires `bun run build` first — wired via the `test:e2e` script.
 */
import { expect, test } from 'bun:test'
import { join } from 'node:path'
// Reached by path rather than by package specifier on purpose. The test kit
// already depends on this package, so declaring the reverse edge would make the
// two mutually dependent and the task graph cyclic. Both scanners still have
// exactly one implementation, and it lives beside the adapters that share it —
// as does their own coverage, which needs no build output.
import { declarationReferences, runtimeModuleSpecifiers } from '../../../adapter-test-kit/src/index.ts'

const DIST_DIR = join(import.meta.dir, '../../dist')

const ENTRIES = ['index', 'api-version', 'plugin-registration', 'terminal']

async function emitted(suffix: string): Promise<string[]> {
  const names: string[] = []
  for await (const name of new Bun.Glob(`*${suffix}`).scan({ cwd: DIST_DIR })) names.push(name)
  return names.toSorted()
}

test('every published entry emits both a bundle and a declaration', async () => {
  const javascript = await emitted('.mjs')
  const declarations = await emitted('.d.mts')
  for (const entry of ENTRIES) {
    expect(javascript).toContain(`${entry}.mjs`)
    expect(declarations).toContain(`${entry}.d.mts`)
  }
})

test('published declarations reach only emitted sibling declarations', async () => {
  // The declaration bundler shares types across entries in hashed chunks, so
  // names are not fixed. What is fixed: every reference is a relative import
  // whose `.mjs` specifier has a real `.d.mts` sibling — nothing external.
  const declarations = new Set(await emitted('.d.mts'))
  expect(declarations.size).toBeGreaterThanOrEqual(ENTRIES.length)
  for (const name of declarations) {
    const text = await Bun.file(join(DIST_DIR, name)).text()
    for (const reference of declarationReferences(text)) {
      expect({ name, kind: reference.kind }).toEqual({ name, kind: 'import' })
      expect(reference.text.startsWith('./')).toBe(true)
      expect(reference.text.endsWith('.mjs')).toBe(true)
      const sibling = `${reference.text.slice(2, -'.mjs'.length)}.d.mts`
      expect({ name, sibling, exists: declarations.has(sibling) }).toEqual({ name, sibling, exists: true })
    }
  }
})

test('published JavaScript closes over its own chunks with no workspace or validator runtime', async () => {
  const bundles = new Set(await emitted('.mjs'))
  expect(bundles.size).toBeGreaterThanOrEqual(ENTRIES.length)
  for (const name of bundles) {
    const source = await Bun.file(join(DIST_DIR, name)).text()
    for (const specifier of runtimeModuleSpecifiers(source)) {
      if (specifier.startsWith('.')) {
        // A relative import must land on an emitted sibling.
        expect({ name, specifier, exists: bundles.has(specifier.replace(/^\.\//, '')) }).toEqual({
          name,
          specifier,
          exists: true,
        })
      } else {
        // `yaml` is the SDK's one declared runtime dependency; node builtins
        // are always fair game. Anything else means a workspace package or one
        // of its dependencies escaped bundling.
        expect({ name, specifier, allowed: specifier === 'yaml' || specifier.startsWith('node:') }).toEqual({
          name,
          specifier,
          allowed: true,
        })
      }
    }
  }
})

test('the api-version entry stays dependency-free', async () => {
  // Release tooling imports this entry by relative path with no node_modules
  // resolution available, so it must not reach for anything. Its declarations
  // may share a hashed sibling chunk with the main entry, but that chunk must
  // itself reach nothing, and the runtime entry reaches nothing at all.
  const declarations = await Bun.file(join(DIST_DIR, 'api-version.d.mts')).text()
  const chunks = declarationReferences(declarations).map((reference) => reference.text)
  for (const chunk of chunks) {
    expect(chunk).toMatch(/^\.\/api-version(-[\w-]+)?\.mjs$/)
    const chunkText = await Bun.file(join(DIST_DIR, `${chunk.slice(2, -'.mjs'.length)}.d.mts`)).text()
    expect(declarationReferences(chunkText)).toEqual([])
  }
  const bundle = await Bun.file(join(DIST_DIR, 'api-version.mjs')).text()
  expect(runtimeModuleSpecifiers(bundle)).toEqual([])
})

test('the terminal entry stays dependency-free', async () => {
  // The CLI imports this one to render a value safely. Reaching it through the
  // full SDK entry would pull the whole module graph in for a string function,
  // so the subpath only earns its keep while it resolves nothing at all —
  // not even a Node builtin.
  const declarations = await Bun.file(join(DIST_DIR, 'terminal.d.mts')).text()
  expect(declarationReferences(declarations)).toEqual([])
  const bundle = await Bun.file(join(DIST_DIR, 'terminal.mjs')).text()
  expect(runtimeModuleSpecifiers(bundle)).toEqual([])
})
