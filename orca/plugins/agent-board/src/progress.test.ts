// TAKT run progress built from meta.json, and the queued-instruction counts from interventions.jsonl.
// The meta objects are hand-written in the shape TAKT writes (stepExecutions, resume_point.stack).
import { assert, describe, test } from 'orca/testing'
import { buildRunProgress, buildTasks, countInterventions, groupAndSort } from './model'

const CORE = 'agora-development-core'
const START = '2026-01-15T10:00:00.000Z'
const START_MS = Date.parse(START)
const MINUTE = 60 * 1000
const NOW = START_MS + 30 * MINUTE

type Step = { workflow: string; step: string; count: number }

function meta(fields: {
  status: string
  currentIteration: number
  stepExecutions: Step[]
  stack?: { workflow: string; step: string }[]
  updatedAt?: string
  endTime?: string
}) {
  return {
    status: fields.status,
    currentIteration: fields.currentIteration,
    startTime: START,
    updatedAt: fields.updatedAt ?? new Date(START_MS + 10 * MINUTE).toISOString(),
    ...(fields.endTime ? { endTime: fields.endTime } : {}),
    currentStep: 'develop',
    stepExecutions: fields.stepExecutions,
    ...(fields.stack ? { resume_point: { version: 2, stack: fields.stack } } : {})
  }
}

const develop: Step = { workflow: 'agora-default', step: 'develop', count: 1 }

function marks(progress: ReturnType<typeof buildRunProgress>) {
  return progress.mainline.map((entry) => `${entry.step}:${entry.mark}:${entry.count}`)
}

function boardEntry(progress: ReturnType<typeof buildRunProgress>) {
  const project = '/home/example/src/example-root/sample-app'
  const rows = buildTasks({
    roots: [{ path: project, kind: 'work', name: 'sample-app' }],
    worktrees: [], workspaces: [], sessions: [], goals: [],
    taktProjects: [{ projectPath: project, tasks: [{
      name: 'ols-g001-e1', kind: 'running', branch: null, worktreePath: null, prUrl: null,
      startedAt: START_MS, completedAt: null, progress
    }] }]
  })
  return groupAndSort(rows, NOW, 7).pinned[0]
}

describe('buildRunProgress', () => {
  test('running in peer-review: marks, nested steps and the innermost step', () => {
    const progress = buildRunProgress(
      meta({
        status: 'running',
        currentIteration: 9,
        stepExecutions: [
          develop,
          { workflow: CORE, step: 'plan', count: 1 },
          { workflow: CORE, step: 'plan-review', count: 1 },
          { workflow: CORE, step: 'write_tests', count: 1 },
          { workflow: CORE, step: 'implement', count: 1 },
          { workflow: 'agora-implement', step: 'implement', count: 1 },
          { workflow: CORE, step: 'peer-review', count: 1 },
          { workflow: 'agora-peer-review', step: 'initial-reviewers', count: 1 },
          { workflow: 'development-review', step: 'review', count: 1 },
          { workflow: 'agora-peer-review', step: 'review-adjudication', count: 1 }
        ],
        stack: [
          { workflow: 'agora-default', step: 'develop' },
          { workflow: CORE, step: 'peer-review' },
          { workflow: 'agora-peer-review', step: 'review-adjudication' }
        ]
      }),
      NOW
    )
    assert.deepEqual(marks(progress), [
      'plan:done:1',
      'plan-review:done:1',
      'write_tests:done:1',
      'implement:done:1',
      'peer-review:current:1'
    ])
    assert.deepEqual(progress.mainline[3].children, [{ workflow: 'agora-implement', step: 'implement', count: 1 }])
    assert.deepEqual(progress.mainline[4].children, [
      { workflow: 'agora-peer-review', step: 'initial-reviewers', count: 1 },
      { workflow: 'development-review', step: 'review', count: 1 },
      { workflow: 'agora-peer-review', step: 'review-adjudication', count: 1 }
    ])
    assert.deepEqual(progress.current, { workflow: 'agora-peer-review', step: 'review-adjudication' })
    assert.equal(progress.status, 'running')
    assert.equal(progress.iteration, 9)
    assert.equal(progress.elapsedMs, 30 * MINUTE)

    const entry = boardEntry(progress)
    assert.deepEqual(entry.summary.run, { name: 'ols-g001-e1', kind: 'running', step: 'peer-review', position: 5, total: 5 })
    assert.deepEqual(entry.row.taktRuns[0].progress?.current, { workflow: 'agora-peer-review', step: 'review-adjudication' })
  })

  test('a newly recorded reimplement step stays under implement after peer-review', () => {
    const implement = { workflow: 'agora-implement', step: 'implement', count: 1 }
    const reimplement = { workflow: 'agora-implement', step: 'reimplement', count: 1 }
    const review = { workflow: 'agora-peer-review', step: 'initial-reviewers', count: 1 }
    const replan = { workflow: CORE, step: 'replan', count: 1 }
    const { mainline } = buildRunProgress(meta({
      status: 'running',
      currentIteration: 7,
      stepExecutions: [
        { workflow: CORE, step: 'implement', count: 2 },
        implement, { workflow: CORE, step: 'peer-review', count: 1 }, review, replan, reimplement
      ]
    }), NOW)
    assert.deepEqual(mainline[3].children, [implement, reimplement])
    assert.deepEqual(mainline[4].children, [review, replan])
  })

  for (const { step, parent, position } of [
    { step: 'plan-revise', parent: 'plan-review', position: 2 },
    { step: 'plan-review-2', parent: 'plan-review', position: 2 },
    { step: 'replan', parent: 'peer-review', position: 5 }
  ]) {
    test(`marks ${parent} current in the board while its ${step} step runs`, () => {
      const current = { workflow: CORE, step }
      const steps = ['plan', 'plan-review', 'plan-revise', 'plan-review-2',
        'write_tests', 'implement', 'peer-review', 'replan']
      const progress = buildRunProgress(meta({
        status: 'running', currentIteration: 7,
        stepExecutions: [develop, ...steps.map((step) => ({ workflow: CORE, step, count: 1 }))],
        stack: [develop, current]
      }), NOW)
      const entry = boardEntry(progress)
      assert.deepEqual(entry.summary.run, { name: 'ols-g001-e1', kind: 'running', step: parent, position, total: 5 })
      const detail = entry.row.taktRuns[0].progress
      assert.deepEqual(detail?.current, current)
      assert.deepEqual(detail.mainline.filter(({ mark }) => mark === 'current').map(({ step }) => step), [parent])
      assert.ok(detail.mainline[position - 1].children.some((child) =>
        child.workflow === current.workflow && child.step === current.step && child.count === 1))
    })
  }

  const planReviewRecords: Step[] = [
    develop, { workflow: CORE, step: 'plan', count: 1 }, { workflow: CORE, step: 'plan-review', count: 1 }
  ]
  const implementRecords: Step[] = [
    ...planReviewRecords,
    { workflow: CORE, step: 'write_tests', count: 1 },
    { workflow: CORE, step: 'implement', count: 1 },
    { workflow: 'agora-implement', step: 'implement', count: 1 }
  ]
  for (const { step, parent, position, records } of [
    { step: 'plan-revise', parent: 'plan-review', position: 2, records: planReviewRecords },
    { step: 'plan-review-2', parent: 'plan-review', position: 2,
      records: [...planReviewRecords, { workflow: CORE, step: 'plan-revise', count: 1 }] },
    { step: 'replan', parent: 'implement', position: 4, records: implementRecords },
    { step: 'replan', parent: 'peer-review', position: 5, records: [
      ...implementRecords, { workflow: CORE, step: 'peer-review', count: 1 },
      { workflow: 'agora-peer-review', step: 'initial-reviewers', count: 1 }
    ] }
  ]) {
    test(`keeps ${parent} current before and after the first ${step} record is saved`, () => {
      const current = { workflow: CORE, step }
      const running = meta({
        status: 'running', currentIteration: 7, stepExecutions: records, stack: [develop, current]
      })
      const firstRecord = { ...current, count: 1 }
      for (const saved of [false, true]) {
        const stepExecutions = saved ? [...running.stepExecutions, firstRecord] : running.stepExecutions
        const progress = buildRunProgress({ ...running, stepExecutions }, NOW)
        const entry = boardEntry(progress)
        assert.deepEqual(entry.summary.run, { name: 'ols-g001-e1', kind: 'running', step: parent, position, total: 5 })
        const detail = entry.row.taktRuns[0].progress
        assert.deepEqual(detail?.current, current)
        assert.deepEqual(detail.mainline.filter(({ mark }) => mark === 'current').map(({ step }) => step), [parent])
        assert.deepEqual(detail.mainline[position - 1].children.filter((child) =>
          child.workflow === CORE && child.step === step), saved ? [firstRecord] : [])
      }
    })
  }

  const repeatedPlanReview = [develop, { workflow: CORE, step: 'plan', count: 2 },
    { workflow: CORE, step: 'plan-review', count: 2 }]
  const writeTests = { workflow: CORE, step: 'write_tests', count: 1 }
  for (const { step, previousRecords } of [
    { step: 'plan-revise', previousRecords: [] },
    { step: 'plan-review-2', previousRecords: [{ workflow: CORE, step: 'plan-revise', count: 1 }] }
  ]) {
    for (const saved of [false, true]) {
      test(`keeps plan-review current after write_tests sends planning back, ${saved ? 'after' : 'before'} saving ${step}`, () => {
        const current = { workflow: CORE, step }
        const firstRecord = { ...current, count: 1 }
        const reviewRecords = saved ? [...previousRecords, firstRecord] : previousRecords
        for (const records of [repeatedPlanReview, [...repeatedPlanReview, writeTests]]) {
          const stepExecutions = [...records, ...reviewRecords]
          const entry = boardEntry(buildRunProgress(meta({
            status: 'running', currentIteration: 7, stepExecutions, stack: [develop, current]
          }), NOW))

          assert.deepEqual(entry.summary.run, { name: 'ols-g001-e1', kind: 'running', step: 'plan-review', position: 2, total: 5 })
          const detail = entry.row.taktRuns[0].progress
          assert.deepEqual(detail?.current, current)
          assert.deepEqual(detail.mainline.filter(({ mark }) => mark === 'current').map(({ step }) => step), ['plan-review'])
          assert.deepEqual(detail.mainline[1].children, reviewRecords)
          assert.deepEqual(detail.mainline[2].children, [])
        }
      })
    }
  }

  for (const step of ['plan-revise', 'plan-review-2']) {
    for (const saved of [false, true]) {
      test(`marks plan-review current when requeued at ${step} ${saved ? 'after' : 'before'} its first record`, () => {
        const current = { workflow: CORE, step }
        const firstRecord = { ...current, count: 1 }
        const entry = boardEntry(buildRunProgress(meta({
          status: 'running', currentIteration: 2,
          stepExecutions: saved ? [develop, firstRecord] : [develop],
          stack: [develop, current]
        }), NOW))
        assert.deepEqual(entry.summary.run, { name: 'ols-g001-e1', kind: 'running', step: 'plan-review', position: 2, total: 5 })
        const detail = entry.row.taktRuns[0].progress
        assert.deepEqual(detail?.current, current)
        assert.deepEqual(detail.mainline.filter(({ mark }) => mark === 'current').map(({ step }) => step), ['plan-review'])
        assert.equal(detail.mainline[1].count, 0)
        assert.deepEqual(detail.mainline[1].children, saved ? [firstRecord] : [])
      })
    }
  }

  test('requeued at replan: the detail has a current step with no mainline parent', () => {
    const current = { workflow: CORE, step: 'replan' }
    const firstRecord = { ...current, count: 1 }
    for (const stepExecutions of [[develop], [develop, firstRecord]]) {
      const entry = boardEntry(buildRunProgress(meta({
        status: 'running', currentIteration: 2, stepExecutions, stack: [develop, current]
      }), NOW))
      assert.deepEqual(entry.summary.run, { name: 'ols-g001-e1', kind: 'running', step: null, position: 0, total: 5 })
      const detail = entry.row.taktRuns[0].progress
      assert.deepEqual(detail?.current, current)
      assert.ok(detail.mainline.every(({ mark, children }) => mark === 'pending' && children.length === 0))
    }
  })

  test('running early: steps not reached yet are pending with count 0', () => {
    const progress = buildRunProgress(
      meta({
        status: 'running',
        currentIteration: 2,
        stepExecutions: [develop, { workflow: CORE, step: 'plan', count: 1 }, { workflow: CORE, step: 'plan-review', count: 1 }],
        stack: [
          { workflow: 'agora-default', step: 'develop' },
          { workflow: CORE, step: 'plan-review' }
        ]
      }),
      NOW
    )
    assert.deepEqual(marks(progress), [
      'plan:done:1',
      'plan-review:current:1',
      'write_tests:pending:0',
      'implement:pending:0',
      'peer-review:pending:0'
    ])
    assert.deepEqual(progress.current, { workflow: CORE, step: 'plan-review' })
  })

  test('completed: no step is current and the elapsed time stops at the end', () => {
    const endTime = new Date(START_MS + 20 * MINUTE).toISOString()
    const progress = buildRunProgress(
      meta({
        status: 'completed',
        currentIteration: 12,
        endTime,
        updatedAt: new Date(START_MS + 25 * MINUTE).toISOString(),
        stepExecutions: [
          develop,
          { workflow: CORE, step: 'plan', count: 1 },
          { workflow: CORE, step: 'plan-review', count: 1 },
          { workflow: CORE, step: 'write_tests', count: 1 },
          { workflow: CORE, step: 'implement', count: 1 },
          { workflow: CORE, step: 'peer-review', count: 1 },
          { workflow: 'agora-peer-review', step: 'final-gate', count: 1 }
        ]
      }),
      NOW
    )
    assert.deepEqual(marks(progress), [
      'plan:done:1',
      'plan-review:done:1',
      'write_tests:done:1',
      'implement:done:1',
      'peer-review:done:1'
    ])
    assert.equal(progress.status, 'completed')
    assert.equal(progress.iteration, 12)
    assert.equal(progress.elapsedMs, 20 * MINUTE)
  })

  test('failed: no step is current and without an end time the elapsed time stops at the last update', () => {
    const progress = buildRunProgress(
      meta({
        status: 'failed',
        currentIteration: 6,
        updatedAt: new Date(START_MS + 15 * MINUTE).toISOString(),
        stepExecutions: [
          develop,
          { workflow: CORE, step: 'plan', count: 1 },
          { workflow: CORE, step: 'plan-review', count: 1 },
          { workflow: CORE, step: 'write_tests', count: 1 },
          { workflow: CORE, step: 'implement', count: 1 },
          { workflow: 'agora-implement', step: 'implement', count: 1 }
        ],
        stack: [
          { workflow: 'agora-default', step: 'develop' },
          { workflow: CORE, step: 'implement' },
          { workflow: 'agora-implement', step: 'implement' }
        ]
      }),
      NOW
    )
    assert.deepEqual(marks(progress), [
      'plan:done:1',
      'plan-review:done:1',
      'write_tests:done:1',
      'implement:done:1',
      'peer-review:pending:0'
    ])
    assert.ok(progress.mainline.every((entry) => entry.mark !== 'current'))
    assert.equal(progress.status, 'failed')
    assert.equal(progress.elapsedMs, 15 * MINUTE)
  })

  test('sent back to plan: counts of 2, and the current step comes from the stack, not the last record', () => {
    const progress = buildRunProgress(
      meta({
        status: 'running',
        currentIteration: 14,
        stepExecutions: [
          develop,
          { workflow: CORE, step: 'plan', count: 2 },
          { workflow: CORE, step: 'plan-review', count: 1 },
          { workflow: CORE, step: 'plan-revise', count: 1 },
          { workflow: CORE, step: 'write_tests', count: 1 },
          { workflow: CORE, step: 'implement', count: 1 },
          { workflow: CORE, step: 'peer-review', count: 1 },
          { workflow: 'agora-peer-review', step: 'final-gate', count: 1 }
        ],
        stack: [
          { workflow: 'agora-default', step: 'develop' },
          { workflow: CORE, step: 'plan' }
        ]
      }),
      NOW
    )
    assert.deepEqual(marks(progress), [
      'plan:current:2',
      'plan-review:done:1',
      'write_tests:done:1',
      'implement:done:1',
      'peer-review:done:1'
    ])
    assert.deepEqual(progress.current, { workflow: CORE, step: 'plan' })
    assert.deepEqual(progress.mainline[1].children, [{ workflow: CORE, step: 'plan-revise', count: 1 }])
    assert.equal(progress.iteration, 14)
  })

  test('without a stack the last record stands in for the current step', () => {
    const progress = buildRunProgress(
      meta({
        status: 'running',
        currentIteration: 3,
        stepExecutions: [develop, { workflow: CORE, step: 'plan', count: 1 }, { workflow: CORE, step: 'plan-review', count: 1 }]
      }),
      NOW
    )
    assert.deepEqual(progress.current, { workflow: CORE, step: 'plan-review' })
  })
})

describe('countInterventions', () => {
  function line(value: object): string {
    return JSON.stringify(value)
  }

  test('a missing file counts zero of each', () => {
    assert.deepEqual(countInterventions(null), { pending: 0, delivered: 0, unconsumed: 0 })
  })

  test('issued, delivered and unconsumed instructions are counted apart', () => {
    const text = [
      line({ type: 'issued', instructionId: 1, issuedAt: START, content: 'a' }),
      line({ type: 'issued', instructionId: 2, issuedAt: START, content: 'b' }),
      line({ type: 'issued', instructionId: 3, issuedAt: START, content: 'c' }),
      line({ type: 'delivered', instructionIds: [1], deliveredAt: START, mode: 'next_step', step: 'implement', phase: 1 }),
      ''
    ].join('\n')
    assert.deepEqual(countInterventions(text), { pending: 2, delivered: 1, unconsumed: 0 })
  })

  test('after the run ends, the instructions it never used count as unconsumed, not pending', () => {
    const text = [
      line({ type: 'issued', instructionId: 1, issuedAt: START, content: 'a' }),
      line({ type: 'issued', instructionId: 2, issuedAt: START, content: 'b' }),
      line({ type: 'delivered', instructionIds: [1], deliveredAt: START, mode: 'next_step', step: 'implement', phase: 1 }),
      line({ type: 'terminal', terminalAt: START, status: 'completed', unconsumedInstructionIds: [2] })
    ].join('\n')
    assert.deepEqual(countInterventions(text), { pending: 0, delivered: 1, unconsumed: 1 })
  })

  test('a line still being appended is skipped, not fatal', () => {
    const text = [
      line({ type: 'issued', instructionId: 1, issuedAt: START, content: 'a' }),
      '{"type":"issued","instructionId":2,"iss'
    ].join('\n')
    assert.deepEqual(countInterventions(text), { pending: 1, delivered: 0, unconsumed: 0 })
  })
})

test('without the Agora core definition, steps follow first recorded order', () => {
  const progress = buildRunProgress(meta({
    status: 'running',
    currentIteration: 5,
    stepExecutions: [
      { workflow: 'example-workflow', step: 'verify', count: 2 },
      { workflow: 'example-workflow', step: 'build', count: 3 },
    ]
  }), NOW)
  assert.deepEqual(marks(progress), ['verify:done:2', 'build:current:3'])
})
