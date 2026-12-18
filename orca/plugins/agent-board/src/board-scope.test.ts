import { assert, test } from 'orca/testing'
import { parseBoardScope } from './board-scope.js'
import type { Root } from './protocol'

const HOME = '/home/example'
const exampleRoot: Root = { name: 'example-root', kind: 'work', path: `${HOME}/src/example-root` }
const parsedRoots: Root[] = [
  { name: 'private', kind: 'private', path: `${HOME}/src/private-root` },
  { name: 'work', kind: 'work', path: `${HOME}/src/work-root` },
  exampleRoot
]

test('the first line of a board file names its scope, or nothing for every task', () => {
  assert.deepEqual(parseBoardScope('work\n', parsedRoots), { scope: 'work', root: null, unmatched: null })
  assert.deepEqual(parseBoardScope(' Private \nnotes', parsedRoots), { scope: 'private', root: null, unmatched: null })
  assert.deepEqual(parseBoardScope('', parsedRoots), { scope: undefined, root: null, unmatched: null })
  assert.deepEqual(parseBoardScope('  \r\n', parsedRoots), { scope: undefined, root: null, unmatched: null })
})

test('a root name on the first line makes the board of that root, matched without case or surrounding spaces', () => {
  assert.deepEqual(parseBoardScope(' Example-Root \r\nnotes', parsedRoots), { scope: 'work', root: exampleRoot, unmatched: null })
  assert.deepEqual(parseBoardScope('EXAMPLE-ROOT', parsedRoots), { scope: 'work', root: exampleRoot, unmatched: null })
  const home = { name: 'example-home', kind: 'private' as const, path: `${HOME}/src/example-home` }
  assert.deepEqual(parseBoardScope('example-home\n', [home]), { scope: 'private', root: home, unmatched: null })
})

test('work and private stay scopes even when a root has that name', () => {
  const named = { name: 'work', kind: 'private' as const, path: `${HOME}/src/example-home` }
  assert.deepEqual(parseBoardScope('work\n', [named]), { scope: 'work', root: null, unmatched: null })
})

test('only the first line names the board', () => {
  assert.deepEqual(parseBoardScope('\nexample-root\n', parsedRoots), { scope: undefined, root: null, unmatched: null })
})

test('a first line that names no root shows every task and keeps the name to report it', () => {
  assert.deepEqual(parseBoardScope('elsewhere', parsedRoots), { scope: undefined, root: null, unmatched: 'elsewhere' })
  assert.deepEqual(parseBoardScope(' elsewhere \nnotes', []), { scope: undefined, root: null, unmatched: 'elsewhere' })
})

test('with a root name used twice in the setting, the first root wins', () => {
  const first = { name: 'dup', kind: 'work' as const, path: `${HOME}/src/first` }
  const second = { name: 'Dup', kind: 'private' as const, path: `${HOME}/src/second` }
  assert.deepEqual(parseBoardScope('dup', [first, second]), { scope: 'work', root: first, unmatched: null })
})
