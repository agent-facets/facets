/**
 * Contract: executable mode in transactional writes.
 *
 * R1 a write may declare mode 0o644 or 0o755; omitting it keeps the ordinary
 *    behavior (replaced file's mode preserved, new file takes the default).
 * E1 a declared mode is the mode of the file after the batch applies.
 * E2 a later failure in the batch restores both bytes and mode.
 * I1 a mutation that omits mode never changes an existing file's mode.
 * L1 re-running an already matching exact mutation is a no-op.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FileMutation } from '@agent-facets/common'
import { inspectFileState, isNoOpMutation } from '@agent-facets/common'
import { bytes, faultBefore, makeTempRoot, removeTempRoot } from './__tests__/helpers.ts'
import { nodeFsSyscalls } from './syscalls.ts'
import { FileTransaction } from './transaction.ts'

let root: string
beforeEach(() => {
  root = makeTempRoot('facet-native-mode-')
})
afterEach(() => removeTempRoot(root))

function write(path: string, contents: string, mode?: 0o644 | 0o755): FileMutation {
  const observed = inspectFileState(path, nodeFsSyscalls)
  if (!observed.ok) expect.unreachable()
  const base = { kind: 'write' as const, path, boundary: root, expected: observed.state, contents: bytes(contents) }
  return mode === undefined ? base : { ...base, mode }
}

function mutate(...mutations: [FileMutation, ...FileMutation[]]) {
  return { kind: 'mutate' as const, mutations }
}

const modeOf = (path: string) => statSync(path).mode & 0o777

describe('native file mode', () => {
  test('E1 creates a real executable that the OS reports executable', () => {
    const file = join(root, 'bin', 'run.sh')
    const result = new FileTransaction(nodeFsSyscalls).apply(mutate(write(file, '#!/bin/sh\nexit 0\n', 0o755)))
    expect(result.ok).toBe(true)
    expect(modeOf(file)).toBe(0o755)
    expect(readFileSync(file, 'utf8')).toBe('#!/bin/sh\nexit 0\n')
  })

  test('E1 replacing a 0644 file with a declared 0755 write sets the bit', () => {
    const file = join(root, 'run.sh')
    writeFileSync(file, 'old\n')
    chmodSync(file, 0o644)
    expect(new FileTransaction(nodeFsSyscalls).apply(mutate(write(file, 'new\n', 0o755))).ok).toBe(true)
    expect(modeOf(file)).toBe(0o755)
  })

  test('E2 a later failure restores both bytes and mode', () => {
    const file = join(root, 'run.sh')
    const doomed = join(root, 'doomed.txt')
    writeFileSync(file, 'old\n')
    chmodSync(file, 0o644)
    const transaction = new FileTransaction(faultBefore('rename', (p) => p === doomed))
    const result = transaction.apply(mutate(write(file, '#!/bin/sh\n', 0o755), write(doomed, 'x')))
    if (result.ok || result.stage !== 'aborted') expect.unreachable()
    expect(result.rollback.kind).toBe('complete')
    expect(readFileSync(file, 'utf8')).toBe('old\n')
    expect(modeOf(file)).toBe(0o644)
  })

  test('E2 restores an executable that a 0644 write replaced', () => {
    const file = join(root, 'run.sh')
    const doomed = join(root, 'doomed.txt')
    writeFileSync(file, 'old\n')
    chmodSync(file, 0o755)
    const transaction = new FileTransaction(faultBefore('rename', (p) => p === doomed))
    const result = transaction.apply(mutate(write(file, 'new\n', 0o644), write(doomed, 'x')))
    if (result.ok) expect.unreachable()
    expect(readFileSync(file, 'utf8')).toBe('old\n')
    expect(modeOf(file)).toBe(0o755)
  })

  test('I1 omitting mode preserves the replaced executable bit', () => {
    const file = join(root, 'run.sh')
    writeFileSync(file, 'old\n')
    chmodSync(file, 0o755)
    expect(new FileTransaction(nodeFsSyscalls).apply(mutate(write(file, 'new\n'))).ok).toBe(true)
    expect(modeOf(file)).toBe(0o755)
  })

  test('L1 an already matching exact mutation is a no-op; a mode difference is not', () => {
    const file = join(root, 'run.sh')
    writeFileSync(file, 'same\n')
    chmodSync(file, 0o755)
    expect(isNoOpMutation(write(file, 'same\n', 0o755))).toBe(true)
    expect(isNoOpMutation(write(file, 'same\n'))).toBe(true)
    expect(isNoOpMutation(write(file, 'same\n', 0o644))).toBe(false)

    const transaction = new FileTransaction(nodeFsSyscalls)
    expect(transaction.apply(mutate(write(file, 'same\n', 0o755))).ok).toBe(true)
    expect(transaction.hasMutations()).toBe(false)
  })
})
