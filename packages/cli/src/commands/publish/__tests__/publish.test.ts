import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WireAuthMeResponse } from '@agent-facets/engine'
import * as engine from '@agent-facets/engine'
import { buildArtifactPath, fixtures, uncappedGunzip } from '@agent-facets/engine'
import { parseFacetArchive, validateFacetArchive } from '@agent-facets/protocol'
import { captureStderr, captureStdout } from '../../../__tests__/helpers/capture-std.ts'
import { withTTY } from '../../../__tests__/helpers/with-tty.ts'
import { buildFacetFixture, createFetchSpy } from './helpers.ts'

const ORIGINAL_FETCH = globalThis.fetch
const ORIGINAL_TOKEN = process.env.FACET_TOKEN
const ORIGINAL_FACET_DIR = process.env.FACET_DIR
const ORIGINAL_URL = process.env.FACET_REGISTRY_URL

let projectRoot: string
let facetDir: string
let originalCwd: string
const oauthProfile = {
  user_uuid: 'u-1',
  username: 'ada',
  email: 'ada@example.com',
  tier: 'pro',
  suspended: false,
  startup_experience: { kind: 'landing-only' },
  getting_started: { kind: 'unavailable' },
} satisfies WireAuthMeResponse
const realResolveRegistryCredential = engine.resolveRegistryCredential
let resolveBehavior: typeof realResolveRegistryCredential = realResolveRegistryCredential
let restoreResolver = () => {}

const { publishCommand } = await import('../index.ts')

// Module mocks: these stub the interactive prompt helpers and the
// build-view trampoline so tests can assert end-to-end publish behavior
// without mounting Ink or simulating keystrokes. The mocks are mutated
// per-test via the exported setters below.
let mockBuildMissingAnswer: boolean = false
let askToBuildMissingCalls = 0
let mockRebuildDriftedAnswer: boolean = false
let mockIdentityDriftDecision: 'build-new' | 'ship-existing' | 'cancel' = 'cancel'
let mockRunBuildViewBehavior: (projectRoot: string) => Promise<{ ok: boolean }> = async () => ({ ok: false })

mock.module('../build-offer.ts', () => ({
  askToBuildMissing: async () => {
    askToBuildMissingCalls++
    return mockBuildMissingAnswer
  },
  askToRebuildDrifted: async () => mockRebuildDriftedAnswer,
  askIdentityDriftDecision: async (
    _source: { name: string; version: string },
    _artifact: { name: string; version: string },
  ) => mockIdentityDriftDecision,
}))

mock.module('../run-build-view.ts', () => ({
  runBuildViewAndCapture: async (projectRoot: string) => mockRunBuildViewBehavior(projectRoot),
}))

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), 'facet-publish-test-'))
  // Point FACET_DIR at an empty temp dir so the credential resolver
  // never reads a real on-disk credentials file; the env token is the
  // credential under test.
  facetDir = mkdtempSync(join(tmpdir(), 'facet-publish-home-'))
  originalCwd = process.cwd()
  process.chdir(projectRoot)
  process.env.FACET_REGISTRY_URL = 'https://api.test'
  process.env.FACET_DIR = facetDir
  process.env.FACET_TOKEN = 'fct_pub_testtoken'
  // Reset mock state between tests
  mockBuildMissingAnswer = false
  askToBuildMissingCalls = 0
  mockRebuildDriftedAnswer = false
  mockIdentityDriftDecision = 'cancel'
  mockRunBuildViewBehavior = async () => ({ ok: false })
  resolveBehavior = realResolveRegistryCredential
  const mocked = spyOn(engine, 'resolveRegistryCredential').mockImplementation((options) => resolveBehavior(options))
  restoreResolver = () => mocked.mockRestore()
})

afterEach(() => {
  restoreResolver()
  process.chdir(originalCwd)
  rmSync(projectRoot, { recursive: true, force: true })
  rmSync(facetDir, { recursive: true, force: true })
  globalThis.fetch = ORIGINAL_FETCH
  restoreEnv('FACET_TOKEN', ORIGINAL_TOKEN)
  restoreEnv('FACET_DIR', ORIGINAL_FACET_DIR)
  restoreEnv('FACET_REGISTRY_URL', ORIGINAL_URL)
})

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

/**
 * Replace the runBuildView mock with a behavior that actually runs the
 * real build pipeline + writeBuildOutput, producing a real
 * `dist/<name>-<version>.facet` from whatever source is on disk. Used
 * by the "build offered and accepted" scenarios so the post-build
 * publish step has real bytes to verify.
 */
function mockRunBuildViewToActuallyBuild(): void {
  mockRunBuildViewBehavior = async (root) => {
    const { runBuildPipeline, writeBuildOutput } = await import('@agent-facets/engine')
    const result = await runBuildPipeline(root, [])
    if (!result.ok) return { ok: false }
    await writeBuildOutput(result, root)
    return { ok: true }
  }
}

function pauseMissingArtifactBuild() {
  writeFileSync(
    join(projectRoot, 'facet.json'),
    JSON.stringify({ name: 'cowsay', version: '0.1.0', commands: { cowsay: { description: 'ascii cow' } } }),
  )
  mkdirSync(join(projectRoot, 'commands'))
  writeFileSync(join(projectRoot, 'commands/cowsay.md'), '# cowsay\n\nascii cow')
  mockBuildMissingAnswer = true
  mockRunBuildViewToActuallyBuild()
  const build = mockRunBuildViewBehavior
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  mockRunBuildViewBehavior = async (root) => {
    started.resolve()
    await resume.promise
    return build(root)
  }
  return { started: started.promise, resume: resume.resolve }
}

describe('publishCommand — happy path', () => {
  test('built artifact matches source: verifies and uploads, returns 0', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n\nrender an ascii cow' },
    })
    const spy = createFetchSpy(
      () =>
        new Response(JSON.stringify(fixtures.publishResponse()), {
          status: 201,
        }),
    )
    globalThis.fetch = spy.fetch

    const { result, stdout } = await captureStdout(() => publishCommand.run([], {}))

    expect(result).toBe(0)
    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    expect(call.url).toBe('https://api.test/v0/facets/cowsay/versions')
    expect(call.headers.authorization).toBe('Bearer fct_pub_testtoken')
    expect(call.headers['content-type']).toBe('application/gzip')
    // The uploaded body MUST be a valid two-layer .facet — parses
    // through the protocol's archive reader, has a build manifest.
    const parsed = parseFacetArchive(call.body)
    if (!parsed.ok) expect.unreachable()
    expect(parsed.data.manifest.manifest.archive).toBe('archive.tar.gz')
    expect(parsed.data.manifest.manifest.integrity).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(stdout).toContain('Published cowsay@0.1.0')
  })
})

describe('publishCommand — selected browser session', () => {
  test('renews an expired bearer after a paused accepted build, then uploads the fresh bearer', async () => {
    const paused = pauseMissingArtifactBuild()
    const originalBearer = 'expired-publish-bearer-canary'
    const freshBearer = 'renewed-publish-bearer-canary'
    let expired = false
    let resolutions = 0
    resolveBehavior = async () => {
      resolutions++
      if (resolutions > 1) expect(expired).toBe(true)
      return {
        ok: true,
        value: {
          source: 'oauth',
          token: expired ? freshBearer : originalBearer,
          registryOrigin: 'https://api.test',
          profile: oauthProfile,
        },
      }
    }
    const spy = createFetchSpy(
      (request) =>
        new Response(JSON.stringify(fixtures.publishResponse()), {
          status: request.headers.get('authorization') === `Bearer ${freshBearer}` ? 201 : 401,
        }),
    )
    globalThis.fetch = spy.fetch
    const running = withTTY(true, () => captureStderr(() => captureStdout(() => publishCommand.run([], {}))))
    await paused.started
    try {
      expect(resolutions).toBe(1)
      expect(spy.calls).toHaveLength(0)
      expired = true
    } finally {
      paused.resume()
    }
    const {
      result: { result, stdout },
      stderr,
    } = await running
    expect(result).toBe(0)
    expect(resolutions).toBe(2)
    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    expect(call.headers.authorization).toBe(`Bearer ${freshBearer}`)
    expect(call.url).toBe('https://api.test/v0/facets/cowsay/versions')
    const verified = await validateFacetArchive(call.body, { gunzip: uncappedGunzip })
    if (!verified.ok) expect.unreachable()
    expect(verified.data.facetManifest.name).toBe('cowsay')
    expect(stdout + stderr).not.toContain(originalBearer)
    expect(stdout + stderr).not.toContain(freshBearer)
  })

  const lateFailures: Array<{
    name: string
    credential: Awaited<ReturnType<typeof realResolveRegistryCredential>>
    guidance: string
  }> = [
    {
      name: 'changed verified UUID',
      credential: {
        ok: true,
        value: {
          source: 'oauth',
          token: 'late-bearer-canary',
          registryOrigin: 'https://api.test',
          profile: { ...oauthProfile, user_uuid: 'u-2' },
        },
      },
      guidance: 'sign-in changed',
    },
    {
      name: 'changed origin',
      credential: {
        ok: true,
        value: {
          source: 'oauth',
          token: 'late-bearer-canary',
          registryOrigin: 'https://other.invalid',
          profile: oauthProfile,
        },
      },
      guidance: 'sign-in changed',
    },
    {
      name: 'changed to environment PAT',
      credential: { ok: true, value: { source: 'env', token: 'late-pat-canary' } },
      guidance: 'sign-in changed',
    },
    {
      name: 'changed to file PAT',
      credential: { ok: true, value: { source: 'file', token: 'late-pat-canary' } },
      guidance: 'sign-in changed',
    },
    { name: 'removed session', credential: { ok: true, value: { source: 'absent' } }, guidance: 'sign-in changed' },
    {
      name: 'renewal error',
      credential: { ok: false, error: { code: 'REFRESH_UNAVAILABLE', reason: 'transient' } },
      guidance: 'sign-in could not be renewed',
    },
  ]

  test.each(lateFailures)('$name after a paused build fails closed without any publish POST', async ({
    credential,
    guidance,
  }) => {
    const paused = pauseMissingArtifactBuild()
    let resolutions = 0
    resolveBehavior = async () => {
      resolutions++
      return resolutions === 1
        ? {
            ok: true,
            value: {
              source: 'oauth',
              token: 'original-bearer-canary',
              registryOrigin: 'https://api.test',
              profile: oauthProfile,
            },
          }
        : credential
    }
    const spy = createFetchSpy(() => new Response(JSON.stringify(fixtures.publishResponse()), { status: 201 }))
    globalThis.fetch = spy.fetch
    const running = withTTY(true, () => captureStderr(() => captureStdout(() => publishCommand.run([], {}))))
    await paused.started
    try {
      expect(resolutions).toBe(1)
      expect(spy.calls).toHaveLength(0)
    } finally {
      paused.resume()
    }
    const {
      result: { result, stdout },
      stderr,
    } = await running
    expect(result).toBe(1)
    expect(resolutions).toBe(2)
    expect(spy.calls).toHaveLength(0)
    expect(stderr).toContain(guidance)
    expect(stdout + stderr).not.toContain('original-bearer-canary')
    expect(stdout + stderr).not.toContain('late-bearer-canary')
    expect(stdout + stderr).not.toContain('late-pat-canary')
  })

  const patSources: Array<'env' | 'file'> = ['env', 'file']
  test.each(patSources)('initial %s PAT resolves once across a paused build', async (source) => {
    const paused = pauseMissingArtifactBuild()
    let resolutions = 0
    resolveBehavior = async () => {
      resolutions++
      return { ok: true, value: { source, token: 'initial-pat-canary' } }
    }
    const spy = createFetchSpy(() => new Response(JSON.stringify(fixtures.publishResponse()), { status: 201 }))
    globalThis.fetch = spy.fetch
    const running = withTTY(true, () => captureStdout(() => publishCommand.run([], {})))
    await paused.started
    paused.resume()
    const { result, stdout } = await running
    expect(result).toBe(0)
    expect(resolutions).toBe(1)
    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    expect(call.headers.authorization).toBe('Bearer initial-pat-canary')
    expect(stdout).not.toContain('initial-pat-canary')
  })

  test('binds the frozen OAuth origin and bearer despite registry ENV drift', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    const bearer = 'oauth-bearer-canary'
    resolveBehavior = async () => {
      process.env.FACET_REGISTRY_URL = 'https://changed.invalid'
      return {
        ok: true,
        value: {
          source: 'oauth',
          token: bearer,
          registryOrigin: 'https://api.test',
          profile: oauthProfile,
        },
      }
    }
    const transport: Array<{ redirect: RequestInit['redirect']; credentials: RequestInit['credentials'] }> = []
    const spy = createFetchSpy(() => new Response(JSON.stringify(fixtures.publishResponse()), { status: 201 }))
    const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      transport.push({ redirect: init?.redirect, credentials: init?.credentials })
      return spy.fetch(input, init)
    }
    globalThis.fetch = Object.assign(fetcher, { preconnect: spy.fetch.preconnect })

    const { result, stdout } = await captureStdout(() => publishCommand.run([], {}))
    expect(result).toBe(0)
    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    expect(call.url).toBe('https://api.test/v0/facets/cowsay/versions')
    expect(call.headers.authorization).toBe(`Bearer ${bearer}`)
    expect(transport).toEqual([{ redirect: 'error', credentials: 'omit' }])
    expect(stdout).not.toContain(bearer)
  })

  test('failed refresh sends no publish POST and renders only typed guidance', async () => {
    pauseMissingArtifactBuild()
    let builds = 0
    mockRunBuildViewBehavior = async () => {
      builds++
      return { ok: false }
    }
    resolveBehavior = async () => ({ ok: false, error: { code: 'REFRESH_UNAVAILABLE', reason: 'transient' } })
    const spy = createFetchSpy()
    globalThis.fetch = spy.fetch

    const { result, stderr } = await withTTY(true, () => captureStderr(() => publishCommand.run([], {})))
    expect(result).toBe(1)
    expect(builds).toBe(0)
    expect(spy.calls).toHaveLength(0)
    expect(stderr).toContain('sign-in')
    expect(stderr).not.toContain('oauth-bearer-canary')
  })

  test('a rejected OAuth publish POST is not replayed', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    resolveBehavior = async () => ({
      ok: true,
      value: {
        source: 'oauth',
        token: 'oauth-bearer-canary',
        registryOrigin: 'https://api.test',
        profile: oauthProfile,
      },
    })
    const spy = createFetchSpy(() => new Response(JSON.stringify(fixtures.apiError()), { status: 401 }))
    globalThis.fetch = spy.fetch

    const { result } = await captureStderr(() => publishCommand.run([], {}))
    expect(result).toBe(1)
    expect(spy.calls).toHaveLength(1)
  })
})

describe('publishCommand — missing artifact', () => {
  test('TTY, user accepts build offer: builds, uploads, returns 0', async () => {
    // Set up source files but no dist/ — this is the "never built"
    // case the build-offer is designed for.
    writeFileSync(
      join(projectRoot, 'facet.json'),
      JSON.stringify({
        name: 'cowsay',
        version: '0.1.0',
        commands: { cowsay: { description: 'ascii cow' } },
      }),
    )
    mkdirSync(join(projectRoot, 'commands'), { recursive: true })
    writeFileSync(join(projectRoot, 'commands/cowsay.md'), '# cowsay\n\nascii cow')
    mockBuildMissingAnswer = true
    mockRunBuildViewToActuallyBuild()
    const spy = createFetchSpy(
      () =>
        new Response(JSON.stringify(fixtures.publishResponse()), {
          status: 201,
        }),
    )
    globalThis.fetch = spy.fetch

    const { result } = await withTTY(true, () => captureStdout(() => publishCommand.run([], {})))

    expect(result).toBe(0)
    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    const parsed = parseFacetArchive(call.body)
    if (!parsed.ok) expect.unreachable()
    expect(parsed.data.manifest.manifest.archive).toBe('archive.tar.gz')
  })

  test('TTY, user declines build offer: aborts non-zero, no fetch', async () => {
    writeFileSync(
      join(projectRoot, 'facet.json'),
      JSON.stringify({
        name: 'cowsay',
        version: '0.1.0',
        commands: { cowsay: { description: 'ascii cow' } },
      }),
    )
    mkdirSync(join(projectRoot, 'commands'), { recursive: true })
    writeFileSync(join(projectRoot, 'commands/cowsay.md'), '# cowsay\n')
    mockBuildMissingAnswer = false // decline
    const spy = createFetchSpy()
    globalThis.fetch = spy.fetch

    const { result, stderr } = await withTTY(true, () => captureStderr(() => publishCommand.run([], {})))

    expect(result).toBe(1)
    expect(spy.calls).toHaveLength(0)
    expect(stderr).toContain('nothing to publish')
  })

  test('non-TTY: fails non-zero with "facet build" hint, no fetch, no prompt', async () => {
    writeFileSync(
      join(projectRoot, 'facet.json'),
      JSON.stringify({
        name: 'cowsay',
        version: '0.1.0',
        commands: { cowsay: { description: 'ascii cow' } },
      }),
    )
    mkdirSync(join(projectRoot, 'commands'), { recursive: true })
    writeFileSync(join(projectRoot, 'commands/cowsay.md'), '# cowsay\n')
    const spy = createFetchSpy()
    globalThis.fetch = spy.fetch

    const { result, stderr } = await withTTY(false, () => captureStderr(() => publishCommand.run([], {})))

    expect(result).toBe(1)
    expect(spy.calls).toHaveLength(0)
    expect(stderr).toContain('no built artifact')
    expect(stderr).toContain('facet build')
  })
})

describe('publishCommand — content drift', () => {
  // Content drift: same name + version, different manifest content
  // (e.g., the user edited `description` without rebuilding). Two
  // options in TTY: rebuild and publish, or publish existing as-is.
  test('TTY, user accepts rebuild offer: rebuilds, uploads new', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      description: 'old description',
      commands: { cowsay: '# cowsay\n' },
    })
    const manifest = JSON.parse(readFileSync(join(projectRoot, 'facet.json'), 'utf8')) as {
      description: string
    }
    manifest.description = 'new description'
    writeFileSync(join(projectRoot, 'facet.json'), JSON.stringify(manifest, null, 2))
    mockRebuildDriftedAnswer = true
    mockRunBuildViewToActuallyBuild()
    const spy = createFetchSpy(
      () =>
        new Response(JSON.stringify(fixtures.publishResponse()), {
          status: 201,
        }),
    )
    globalThis.fetch = spy.fetch
    // Capture the original bytes before the rebuild so we can assert
    // the upload is the NEW bytes, not the old.
    const distPath = buildArtifactPath(projectRoot, 'cowsay', '0.1.0')
    const originalBytes = new Uint8Array(await Bun.file(distPath).bytes())

    const { result } = await withTTY(true, () => captureStdout(() => publishCommand.run([], {})))

    expect(result).toBe(0)
    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    // Uploaded bytes must differ from the original (rebuild produced new bytes
    // because the embedded facet.json now contains the new description).
    const rebuiltBytes = new Uint8Array(await Bun.file(distPath).bytes())
    expect(rebuiltBytes).not.toEqual(originalBytes)
    expect(call.body).toEqual(rebuiltBytes)
  })

  test('TTY, user declines rebuild offer: uploads existing drifted artifact', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      description: 'old description',
      commands: { cowsay: '# cowsay\n' },
    })
    const manifest = JSON.parse(readFileSync(join(projectRoot, 'facet.json'), 'utf8')) as {
      description: string
    }
    manifest.description = 'new description'
    writeFileSync(join(projectRoot, 'facet.json'), JSON.stringify(manifest, null, 2))
    mockRebuildDriftedAnswer = false // decline
    const spy = createFetchSpy(
      () =>
        new Response(JSON.stringify(fixtures.publishResponse()), {
          status: 201,
        }),
    )
    globalThis.fetch = spy.fetch
    const distPath = buildArtifactPath(projectRoot, 'cowsay', '0.1.0')
    const originalBytes = new Uint8Array(await Bun.file(distPath).bytes())

    const { result } = await withTTY(true, () => captureStdout(() => publishCommand.run([], {})))

    expect(result).toBe(0)
    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    // The uploaded body is the EXISTING (drifted) archive, unchanged.
    expect(call.body).toEqual(originalBytes)
  })

  test('non-TTY: warns to stderr and uploads existing drifted artifact, no prompt', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      description: 'old description',
      commands: { cowsay: '# cowsay\n' },
    })
    const manifest = JSON.parse(readFileSync(join(projectRoot, 'facet.json'), 'utf8')) as {
      description: string
    }
    manifest.description = 'new description'
    writeFileSync(join(projectRoot, 'facet.json'), JSON.stringify(manifest, null, 2))
    const spy = createFetchSpy(
      () =>
        new Response(JSON.stringify(fixtures.publishResponse()), {
          status: 201,
        }),
    )
    globalThis.fetch = spy.fetch
    const distPath = buildArtifactPath(projectRoot, 'cowsay', '0.1.0')
    const originalBytes = new Uint8Array(await Bun.file(distPath).bytes())

    const { result, stderr } = await withTTY(false, () => captureStderr(() => publishCommand.run([], {})))

    expect(result).toBe(0)
    expect(spy.calls).toHaveLength(1)
    expect(stderr).toContain('out of date')
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    expect(call.body).toEqual(originalBytes)
  })

  test('scoped facet, non-TTY content drift: warns and uploads via the scoped route', async () => {
    // Exercises the scoped build-output fix (nested dist/ path), name-agnostic
    // drift detection, and the scoped upload route together.
    await buildFacetFixture(projectRoot, {
      name: '@acme/cowsay',
      version: '0.1.0',
      description: 'old description',
      commands: { cowsay: '# cowsay\n' },
    })
    const manifest = JSON.parse(readFileSync(join(projectRoot, 'facet.json'), 'utf8')) as { description: string }
    manifest.description = 'new description'
    writeFileSync(join(projectRoot, 'facet.json'), JSON.stringify(manifest, null, 2))
    const spy = createFetchSpy(
      () => new Response(JSON.stringify(fixtures.publishResponse({ name: '@acme/cowsay' })), { status: 201 }),
    )
    globalThis.fetch = spy.fetch
    const distPath = buildArtifactPath(projectRoot, '@acme/cowsay', '0.1.0')
    const originalBytes = new Uint8Array(await Bun.file(distPath).bytes())

    const { result, stderr } = await withTTY(false, () => captureStderr(() => publishCommand.run([], {})))

    expect(result).toBe(0)
    expect(stderr).toContain('out of date')
    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    // Drifted-but-existing artifact uploaded unchanged, via the scoped route.
    expect(call.body).toEqual(originalBytes)
    expect(call.url).toBe('https://api.test/v0/facets/%40acme/cowsay/versions')
    expect(call.url).not.toContain('%2F')
  })
})

describe('publishCommand — privacy drift', () => {
  // Privacy drift: the author edits the manifest's `private` field after
  // building, without changing name or version. Privacy is manifest content,
  // so this routes through the existing content-drift path. These tests prove
  // (a) a privacy edit is detected as content drift, (b) declining rebuild
  // ships the existing artifact's embedded privacy unchanged, and (c) accepting
  // rebuild produces fresh bytes carrying the new privacy value.

  /** Read the embedded facet manifest's privacy field out of uploaded `.facet` bytes. */
  async function embeddedPrivate(archiveBytes: Uint8Array): Promise<boolean | undefined> {
    const verified = await validateFacetArchive(archiveBytes, { gunzip: uncappedGunzip })
    if (!verified.ok) expect.unreachable()
    return verified.data.facetManifest.private
  }

  test('TTY, privacy edit, declines rebuild: uploads existing artifact, embedded privacy unchanged', async () => {
    // Build a public (no `private`) artifact, then add `private: true` to source.
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    const manifest = JSON.parse(readFileSync(join(projectRoot, 'facet.json'), 'utf8')) as Record<string, unknown>
    manifest.private = true
    writeFileSync(join(projectRoot, 'facet.json'), JSON.stringify(manifest, null, 2))
    mockRebuildDriftedAnswer = false // decline rebuild → ship existing
    const spy = createFetchSpy(() => new Response(JSON.stringify(fixtures.publishResponse()), { status: 201 }))
    globalThis.fetch = spy.fetch
    const distPath = buildArtifactPath(projectRoot, 'cowsay', '0.1.0')
    const originalBytes = new Uint8Array(await Bun.file(distPath).bytes())

    const { result } = await withTTY(true, () => captureStdout(() => publishCommand.run([], {})))

    expect(result).toBe(0)
    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    // Existing artifact uploaded unchanged — publish did NOT rewrite the
    // embedded privacy declaration to match the edited source.
    expect(call.body).toEqual(originalBytes)
    // The shipped artifact has no embedded `private` (it was built before the edit).
    expect(await embeddedPrivate(call.body)).toBeUndefined()
  })

  test('non-TTY, privacy edit: warns about content drift and ships existing artifact unchanged', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    const manifest = JSON.parse(readFileSync(join(projectRoot, 'facet.json'), 'utf8')) as Record<string, unknown>
    manifest.private = true
    writeFileSync(join(projectRoot, 'facet.json'), JSON.stringify(manifest, null, 2))
    const spy = createFetchSpy(() => new Response(JSON.stringify(fixtures.publishResponse()), { status: 201 }))
    globalThis.fetch = spy.fetch
    const distPath = buildArtifactPath(projectRoot, 'cowsay', '0.1.0')
    const originalBytes = new Uint8Array(await Bun.file(distPath).bytes())

    const { result, stderr } = await withTTY(false, () => captureStderr(() => publishCommand.run([], {})))

    expect(result).toBe(0)
    expect(spy.calls).toHaveLength(1)
    // Content-drift warning (not identity drift).
    expect(stderr).toContain('out of date')
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    expect(call.body).toEqual(originalBytes)
  })

  test('TTY, privacy edit, accepts rebuild: uploads fresh bytes with new embedded privacy', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    const manifest = JSON.parse(readFileSync(join(projectRoot, 'facet.json'), 'utf8')) as Record<string, unknown>
    manifest.private = true
    writeFileSync(join(projectRoot, 'facet.json'), JSON.stringify(manifest, null, 2))
    mockRebuildDriftedAnswer = true // accept rebuild
    mockRunBuildViewToActuallyBuild()
    const spy = createFetchSpy(() => new Response(JSON.stringify(fixtures.publishResponse()), { status: 201 }))
    globalThis.fetch = spy.fetch
    const distPath = buildArtifactPath(projectRoot, 'cowsay', '0.1.0')
    const originalBytes = new Uint8Array(await Bun.file(distPath).bytes())

    const { result } = await withTTY(true, () => captureStdout(() => publishCommand.run([], {})))

    expect(result).toBe(0)
    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    // Rebuild produced new bytes (embedded facet.json now carries private: true).
    expect(call.body).not.toEqual(originalBytes)
    expect(await embeddedPrivate(call.body)).toBe(true)
  })
})

describe('publishCommand — identity drift', () => {
  // Identity drift: built artifact's embedded name OR version differs
  // from source. Three options in TTY: build new + publish, publish
  // existing as-is, or cancel. This is the version-bump-forgot-to-rebuild
  // case (e.g. the cowsay@0.1.2 → 0.1.3 situation that triggered D8).
  test('TTY, user chooses build-new: builds source, uploads new', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    // Bump version in source — dist/ now has cowsay-0.1.0.facet but source
    // says 0.1.1. Discovery finds the old artifact, comparator reports
    // identity drift (version differs).
    const manifest = JSON.parse(readFileSync(join(projectRoot, 'facet.json'), 'utf8')) as { version: string }
    manifest.version = '0.1.1'
    writeFileSync(join(projectRoot, 'facet.json'), JSON.stringify(manifest, null, 2))
    mockIdentityDriftDecision = 'build-new'
    mockRunBuildViewToActuallyBuild()
    const spy = createFetchSpy(
      () =>
        new Response(JSON.stringify(fixtures.publishResponse({ version: '0.1.1' })), {
          status: 201,
        }),
    )
    globalThis.fetch = spy.fetch

    const { result } = await withTTY(true, () => captureStdout(() => publishCommand.run([], {})))

    expect(result).toBe(0)
    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    // The freshly built artifact at 0.1.1 was uploaded.
    const newDistPath = buildArtifactPath(projectRoot, 'cowsay', '0.1.1')
    const newBytes = new Uint8Array(await Bun.file(newDistPath).bytes())
    expect(call.body).toEqual(newBytes)
    // Build-side invariant: writeBuildOutput purges dist/, so only the
    // new artifact should exist.
    const oldDistPath = buildArtifactPath(projectRoot, 'cowsay', '0.1.0')
    expect(await Bun.file(oldDistPath).exists()).toBe(false)
  })

  test('TTY, user chooses ship-existing: uploads existing artifact under its embedded identity', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    const manifest = JSON.parse(readFileSync(join(projectRoot, 'facet.json'), 'utf8')) as { version: string }
    manifest.version = '0.1.1'
    writeFileSync(join(projectRoot, 'facet.json'), JSON.stringify(manifest, null, 2))
    mockIdentityDriftDecision = 'ship-existing'
    const spy = createFetchSpy(
      () =>
        new Response(JSON.stringify(fixtures.publishResponse()), {
          status: 201,
        }),
    )
    globalThis.fetch = spy.fetch
    const oldDistPath = buildArtifactPath(projectRoot, 'cowsay', '0.1.0')
    const oldBytes = new Uint8Array(await Bun.file(oldDistPath).bytes())

    const { result, stdout } = await withTTY(true, () => captureStdout(() => publishCommand.run([], {})))

    expect(result).toBe(0)
    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    // Uploaded the existing artifact unchanged.
    expect(call.body).toEqual(oldBytes)
    // Upload address used the artifact's own (older) version.
    expect(stdout).toContain('Published cowsay@0.1.0')
    // The existing dist/ file is still on disk (not rebuilt).
    expect(await Bun.file(oldDistPath).exists()).toBe(true)
  })

  test('TTY, user cancels: no fetch, exits non-zero', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    const manifest = JSON.parse(readFileSync(join(projectRoot, 'facet.json'), 'utf8')) as { version: string }
    manifest.version = '0.1.1'
    writeFileSync(join(projectRoot, 'facet.json'), JSON.stringify(manifest, null, 2))
    mockIdentityDriftDecision = 'cancel'
    const spy = createFetchSpy()
    globalThis.fetch = spy.fetch

    const { result, stderr } = await withTTY(true, () => captureStderr(() => publishCommand.run([], {})))

    expect(result).toBe(1)
    expect(spy.calls).toHaveLength(0)
    expect(stderr).toContain('cancelled')
  })

  test('non-TTY: warns and uploads existing artifact, no prompt', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    const manifest = JSON.parse(readFileSync(join(projectRoot, 'facet.json'), 'utf8')) as { version: string }
    manifest.version = '0.1.1'
    writeFileSync(join(projectRoot, 'facet.json'), JSON.stringify(manifest, null, 2))
    const spy = createFetchSpy(
      () =>
        new Response(JSON.stringify(fixtures.publishResponse()), {
          status: 201,
        }),
    )
    globalThis.fetch = spy.fetch
    const oldDistPath = buildArtifactPath(projectRoot, 'cowsay', '0.1.0')
    const oldBytes = new Uint8Array(await Bun.file(oldDistPath).bytes())

    const { result, stderr } = await withTTY(false, () => captureStderr(() => publishCommand.run([], {})))

    expect(result).toBe(0)
    expect(spy.calls).toHaveLength(1)
    // The non-TTY warning mentions the identity-drift summary.
    expect(stderr).toContain('cowsay@0.1.0')
    expect(stderr).toContain('cowsay@0.1.1')
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    expect(call.body).toEqual(oldBytes)
  })
})

describe('publishCommand — artifact verification failure', () => {
  test('garbage on disk where dist/*.facet should be: fails non-zero, no fetch', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    // Overwrite the built artifact with garbage so verification fails.
    const distPath = buildArtifactPath(projectRoot, 'cowsay', '0.1.0')
    writeFileSync(distPath, Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]))
    const spy = createFetchSpy()
    globalThis.fetch = spy.fetch

    const { result, stderr } = await captureStderr(() => publishCommand.run([], {}))

    expect(result).toBe(1)
    expect(spy.calls).toHaveLength(0)
    expect(stderr.toLowerCase()).toMatch(/(verification|invalid|archive)/)
  })
})

describe('publishCommand — embedded identity', () => {
  test('successful publish reports the artifact identity on stdout', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    const spy = createFetchSpy(
      () =>
        new Response(JSON.stringify(fixtures.publishResponse()), {
          status: 201,
        }),
    )
    globalThis.fetch = spy.fetch

    const { result, stdout } = await captureStdout(() => publishCommand.run([], {}))

    expect(result).toBe(0)
    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    expect(call.url).toBe('https://api.test/v0/facets/cowsay/versions')
    // The success line is composed from the verified embedded
    // facetManifest's name and version. If a future change read these
    // off the source manifest instead, this assertion would still pass
    // under the natural flow (source == embedded here) — but the test
    // documents the codepath the invariant lives on.
    expect(stdout).toContain('Published cowsay@0.1.0')
  })
})

describe('publishCommand — registry interaction (preserved scenarios)', () => {
  test('202 queued for review: treated as success, renders queue guidance, returns 0', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    const spy = createFetchSpy(() => new Response(JSON.stringify(fixtures.queuedForReview()), { status: 202 }))
    globalThis.fetch = spy.fetch

    const { result, stdout } = await captureStdout(() => publishCommand.run([], {}))

    expect(result).toBe(0)
    expect(stdout).toContain('submitted for review')
    expect(stdout).toContain('an admin will review your submission shortly')
  })

  test('scoped facet: uploads via the two-segment scoped route (no %2F)', async () => {
    // The facet identity grammar (FacetManifestSchema) accepts an unscoped
    // slug (`cowsay`) or a scoped `@scope/name` (`@acme/cowsay`); the legacy
    // bare-slash form (`acme/cowsay`) is no longer a valid manifest name.
    //
    // The publish client routes scoped names through the registry's
    // two-segment scoped route (`/v0/facets/{scope}/{name}/versions`) so the
    // scope `/` stays a literal path separator. The scope marker is its own
    // segment (`%40acme`) and the name is a separate segment (`cowsay`); the
    // slash between them is NOT percent-encoded to `%2F` (which the registry
    // rejects with E_INVALID_NAME).
    await buildFacetFixture(projectRoot, {
      name: '@acme/cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    const spy = createFetchSpy(
      () =>
        new Response(JSON.stringify(fixtures.publishResponse({ name: '@acme/cowsay' })), {
          status: 201,
        }),
    )
    globalThis.fetch = spy.fetch

    await captureStdout(() => publishCommand.run([], {}))

    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    expect(call.url).toBe('https://api.test/v0/facets/%40acme/cowsay/versions')
    expect(call.url).not.toContain('%2F')
  })

  test('413 (tarball too large): renders the registry error verbatim', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    const spy = createFetchSpy(
      () =>
        new Response(
          JSON.stringify(
            fixtures.apiError({
              code: 'E_TARBALL_TOO_LARGE',
              error: 'tarball exceeds the 5 MB size limit',
              fix: 'reduce the facet contents below 5 MB or split into multiple facets',
              docs_url: 'https://agentfacets.io/errors/E_TARBALL_TOO_LARGE',
            }),
          ),
          { status: 413 },
        ),
    )
    globalThis.fetch = spy.fetch

    const { result, stderr } = await captureStderr(() => publishCommand.run([], {}))

    expect(result).toBe(1)
    expect(stderr).toContain('tarball exceeds the 5 MB size limit')
    expect(stderr).toContain('reduce the facet contents below 5 MB')
  })

  test('409 E_VERSION_EXISTS: renders the registry error verbatim, no retry, no mutation', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    const spy = createFetchSpy(
      () =>
        new Response(
          JSON.stringify(
            fixtures.apiError({
              code: 'E_VERSION_EXISTS',
              error: 'version 0.1.0 already exists',
              fix: 'bump the version in facet.json and publish again',
              docs_url: 'https://agentfacets.io/errors/E_VERSION_EXISTS',
            }),
          ),
          { status: 409 },
        ),
    )
    globalThis.fetch = spy.fetch

    const { result, stderr } = await captureStderr(() => publishCommand.run([], {}))

    expect(result).toBe(1)
    expect(spy.calls).toHaveLength(1)
    expect(stderr).toContain('version 0.1.0 already exists')
    expect(stderr).toContain('bump the version in facet.json and publish again')
    // facet.json must be untouched
    const v = JSON.parse(readFileSync(join(projectRoot, 'facet.json'), 'utf8')) as { version: string }
    expect(v.version).toBe('0.1.0')
  })

  test('network failure: surfaces clean error and does not mutate facet.json', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof globalThis.fetch

    const { result, stderr } = await captureStderr(() => publishCommand.run([], {}))

    expect(result).toBe(1)
    expect(stderr).toContain('could not reach the registry')
    const v = JSON.parse(readFileSync(join(projectRoot, 'facet.json'), 'utf8')) as { version: string }
    expect(v.version).toBe('0.1.0')
  })
})

describe('publishCommand — pre-flight failures (preserved scenarios)', () => {
  test('no credential: fails before any HTTP call', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    delete process.env.FACET_TOKEN
    const spy = createFetchSpy()
    globalThis.fetch = spy.fetch

    const { result, stderr } = await captureStderr(() => publishCommand.run([], {}))

    expect(result).toBe(1)
    expect(spy.calls).toHaveLength(0)
    expect(stderr).toContain('not signed in')
    expect(stderr).toContain('facet login')
  })

  test('no facet.json in the target directory: clean error', async () => {
    // projectRoot is an empty temp dir (no manifest written).
    const { result, stderr } = await captureStderr(() => publishCommand.run([], {}))
    expect(result).toBe(1)
    expect(stderr.toLowerCase()).toContain('facet.json')
  })

  test('a directory argument targets that directory for publish', async () => {
    const sub = join(projectRoot, 'nested')
    mkdirSync(sub, { recursive: true })
    await buildFacetFixture(sub, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n' },
    })
    const spy = createFetchSpy(
      () =>
        new Response(JSON.stringify(fixtures.publishResponse()), {
          status: 201,
        }),
    )
    globalThis.fetch = spy.fetch

    const { result, stdout } = await captureStdout(() => publishCommand.run([sub], {}))

    expect(result).toBe(0)
    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    expect(call.url).toBe('https://api.test/v0/facets/cowsay/versions')
    expect(stdout).toContain('Published cowsay@0.1.0')
  })

  test('a non-existent directory argument errors cleanly', async () => {
    const { result, stderr } = await captureStderr(() => publishCommand.run(['does-not-exist'], {}))
    expect(result).toBe(1)
    expect(stderr.toLowerCase()).toContain('directory does not exist')
  })
})

describe('publishCommand — build/publish parity', () => {
  test('upload bytes are byte-identical to the on-disk dist/*.facet', async () => {
    const { distPath } = await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      commands: { cowsay: '# cowsay\n\nrender an ascii cow' },
      skills: { review: '# Review\n\nReview the diff.' },
    })
    const onDiskBytes = new Uint8Array(await Bun.file(distPath).bytes())
    const spy = createFetchSpy(
      () =>
        new Response(JSON.stringify(fixtures.publishResponse()), {
          status: 201,
        }),
    )
    globalThis.fetch = spy.fetch

    await captureStdout(() => publishCommand.run([], {}))

    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]
    if (call === undefined) expect.unreachable()
    // Byte-identical: publish uploaded what build produced, unchanged.
    expect(call.body).toEqual(onDiskBytes)
    // Structurally: the parsed build manifests match across both readings.
    const diskParsed = parseFacetArchive(onDiskBytes)
    const uploadParsed = parseFacetArchive(call.body)
    if (!diskParsed.ok || !uploadParsed.ok) expect.unreachable()
    expect(uploadParsed.data.manifest).toEqual(diskParsed.data.manifest)
  })
})

describe('publishCommand — strict source verification', () => {
  test('uploads matching source without changing the built artifact', async () => {
    const fixture = await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      skills: { greet: '# original' },
    })
    const spy = createFetchSpy()
    globalThis.fetch = spy.fetch
    const { result } = await captureStdout(() => publishCommand.run([], { strict: true }))
    expect(result).toBe(0)
    expect(spy.calls).toHaveLength(1)
    expect(spy.calls[0]?.body).toEqual(fixture.archiveBytes)
    expect(readFileSync(fixture.distPath).equals(Buffer.from(fixture.archiveBytes))).toBe(true)
  })

  for (const changed of ['skill', 'companion', 'readme', 'manifest'] as const) {
    test(`rejects changed ${changed} without uploading`, async () => {
      await buildFacetFixture(projectRoot, {
        name: 'cowsay',
        version: '0.1.0',
        skills: { greet: '# original' },
      })
      const manifestPath = join(projectRoot, 'facet.json')
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      manifest.skills.greet.files = ['script.sh']
      manifest.files = ['README.md']
      writeFileSync(manifestPath, JSON.stringify(manifest))
      writeFileSync(join(projectRoot, 'skills/greet/script.sh'), 'original script')
      writeFileSync(join(projectRoot, 'README.md'), 'original readme')
      const built = await engine.runBuildPipeline(projectRoot, [])
      if (!built.ok) expect.unreachable()
      await engine.writeBuildOutput(built, projectRoot)
      if (changed === 'skill') writeFileSync(join(projectRoot, 'skills/greet/SKILL.md'), '# changed')
      if (changed === 'companion') writeFileSync(join(projectRoot, 'skills/greet/script.sh'), 'changed script')
      if (changed === 'readme') writeFileSync(join(projectRoot, 'README.md'), 'changed readme')
      if (changed === 'manifest') writeFileSync(manifestPath, JSON.stringify({ ...manifest, description: 'changed' }))
      const spy = createFetchSpy()
      globalThis.fetch = spy.fetch
      const { result, stderr } = await captureStderr(() => publishCommand.run([], { strict: true }))
      expect(result).toBe(1)
      expect(stderr).toContain('built artifact does not match current source')
      expect(spy.calls).toHaveLength(0)
    })
  }

  test('default publish warns and uploads the existing artifact when a skill changes', async () => {
    const fixture = await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      skills: { greet: '# original' },
    })
    writeFileSync(join(projectRoot, 'skills/greet/SKILL.md'), '# changed')
    const spy = createFetchSpy()
    globalThis.fetch = spy.fetch
    const { result, stderr } = await captureStderr(() => publishCommand.run([], {}))
    expect(result).toBe(0)
    expect(stderr).toContain('current source differs from the built artifact')
    expect(stderr).toContain('publishing the existing artifact unchanged')
    expect(spy.calls).toHaveLength(1)
    expect(spy.calls[0]?.body).toEqual(fixture.archiveBytes)
  })

  test('default publish warns when source cannot be checked and still uploads', async () => {
    const fixture = await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      skills: { greet: '# original' },
    })
    rmSync(join(projectRoot, 'skills/greet/SKILL.md'))
    const spy = createFetchSpy()
    globalThis.fetch = spy.fetch
    const { result, stderr } = await captureStderr(() => publishCommand.run([], {}))
    expect(result).toBe(0)
    expect(stderr).toContain('could not compare current source')
    expect(spy.calls).toHaveLength(1)
    expect(spy.calls[0]?.body).toEqual(fixture.archiveBytes)
  })

  test('default publish does not warn when the source matches', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      skills: { greet: '# original' },
    })
    const spy = createFetchSpy()
    globalThis.fetch = spy.fetch
    const { result, stderr } = await captureStderr(() => publishCommand.run([], {}))
    expect(result).toBe(0)
    expect(stderr).not.toContain('warning:')
    expect(spy.calls).toHaveLength(1)
  })

  test('rejects a corrupt artifact without uploading', async () => {
    const fixture = await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      skills: { greet: '# original' },
    })
    writeFileSync(fixture.distPath, 'corrupt')
    const spy = createFetchSpy()
    globalThis.fetch = spy.fetch
    const { result, stderr } = await captureStderr(() => publishCommand.run([], { strict: true }))
    expect(result).toBe(1)
    expect(stderr).toContain('built artifact failed verification')
    expect(spy.calls).toHaveLength(0)
  })

  test('rejects missing source without uploading', async () => {
    await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      skills: { greet: '# original' },
    })
    rmSync(join(projectRoot, 'skills/greet/SKILL.md'))
    const spy = createFetchSpy()
    globalThis.fetch = spy.fetch
    const { result, stderr } = await captureStderr(() => publishCommand.run([], { strict: true }))
    expect(result).toBe(1)
    expect(stderr).toContain('cannot verify current source')
    expect(spy.calls).toHaveLength(0)
  })

  test('strict mode requires a built artifact without prompting', async () => {
    const fixture = await buildFacetFixture(projectRoot, {
      name: 'cowsay',
      version: '0.1.0',
      skills: { greet: '# original' },
    })
    rmSync(fixture.distPath)
    const spy = createFetchSpy()
    globalThis.fetch = spy.fetch
    const { result, stderr } = await withTTY(true, () => captureStderr(() => publishCommand.run([], { strict: true })))
    expect(result).toBe(1)
    expect(stderr).toContain('no built artifact')
    expect(askToBuildMissingCalls).toBe(0)
    expect(spy.calls).toHaveLength(0)
  })
})
