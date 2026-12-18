import { readdirSync, readFileSync } from 'node:fs'
import { assert, test } from 'orca/testing'
import type { TaskRow } from './protocol'
import { classifyRow } from './row-state.js'

type Fixture = {
  description: string
  input: { calls?: [operation: string, args: unknown[]][] }
  expected: { results: { result: unknown }[] }
}

const modelFixtures = new URL('../../../../crates/agent-board-core/tests/golden/model/', import.meta.url)
for (const file of readdirSync(modelFixtures).filter((name) => name.endsWith('.json')).sort()) {
  const path = new URL(file, modelFixtures)
  const fixture: Fixture = JSON.parse(readFileSync(path, 'utf8'))
  const calls = fixture.input.calls
  if (!calls?.length || !calls.every(([operation]) => operation === 'classifyRow')) continue
  test(fixture.description, () => {
    const results = calls.map(([, args]) => ({ result: classifyRow(...(args as [TaskRow, number])) }))
    assert.deepEqual(results, fixture.expected.results)
  })
}
