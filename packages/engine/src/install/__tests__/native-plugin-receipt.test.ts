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
const claim = (adapter = 'a1', pkg = 'p1'): NativeClaim => ({
  adapter,
  package: pkg,
  releaseDigest: 'sha256:abc',
  marker: 'm-1',
  files: [{ path: 'bin/run.sh', sha256: sha256Hex(body), mode: 0o755 }],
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
const batch = (r: NativeReceipt) =>
  withNativeReceipt({ kind: 'mutate', mutations: [fileWrite()] }, nativeReceiptMutation(r, receipts))

describe('native plugin receipt', () => {
  test('E1 round-trips through the transaction and load', () => {
    const r = receipt()
    expect(new FileTransaction(nodeFsSyscalls).apply(batch(r)).ok).toBe(true)
    const loaded = loadNativeReceipt(nativeReceiptPath(receipts, checkout), checkout)
    expect(loaded).toEqual({ kind: 'loaded', receipt: r })
    expect(parseNativeReceipt(encodeNativeReceipt(r), checkout)).toEqual({ kind: 'loaded', receipt: r })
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
    const action = withNativeReceipt({ kind: 'unchanged' }, nativeReceiptMutation(receipt(), receipts))
    expect(action.kind === 'mutate' && action.mutations.length).toBe(1)
  })

  test('R1 a mismatched checkout is unusable and denies cleanup', () => {
    const text = encodeNativeReceipt(receipt())
    const load = parseNativeReceipt(text, join(root, 'other'))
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

  test('L1 reconciling identical claims is stable', () => {
    const c = [claim()]
    const once = reconcileClaims(c, c, new Set(['a1']))
    expect(once.claims).toEqual(c)
    expect(reconcileClaims(once.claims, c, new Set(['a1'])).claims).toEqual(c)
  })
})
