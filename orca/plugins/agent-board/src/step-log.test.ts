// TAKT step history from a run's JSON lines log. Pure function over made-up lines.
import { assert, test } from 'orca/testing'
import { parseStepLog } from './model'

const line = (value: unknown) => JSON.stringify(value)

test('step_start and step_complete lines become the steps of the run in time order', () => {
  const text = [
    line({ type: 'step_complete', step: 'plan', status: 'done', timestamp: '2026-01-15T10:05:00Z' }),
    line({ type: 'step_start', step: 'plan', workflow: 'agora-development-core', timestamp: '2026-01-15T10:00:00Z' })
  ].join('\n')
  assert.deepEqual(parseStepLog(text).map(({ at, step, kind, status }) => [at, step, kind, status]), [
    [Date.UTC(2026, 0, 15, 10, 0), 'plan', 'start', null],
    [Date.UTC(2026, 0, 15, 10, 5), 'plan', 'complete', 'done']
  ])
})

test('the same words inside a message, a line still being written and other events are not steps', () => {
  const text = [
    line({ type: 'phase_start', step: 'plan', phase: 1, timestamp: '2026-01-15T10:00:01Z' }),
    line({
      type: 'step_complete', step: 'plan', status: 'done', timestamp: '2026-01-15T10:05:00Z',
      content: line({ type: 'step_start', step: 'x' })
    }),
    '{"type":"step_sta'
  ].join('\n')
  assert.deepEqual(parseStepLog(text).map(({ step, kind }) => [step, kind]), [['plan', 'complete']])
})
