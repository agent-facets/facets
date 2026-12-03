/**
 * Contract: native ownership receipt.
 *
 * R1 a receipt parses only when its version, shape and checkout match and every
 *    file path is relative, normalized and inside the checkout.
 * R2 a missing or unusable receipt authorizes no cleanup.
 * E1 encode then parse round-trips a receipt.
 * E2 the receipt write rides in the same batch as the native files.
 * E3 a failed receipt write rolls back every native file and leaves no receipt.
 * I1 claims for an unavailable adapter are kept unchanged and not retired.
 * L1 reconciling with the same claims is stable.
 * R3 offline remove accepts a facet name distinct from its host package; an ambiguous name denies.
 * R4 adapter+facet and adapter+package are unique; ambiguous ownership, duplicate paths and bad digests are unusable.
 * E4 the release digest covers this host's bytes and modes only, in any file order.
 * E5 the write precondition is the state validated at load; a receipt changed after load aborts and rolls back.
 * I2 an unavailable adapter's exact claim survives a changed replacement; the update is blocked.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { ABSENT_FILE, type FileMutation } from '@agent-facets/common'
import { faultBefore, makeTempRoot, removeTempRoot } from '../../fs/__tests__/helpers.ts'
import { nodeFsSyscalls } from '../../fs/syscalls.ts'
import { FileTransaction } from '../../fs/transaction.ts'
import {
  authorizeNativeCleanup,
  encodeNativeReceipt,
  isSafeReceiptPath,
  loadNativeReceipt,
  type NativeClaim,
  type NativeReceipt,
  nativeReceiptMutation,
  nativeReceiptPath,
  nativeReleaseDigest,
  parseNativeReceipt,
  reconcileClaims,
  sha256Hex,
  withNativeReceipt,
} from '../native-plugin-receipt.ts'

let root: string
let checkout: string
let receipts: string
beforeEach(() => {
  root = makeTempRoot('facet-native-receipt-')
  checkout = join(root, 'proj')
  receipts = join(root, 'receipts')
  mkdirSync(checkout)
  mkdirSync(receipts)
})
afterEach(() => removeTempRoot(root))

const body = new TextEncoder().encode('#!/bin/sh\nexit 0\n')
const runFile = { path: 'bin/run.sh', sha256: sha256Hex(body), mode: 0o755 } as const
const claim = (adapter = 'a1', pkg = 'p1', facet = `f-${pkg}`): NativeClaim => ({
  adapter,
  facet,
  package: pkg,
  nativeVersion: '1.0.0',
  releaseDigest: nativeReleaseDigest([runFile]),
  marker: 'm-1',
  files: [runFile],
})
const receipt = (claims: NativeClaim[] = [claim()]): NativeReceipt => ({ version: 1, checkout, claims })
const fileWrite = (): FileMutation => ({
  kind: 'write',
  path: join(checkout, 'bin', 'run.sh'),
  boundary: checkout,
  expected: ABSENT_FILE,
  contents: body,
  mode: 0o755,
})
const loadNow = () => loadNativeReceipt(nativeReceiptPath(receipts, checkout), checkout)
const batch = (r: NativeReceipt, load = loadNow()) =>
  withNativeReceipt({ kind: 'mutate', mutations: [fileWrite()] }, nativeReceiptMutation(r, receipts, load))

describe('native plugin receipt', () => {
  test('E1 round-trips through the transaction and load', () => {
    const r = receipt()
    expect(new FileTransaction(nodeFsSyscalls).apply(batch(r)).ok).toBe(true)
    const loaded = loadNativeReceipt(nativeReceiptPath(receipts, checkout), checkout)
    expect(loaded).toMatchObject({ kind: 'loaded', receipt: r })
    expect(parseNativeReceipt(encodeNativeReceipt(r), checkout)).toEqual({ kind: 'loaded', receipt: r })
    expect(r.claims[0]?.facet).toBe('f-p1')
    expect(statSync(join(checkout, 'bin', 'run.sh')).mode & 0o777).toBe(0o755)
  })

  test('E3 a failed receipt write leaves no files and no ownership', () => {
    const rpath = nativeReceiptPath(receipts, checkout)
    const tx = new FileTransaction(faultBefore('rename', (p) => p === rpath))
    const result = tx.apply(batch(receipt()))
    if (result.ok || result.stage !== 'aborted') expect.unreachable()
    expect(result.rollback.kind).toBe('complete')
    expect(existsSync(join(checkout, 'bin', 'run.sh'))).toBe(false)
    expect(existsSync(rpath)).toBe(false)
    expect(loadNativeReceipt(rpath, checkout).kind).toBe('missing')
    expect(tx.hasMutations()).toBe(false)
  })

  test('E2 an unchanged action still persists the receipt', () => {
    const action = withNativeReceipt({ kind: 'unchanged' }, nativeReceiptMutation(receipt(), receipts, loadNow()))
    expect(action.kind === 'mutate' && action.mutations.length).toBe(1)
  })

  test('R1 a mismatched checkout is unusable and denies cleanup', () => {
    expect(new FileTransaction(nodeFsSyscalls).apply(batch(receipt())).ok).toBe(true)
    const load = loadNativeReceipt(nativeReceiptPath(receipts, checkout), join(root, 'other'))
    expect(load.kind).toBe('unusable')
    expect(authorizeNativeCleanup(load, 'a1', 'p1').allowed).toBe(false)
  })

  test('R1 invalid file paths are rejected on parse and on encode', () => {
    for (const bad of ['../x', '/etc/passwd', 'a/../../x', '', 'a\\b', './x', 'a//b', 'a/']) {
      expect(isSafeReceiptPath(bad)).toBe(false)
      const r = receipt([{ ...claim(), files: [{ path: bad, sha256: sha256Hex(body), mode: 0o644 }] }])
      expect(parseNativeReceipt(JSON.stringify(r), checkout).kind).toBe('unusable')
      expect(() => encodeNativeReceipt(r)).toThrow()
    }
    expect(isSafeReceiptPath('bin/run.sh')).toBe(true)
  })

  test('R1 wrong version, bad mode and garbage are unusable', () => {
    expect(parseNativeReceipt(JSON.stringify({ ...receipt(), version: 2 }), checkout).kind).toBe('unusable')
    const badMode = receipt([{ ...claim(), files: [{ path: 'x', sha256: sha256Hex(body), mode: 0o777 as 0o755 }] }])
    expect(parseNativeReceipt(JSON.stringify(badMode), checkout).kind).toBe('unusable')
    expect(parseNativeReceipt('{nope', checkout).kind).toBe('unusable')
  })

  test('R2 a missing receipt denies cleanup', () => {
    const load = loadNativeReceipt(nativeReceiptPath(receipts, checkout), checkout)
    expect(load.kind).toBe('missing')
    expect(authorizeNativeCleanup(load, 'a1', 'p1').allowed).toBe(false)
  })

  test('R2 a corrupt receipt on disk denies cleanup; a matching claim allows it', () => {
    const rpath = nativeReceiptPath(receipts, checkout)
    new FileTransaction(nodeFsSyscalls).apply(batch(receipt()))
    expect(authorizeNativeCleanup(loadNativeReceipt(rpath, checkout), 'a1', 'p1').allowed).toBe(true)
    expect(authorizeNativeCleanup(loadNativeReceipt(rpath, checkout), 'a1', 'other').allowed).toBe(false)
    Bun.write(rpath, readFileSync(rpath, 'utf8').slice(0, 20))
    const corrupt = loadNativeReceipt(rpath, checkout)
    expect(corrupt.kind).toBe('unusable')
    expect(authorizeNativeCleanup(corrupt, 'a1', 'p1').allowed).toBe(false)
  })

  test('I1 an unavailable adapter keeps its claim and blocks retirement', () => {
    const old = [claim('gone', 'p1'), claim('a1', 'p2')]
    const out = reconcileClaims(old, [], new Set(['a1']), [
      { adapter: 'gone', package: 'p1' },
      { adapter: 'a1', package: 'p2' },
    ])
    expect(out.claims).toEqual([claim('gone', 'p1')])
    expect(out.blockedRetirements).toEqual([{ adapter: 'gone', package: 'p1' }])
  })

  test('I2 an unavailable adapter keeps its exact claim when a changed replacement is supplied', () => {
    const old = claim('gone', 'p1')
    const replacement: NativeClaim = { ...old, nativeVersion: '2.0.0', marker: 'm-2' }
    const out = reconcileClaims([old], [replacement], new Set(['a1']))
    expect(out.claims).toEqual([old])
    expect(out.blockedUpdates).toEqual([replacement])
    // an available adapter's replacement still wins
    const live = claim('a1', 'p2')
    const out2 = reconcileClaims([live], [{ ...live, nativeVersion: '2.0.0' }], new Set(['a1']))
    expect(out2.claims).toEqual([{ ...live, nativeVersion: '2.0.0' }])
    expect(out2.blockedUpdates).toEqual([])
  })

  test('R3 offline remove may name the facet or the package; names are not interchangeable across adapters', () => {
    const load = {
      kind: 'loaded',
      receipt: receipt([claim('a1', 'host-pkg', 'my-facet')]),
      observed: ABSENT_FILE,
    } as const
    expect(authorizeNativeCleanup(load, 'a1', 'my-facet').allowed).toBe(true)
    expect(authorizeNativeCleanup(load, 'a1', 'host-pkg').allowed).toBe(true)
    expect(authorizeNativeCleanup(load, 'a2', 'my-facet').allowed).toBe(false)
    const ambiguous = {
      kind: 'loaded',
      receipt: receipt([claim('a1', 'x', 'y'), claim('a1', 'y', 'z')]),
      observed: ABSENT_FILE,
    } as const
    expect(authorizeNativeCleanup(ambiguous, 'a1', 'y').allowed).toBe(false)
  })

  test('R4 duplicate facet or package claims and ambiguous ownership are unusable', () => {
    const parse = (cs: NativeClaim[]) => parseNativeReceipt(JSON.stringify(receipt(cs)), checkout).kind
    expect(parse([claim('a1', 'p1', 'f'), claim('a1', 'p2', 'f')])).toBe('unusable')
    expect(parse([claim('a1', 'p1', 'f1'), claim('a1', 'p1', 'f2')])).toBe('unusable')
    expect(parse([claim('a1', 'x', 'y'), claim('a1', 'y', 'z')])).toBe('unusable')
    expect(parse([claim('a1', 'p1', 'f'), claim('a2', 'p1', 'f')])).toBe('loaded')
    const dupPath = { ...claim(), files: [runFile, runFile], releaseDigest: nativeReleaseDigest([runFile, runFile]) }
    expect(parse([dupPath])).toBe('unusable')
  })

  test('R4 a release digest that is not a verified variant digest is unusable', () => {
    for (const bad of ['sha256:abc', 'nope', nativeReleaseDigest([{ ...runFile, mode: 0o644 }])]) {
      const r = receipt([{ ...claim(), releaseDigest: bad }])
      expect(parseNativeReceipt(JSON.stringify(r), checkout).kind).toBe('unusable')
      expect(() => encodeNativeReceipt(r)).toThrow()
    }
    const noVersion = { ...claim(), nativeVersion: '' }
    expect(parseNativeReceipt(JSON.stringify(receipt([noVersion])), checkout).kind).toBe('unusable')
  })

  test('E4 the digest covers this host bytes and modes only, order-independent', () => {
    const other = { path: 'lib/x.js', sha256: sha256Hex(new TextEncoder().encode('x')), mode: 0o644 } as const
    expect(nativeReleaseDigest([runFile, other])).toBe(nativeReleaseDigest([other, runFile]))
    expect(nativeReleaseDigest([runFile])).not.toBe(nativeReleaseDigest([{ ...runFile, mode: 0o644 }]))
    expect(nativeReleaseDigest([runFile])).not.toBe(nativeReleaseDigest([{ ...runFile, sha256: other.sha256 }]))
    expect(nativeReleaseDigest([runFile])).toBe(claim('a1', 'p1', 'any-facet').releaseDigest)
  })

  test('E5 a receipt changed after load refuses the transaction and rolls back', () => {
    const rpath = nativeReceiptPath(receipts, checkout)
    expect(new FileTransaction(nodeFsSyscalls).apply(batch(receipt())).ok).toBe(true)
    const stale = loadNow()
    const intervening = encodeNativeReceipt(receipt([claim('a1', 'p9')]))
    Bun.write(rpath, intervening)
    // re-reading the intervening file must not authorize it: the stale load is the precondition
    const next = receipt([claim('a1', 'p1'), claim('a1', 'p2')])
    const mutation = withNativeReceipt(
      { kind: 'mutate', mutations: [{ ...fileWrite(), path: join(checkout, 'bin', 'other.sh') }] },
      nativeReceiptMutation(next, receipts, stale),
    )
    const result = new FileTransaction(nodeFsSyscalls).apply(mutation)
    expect(result.ok).toBe(false)
    expect(existsSync(join(checkout, 'bin', 'other.sh'))).toBe(false)
    expect(readFileSync(rpath, 'utf8')).toBe(intervening)
  })

  test('E5 an unusable receipt supplies no write precondition', () => {
    expect(() => nativeReceiptMutation(receipt(), receipts, { kind: 'unusable', reason: 'x' })).toThrow()
  })

  test('L1 reconciling identical claims is stable', () => {
    const c = [claim()]
    const once = reconcileClaims(c, c, new Set(['a1']))
    expect(once.claims).toEqual(c)
    expect(reconcileClaims(once.claims, c, new Set(['a1'])).claims).toEqual(c)
  })
})
