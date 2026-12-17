// Adapters with the command runner swapped for a stand-in: no real takt, gh or git runs here.
import { assert, describe, test } from 'orca/testing'
import { mkdir, readdir, rm, stat, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { AdapterTimeoutError, CommandFailedError, exec, JsonParseError, withTimeout } from './exec'
import { createTaskListCache, listTaktTasks, PIPELINE_RUNS, readPipelineRuns, readTaktProject, UnsafeTaktPathError } from './takt'
import { listWorktrees } from './orca'
import { listGoals } from './ols'
import { listPullRequests } from './github'
import { readGitHubRepository, readGitStatus } from './git'
import { readLastSnapshot, SNAPSHOT_FORMAT, writeLastSnapshot } from './snapshot-store'
import { cleanTileName, readTileMemory, TILE_MEMORY_FORMAT, trimTileMemory, writeTileMemory } from './tile-memory'
import { fakeExec, fixtureFiles } from './test-fixtures'

const PROJECT = '/home/example/src/example-root/projects/sample-app'

const VALID = JSON.stringify({
  tasks: [
    {
      kind: 'running',
      name: 'ols-g001-e1',
      branch: 'ols/g001-e1',
      worktreePath: '/home/example/takt-clones/ols-g001-e1',
      prUrl: null,
      startedAt: '2026-01-15T10:00:00.000Z',
      completedAt: null
    }
  ]
})

describe('withTimeout', () => {
  test('rejects with a timeout error naming the source when the work takes too long', async () => {
    const never = new Promise<string>(() => {})
    await assert.rejects(withTimeout(never, 10, 'github'), (error: unknown) => {
      return error instanceof AdapterTimeoutError && (error as AdapterTimeoutError & { source: string }).source === 'github'
    })
  })

  test('passes the result through when the work finishes in time', async () => {
    assert.equal(await withTimeout(Promise.resolve('ok'), 1000, 'git'), 'ok')
  })
})

describe('readPipelineRuns', () => {
  // A worktree of example-project that takt-wt ran pipelines in: a .git file pointing to the main checkout and run folders.
  const meta = (task: string, status: string, startTime: string, extra: Record<string, unknown> = {}) => ({
    task, status, currentIteration: 2, startTime, updatedAt: startTime,
    stepExecutions: [{ workflow: 'example-workflow', step: 'develop', count: 2 }], ...extra
  })
  const order = (dir: string) => `Implement using only the files in \`.takt/tasks/${dir}\`.\nPrimary spec: example`

  test('reads the newest runs with their task folder, branch, progress and main checkout', async () => {
    await fixtureFiles(async (base, write) => {
      const checkout = join(base, 'example-project')
      const worktree = join(base, 'worktrees/login-fix')
      await write('worktrees/login-fix/.git', `gitdir: ${checkout}/.git/worktrees/login-fix\n`)
      await write('example-project/.git/worktrees/login-fix/HEAD', 'ref: refs/heads/feature/login-fix\n')
      await write('worktrees/login-fix/.takt/runs/20260115-100000-implement-using-only-the-files/meta.json',
        meta(order('20260115-login-a'), 'completed', '2026-01-15T10:00:00.000Z', { endTime: '2026-01-15T10:20:00.000Z' }))
      await write('worktrees/login-fix/.takt/runs/20260115-110000-implement-using-only-the-files/meta.json',
        meta(order('20260115-login-b'), 'running', '2026-01-15T11:00:00.000Z'))
      await write('worktrees/login-fix/.takt/runs/20260115-110500-implement-using-only-the-files/meta.json', '{"status": ')
      await write('worktrees/login-fix/.takt/runs/20260115-111000-free-text/meta.json',
        meta('Fix the login button', 'failed', '2026-01-15T11:10:00.000Z'))
      await write('worktrees/login-fix/.takt/runs/20260115-111000-free-text/interventions.jsonl',
        JSON.stringify({ type: 'issued', instructionId: 1 }))
      const now = Date.parse('2026-01-15T11:20:00.000Z')
      const found = await readPipelineRuns(worktree, now)
      assert.deepEqual(found?.pipeline, { checkoutPath: checkout })
      assert.equal(found?.projectPath, worktree)
      assert.deepEqual(found?.tasks.map(({ name, kind, branch, worktreePath, startedAt, completedAt }) =>
        ({ name, kind, branch, worktreePath, startedAt, completedAt })), [
        { name: '20260115-111000-free-text', kind: 'failed', branch: 'feature/login-fix', worktreePath: worktree,
          startedAt: Date.parse('2026-01-15T11:10:00.000Z'), completedAt: null },
        { name: '20260115-login-b', kind: 'running', branch: 'feature/login-fix', worktreePath: worktree,
          startedAt: Date.parse('2026-01-15T11:00:00.000Z'), completedAt: null },
        { name: '20260115-login-a', kind: 'completed', branch: 'feature/login-fix', worktreePath: worktree,
          startedAt: Date.parse('2026-01-15T10:00:00.000Z'), completedAt: Date.parse('2026-01-15T10:20:00.000Z') }
      ], 'newest first, a half-written meta.json skipped')
      const running = found?.tasks[1]
      assert.deepEqual(running?.progress?.current, { workflow: 'example-workflow', step: 'develop' })
      assert.equal(running?.runPath, join(worktree, '.takt/runs/20260115-110000-implement-using-only-the-files'))
      assert.equal(found?.tasks[0].instructions?.pending, 1)
    })
  })

  test(`keeps only the newest ${PIPELINE_RUNS} runs`, async () => {
    await fixtureFiles(async (base, write) => {
      for (let minute = 10; minute < 10 + PIPELINE_RUNS + 2; minute += 1) {
        await write(`login-fix/.takt/runs/20260115-10${minute}00-example/meta.json`,
          meta('Fix the login button', 'completed', `2026-01-15T10:${minute}:00.000Z`))
      }
      const found = await readPipelineRuns(join(base, 'login-fix'), Date.parse('2026-01-15T12:00:00.000Z'))
      assert.equal(found?.tasks.length, PIPELINE_RUNS)
      assert.equal(found?.tasks[0].runSlug, `20260115-10${10 + PIPELINE_RUNS + 1}00-example`)
      assert.deepEqual(found?.pipeline, { checkoutPath: null }, 'no .git file: the main checkout is unknown')
      assert.equal(found?.tasks[0].branch, null)
    })
  })

  test('is null for a worktree with a tasks.yaml or without runs, and refuses a linked .takt', async () => {
    await fixtureFiles(async (base, write) => {
      await write('queued/.takt/tasks.yaml', 'tasks: []')
      await write('queued/.takt/runs/20260115-100000-example/meta.json', meta('x', 'running', '2026-01-15T10:00:00.000Z'))
      await write('empty/.takt/config.yaml', '')
      assert.equal(await readPipelineRuns(join(base, 'queued'), 0), null)
      assert.equal(await readPipelineRuns(join(base, 'empty'), 0), null)
      assert.equal(await readPipelineRuns(join(base, 'missing'), 0), null)
      await mkdir(join(base, 'linked'))
      await symlink(join(base, 'queued/.takt'), join(base, 'linked/.takt'))
      await assert.rejects(readPipelineRuns(join(base, 'linked'), 0), (error) => error instanceof UnsafeTaktPathError)
    })
  })
})

describe('listTaktTasks', () => {
  test('runs takt list as JSON in the project folder with a time limit', async () => {
    const { exec, calls } = fakeExec([VALID])
    const tasks = await listTaktTasks(PROJECT, exec)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].file, 'takt')
    assert.deepEqual(calls[0].args, ['list', '--non-interactive', '--format', 'json'])
    assert.equal(calls[0].options.cwd, PROJECT)
    assert.equal(calls[0].options.env?.TAKT_NO_ARCHIVE, '1')
    assert.ok(calls[0].options.timeoutMs > 0, 'every command has a time limit')
    assert.deepEqual(
      tasks.map((task) => [task.name, task.kind, task.worktreePath]),
      [['ols-g001-e1', 'running', '/home/example/takt-clones/ols-g001-e1']]
    )
  })

  test('cut-off JSON is fetched once more and the second answer is used', async () => {
    const { exec, calls } = fakeExec([VALID.slice(0, 40), VALID])
    const tasks = await listTaktTasks(PROJECT, exec)
    assert.equal(calls.length, 2)
    assert.deepEqual(tasks.map((task) => task.name), ['ols-g001-e1'])
  })

  test('two broken answers in a row fail with a parse error after exactly one retry', async () => {
    const { exec, calls } = fakeExec([VALID.slice(0, 40), VALID.slice(0, 20), VALID])
    await assert.rejects(listTaktTasks(PROJECT, exec), (error: unknown) => error instanceof JsonParseError)
    assert.equal(calls.length, 2)
  })

  test('a command failure is returned without retrying', async () => {
    let calls = 0
    await assert.rejects(listTaktTasks(PROJECT, async () => {
      calls += 1
      throw new CommandFailedError('takt', 1, {})
    }), (error: unknown) => error instanceof CommandFailedError)
    assert.equal(calls, 1)
  })
})

for (const entry of ['.takt', '.takt/.gitignore']) {
  for (const targetExists of [true, false]) {
    test(`rejects a linked ${entry} before running TAKT (target exists: ${targetExists})`, async () => {
      await fixtureFiles(async (base, write) => {
        const project = join(base, 'sample-app')
        await mkdir(project)
        const target = join(base, 'sample-target')
        if (entry === '.takt' && targetExists) await write('sample-target/tasks.yaml', 'tasks: []')
        if (entry === '.takt/.gitignore') {
          await write('sample-app/.takt/tasks.yaml', 'tasks: []')
          if (targetExists) await write('sample-target', 'example')
        }
        const path = join(project, entry)
        await symlink(target, path)
        const { exec, calls } = fakeExec([])
        await assert.rejects(readTaktProject(project, 0, exec),
          (error: unknown) => error instanceof UnsafeTaktPathError && error.message.includes(path))
        assert.deepEqual(calls, [])
      })
    })
  }
}

test('reads exact TAKT run slugs in the clone and prefers instructions in the project', async () => {
  await fixtureFiles(async (base, write) => {
    const project = join(base, 'sample-app')
    const clone = join(base, 'sample-clone')
    const slug = '20260115-100000-ols-g001-e1-abc123'
    const startTime = '2026-01-15T10:00:00.000Z'
    const now = Date.parse(startTime) + 60_000
    const log = (instructionId: number) => JSON.stringify({ type: 'issued', instructionId })
    const content = 'Verify the sample application'
    await write('sample-app/.takt/tasks.yaml', 'tasks: []')
    await write(`sample-clone/.takt/runs/${slug}/meta.json`, {
      task: content, status: 'running', currentIteration: 1, startTime, updatedAt: startTime,
      stepExecutions: [{ workflow: 'example-workflow', step: 'verify', count: 1 }]
    })
    await write('sample-clone/.takt/runs/20260115-110000-ols-g001-e10-abc123/meta.json', '{}')
    const cloneInstructions = `sample-clone/.takt/runs/${slug}/interventions.jsonl`
    await write(cloneInstructions, [log(1), log(2)].join('\n'))
    await write(`sample-app/.takt/runs/${slug}/interventions.jsonl`, [
      log(1), JSON.stringify({ type: 'delivered', instructionIds: [1] })
    ].join('\n'))
    const answer = JSON.stringify({ tasks: [{
      name: 'ols-g001-e1', kind: 'running', worktreePath: clone, data: { task: content }
    }] })
    const { exec, calls } = fakeExec([answer, answer, answer, answer])
    const run = (await readTaktProject(project, now, exec))?.tasks[0]
    assert.deepEqual(run?.progress?.current, { workflow: 'example-workflow', step: 'verify' })
    assert.equal(run?.progress?.elapsedMs, 60_000)
    assert.deepEqual(run?.instructions, { pending: 0, delivered: 1, unconsumed: 0 })
    await rm(join(base, `sample-app/.takt/runs/${slug}/interventions.jsonl`))
    assert.deepEqual((await readTaktProject(project, now, exec))?.tasks[0].instructions,
      { pending: 2, delivered: 0, unconsumed: 0 })
    await rm(join(base, cloneInstructions))
    assert.deepEqual((await readTaktProject(project, now, exec))?.tasks[0].instructions,
      { pending: 0, delivered: 0, unconsumed: 0 })
    await rm(join(base, `sample-clone/.takt/runs/${slug}`), { recursive: true })
    const pending = (await readTaktProject(project, now, exec))?.tasks[0]
    assert.equal(pending?.progress, undefined)
    assert.deepEqual(pending?.instructions, { pending: 0, delivered: 0, unconsumed: 0 })
    assert.equal(await readTaktProject(clone, now, exec), null)
    assert.equal(calls.length, 4)
  })
})

test('reuses the takt list answer while tasks.yaml is unchanged, for at most a minute', async () => {
  await fixtureFiles(async (base, write) => {
    const project = join(base, 'sample-app')
    await write('sample-app/.takt/tasks.yaml', 'tasks: []')
    const answer = (name: string) => JSON.stringify({ tasks: [{ name, kind: 'running' }] })
    const { exec, calls } = fakeExec([answer('first'), answer('second'), answer('third'), answer('fourth')])
    const cache = createTaskListCache()
    const names = async (now: number) => (await readTaktProject(project, now, exec, cache))?.tasks.map(({ name }) => name)
    assert.deepEqual(await names(0), ['first'])
    assert.deepEqual(await names(59_999), ['first'])
    assert.equal(calls.length, 1)
    assert.deepEqual(await names(60_000), ['second'])
    assert.equal(calls.length, 2)
    await write('sample-app/.takt/tasks.yaml', 'tasks: [] # a task changed')
    assert.deepEqual(await names(60_001), ['third'])
    assert.deepEqual(await readTaktProject(project, 60_002, exec).then((value) => value?.tasks[0].name), 'fourth')
    assert.equal(calls.length, 4)
  })
})

test('reads Orca worktrees and normalizes agent states and messages', async () => {
  const details = { repo: 'sample-app', displayName: 'Example branch', workspaceKind: 'git' }
  const { exec, calls } = fakeExec([JSON.stringify({ result: { worktrees: [
    { ...details, path: PROJECT, branch: 'refs/heads/feature/x', agents: [
      { agentType: 'claude', state: 'blocked', lastAssistantMessage: 'Approve?', prompt: 'Run the checks',
        updatedAt: '2026-01-15T10:00:00.000Z' },
      { agentType: null, state: 'waiting', lastAssistantMessage: 'Reply, please' }
    ] },
    { ...details, path: `${PROJECT}-extra`, branch: 'main',
      agents: [{ agentType: 'codex', state: 'working', prompt: 'Running tests' }] },
    { ...details, path: `${PROJECT}/folder`, branch: null, workspaceKind: 'folder-workspace', agents: [] }
  ] } })])
  const trees = await listWorktrees(exec)
  assert.deepEqual(calls[0].args, ['worktree', 'ps', '--json'])
  assert.ok(calls[0].options.timeoutMs > 0)
  assert.deepEqual(trees.map(({ path, branch, kind }) => [path, branch, kind]),
    [[PROJECT, 'feature/x', 'git'], [`${PROJECT}-extra`, 'main', 'git'], [`${PROJECT}/folder`, null, 'folder']])
  assert.deepEqual(trees.flatMap(({ agents }) => agents.map(({ agent, state, message }) => [agent, state, message])),
    [['claude', 'permission', 'Approve?'], [null, 'waiting', 'Reply, please'], ['codex', 'working', 'Running tests']])
  assert.deepEqual(trees[0].agents[0], { agent: 'claude', state: 'permission', message: 'Approve?', title: null,
    updatedAt: Date.UTC(2026, 0, 15, 10) })
})

test('reads a direct TAKT run without a suffix and restores the step from its resume stack', async () => {
  await fixtureFiles(async (base, write) => {
    const project = join(base, 'sample-app')
    const slug = '20260115-100001-fix-the-login-copy-more-detail'
    const path = `sample-app/.takt/runs/${slug}`
    const metaPath = `${path}/meta.json`
    const startTime = '2026-01-15T10:00:00.400Z'
    const now = Date.parse(startTime) + 60_000
    const content = 'Fix the login copy\nmore detail'
    const plan = { workflow: 'agora-development-core', step: 'plan' }
    const metadata = {
      status: 'running', currentIteration: 7, startTime, updatedAt: startTime,
      stepExecutions: [{ ...plan, count: 2 }, { workflow: 'agora-peer-review', step: 'final-gate', count: 1 }],
      resume_point: { stack: [plan] }
    }
    await write('sample-app/.takt/tasks.yaml', 'tasks: []')
    await write(metaPath, { ...metadata, task: content })
    await write(`${path}/interventions.jsonl`, JSON.stringify({ type: 'issued', instructionId: 1 }))
    const answer = JSON.stringify({ tasks: [{
      name: 'fix-the-login-copy', kind: 'running', startedAt: startTime, data: { task: content }
    }] })
    const task = (await readTaktProject(project, now, fakeExec([answer]).exec))?.tasks[0]
    assert.deepEqual(task?.progress?.current, plan)
    assert.equal(task?.progress?.mainline[0].count, 2)
    assert.equal(task?.progress?.mainline[0].mark, 'current')
    assert.deepEqual(task?.instructions, { pending: 1, delivered: 0, unconsumed: 0 })
    assert.equal(Object.hasOwn(task ?? {}, 'content'), false)

    for (const candidate of [{ ...metadata, task: 'Fix the login copy\nother detail' }, metadata]) {
      await write(metaPath, candidate)
      const unmatched = (await readTaktProject(project, now, fakeExec([answer]).exec))?.tasks[0]
      assert.equal(unmatched?.progress, undefined)
      assert.deepEqual(unmatched?.instructions, { pending: 0, delivered: 0, unconsumed: 0 })
    }

    await write(metaPath, '{')
    await assert.rejects(readTaktProject(project, now, fakeExec([answer]).exec),
      (error: unknown) => error instanceof JsonParseError)
  })
})

test('uses each task start time when duplicate TAKT names truncate to the same slug', async () => {
  await fixtureFiles(async (base, write) => {
    const name = 'example-task-'.padEnd(30, 'x')
    const data = { task: 'Run the release checks' }
    const times = [
      { slugTime: '100001', startedAt: '2026-01-15T10:00:00Z', suffix: 'abc123', step: 'plan', count: 1 },
      { slugTime: '100502', startedAt: '2026-01-15T10:05:00Z', suffix: 'def456', step: 'verify', count: 2 }
    ]
    await write('sample-app/.takt/tasks.yaml', 'tasks: []')
    for (const { slugTime, startedAt, suffix, step, count } of times) {
      const path = `sample-app/.takt/runs/20260115-${slugTime}-${name}-${suffix}`
      await write(`${path}/meta.json`, {
        task: data.task, status: 'running', currentIteration: count, startTime: startedAt, updatedAt: startedAt,
        stepExecutions: [{ workflow: 'example-workflow', step, count }]
      })
      await write(`${path}/interventions.jsonl`, Array.from({ length: count }, (_, index) =>
        JSON.stringify({ type: 'issued', instructionId: index + 1 })).join('\n'))
    }
    const answer = JSON.stringify({ tasks: [
      { name, kind: 'running', startedAt: times[0].startedAt, data },
      { name: `${name}-1`, kind: 'running', startedAt: times[1].startedAt, data }
    ] })
    const project = await readTaktProject(join(base, 'sample-app'), Date.UTC(2026, 0, 15, 11), fakeExec([answer]).exec)
    assert.deepEqual(project?.tasks.map((task) => [task.name, task.progress?.current?.step, task.instructions?.pending]),
      [[name, 'plan', 1], [`${name}-1`, 'verify', 2]])
  })
})

test('attaches TAKT records to their task directory, including when waiting for a retry', async () => {
  await fixtureFiles(async (base, write) => {
    const project = join(base, 'sample-app')
    const name = 'example-task-'.padEnd(30, 'x')
    const startTime = '2026-01-15T10:00:00Z'
    const now = Date.parse(startTime) + 60_000
    const runPath = `sample-app/.takt/runs/20260115-100001-${name}-abc123`
    const step = { workflow: 'example-workflow', step: 'plan', count: 1 }
    const first = {
      name, kind: 'completed', startedAt: startTime,
      data: { task: 'Implement using only the files in `.takt/tasks/example-a`.\nPrimary spec: `.takt/tasks/example-a/order.md`.' }
    }
    const second = {
      name: `${name}-1`, kind: 'pending', startedAt: null,
      data: { task: 'Implement using only the files in `.takt/tasks/example-b`.\nPrimary spec: `.takt/tasks/example-b/order.md`.' }
    }
    await write('sample-app/.takt/tasks.yaml', 'tasks: []')
    await write(`${runPath}/meta.json`, {
      task: 'Task: Example\nTask directory: example-a\n\nExample task body',
      status: 'completed', startTime, updatedAt: startTime, stepExecutions: [step]
    })
    await write(`${runPath}/interventions.jsonl`, JSON.stringify({ type: 'issued', instructionId: 1 }))
    const answer = JSON.stringify({ tasks: [first, second] })
    const runs = await readTaktProject(project, now, fakeExec([answer]).exec)
    assert.deepEqual(runs?.tasks.map((task) => ({
      name: task.name,
      step: task.progress?.mainline[0].step,
      instructions: task.instructions
    })), [
      { name, step: 'plan', instructions: { pending: 1, delivered: 0, unconsumed: 0 } },
      { name: second.name, step: undefined, instructions: { pending: 0, delivered: 0, unconsumed: 0 } }
    ])
    assert.equal(runs?.tasks[1].progress, undefined)

    const retry = JSON.stringify({ tasks: [{ ...first, kind: 'pending', startedAt: null }] })
    const retried = (await readTaktProject(project, now, fakeExec([retry]).exec))?.tasks[0]
    assert.deepEqual(retried?.progress, runs?.tasks[0].progress)
    assert.deepEqual(retried?.instructions, runs?.tasks[0].instructions)
  })
})

test('reads GitHub PR checks and reviews and sorts an open PR ahead of a closed PR', async () => {
  const first = 'https://github.com/example-org/sample-app/pull/1'
  const second = 'https://github.com/example-org/sample-app/pull/2'
  const open = { url: second, headRefName: 'feature/example', state: 'OPEN', isDraft: true, reviewDecision: 'CHANGES_REQUESTED',
    statusCheckRollup: [{ state: 'SUCCESS' }, { status: 'COMPLETED', conclusion: 'FAILURE' }] }
  const { exec, calls } = fakeExec([
    JSON.stringify([open]),
    JSON.stringify([
      { url: first, headRefName: 'feature/example', state: 'MERGED', mergedAt: '2026-01-15T10:00:00Z' },
      { url: second, headRefName: 'feature/example', state: 'OPEN', isDraft: true }
    ])
  ])
  const prs = await listPullRequests('example-org/sample-app', undefined, exec)
  assert.equal(calls.length, 2)
  // Only the open PRs carry the slow check rollup; the full list is read without it.
  assert.deepEqual(calls[0].args.slice(0, 6), ['pr', 'list', '--repo', 'github.com/example-org/sample-app', '--state', 'open'])
  assert.match(calls[0].args.at(-1) ?? '', /statusCheckRollup/)
  assert.deepEqual(calls[1].args.slice(0, 6), ['pr', 'list', '--repo', 'github.com/example-org/sample-app', '--state', 'all'])
  assert.ok(!calls[1].args.at(-1)?.includes('statusCheckRollup'))
  assert.ok(calls.every(({ args }) => args[args.indexOf('--limit') + 1] === '200'))
  assert.ok(calls[0].options.timeoutMs > 8_000)
  assert.deepEqual(prs.map(({ url, state, checks, changesRequested, draft }) => [url, state, checks, changesRequested, draft]),
    [[second, 'open', 'failure', true, true], [first, 'merged', 'none', false, false]])
})

test('reads PRs with GH_CONFIG_DIR set to the given gh config folder', async () => {
  const { exec, calls } = fakeExec(['[]', '[]', '[]', '[]'])
  await listPullRequests('example-org/sample-app', '/home/example/.config/gh-example', exec)
  assert.ok(calls.every(({ options }) => options.env?.GH_CONFIG_DIR === '/home/example/.config/gh-example'))
  await listPullRequests('example-org/sample-app', undefined, exec)
  assert.ok(calls.slice(2).every(({ options }) => options.env?.GH_CONFIG_DIR === process.env.GH_CONFIG_DIR))
})

test('reads git changes, unpushed commits and the GitHub repository from origin', async () => {
  const status = '# branch.oid 0123abc\n# branch.head feature/example\n# branch.upstream origin/feature/example\n' +
    '# branch.ab +3 -1\n? readme.md\n'
  const { exec, calls } = fakeExec([status, 'git@github.com:example-org/sample-app.git\n'])
  assert.deepEqual(await readGitStatus(PROJECT, exec), { dirty: true, unpushed: 3 })
  assert.equal(await readGitHubRepository(PROJECT, exec), 'example-org/sample-app')
  assert.ok(calls.every(({ file, options }) => file === 'git' && options.cwd === PROJECT && options.timeoutMs > 0))
  assert.deepEqual(calls[0].args.slice(-3), ['status', '--porcelain=v2', '--branch'])
  assert.equal(await readGitHubRepository(PROJECT, fakeExec(['ssh://git@example.com/example-org/sample-app']).exec), null)
  // A clean branch with nothing ahead.
  assert.deepEqual(await readGitStatus(PROJECT, fakeExec(['# branch.head main\n# branch.upstream origin/main\n# branch.ab +0 -0\n']).exec),
    { dirty: false, unpushed: 0 })
})

test('a branch without an upstream has an unknown unpushed count, not an error', async () => {
  assert.deepEqual(await readGitStatus(PROJECT, fakeExec(['# branch.oid 0123abc\n# branch.head feature/local\n']).exec),
    { dirty: false, unpushed: null })
})

test('reads ols title, status and execution conclusions from their files', async () => {
  await fixtureFiles(async (base, write) => {
    const dir = '.ol-soldiers/goals/g001'
    await write(`${dir}/goal.json`, { title: 'Sample goal' })
    await write(`${dir}/state.json`, { status: 'confirmed' })
    await write(`${dir}/executions/g001-e1/evaluation/evaluation.json`, { conclusion: 'not_achieved' })
    await write(`${dir}/executions/g001-e2/order.md`, 'Example task')
    await write('.ol-soldiers/goals/g002/goal.json', '{"title": "half writ')
    const skipped: string[] = []
    const [goal, ...rest] = await listGoals(base, (gid) => skipped.push(gid))
    assert.equal(rest.length, 0)
    assert.deepEqual(skipped, ['g002'])
    assert.equal(goal.title, 'Sample goal')
    assert.equal(goal.status, 'confirmed')
    assert.deepEqual(goal.executions.sort((a, b) => a.eid.localeCompare(b.eid)),
      [{ eid: 'g001-e1', conclusion: 'not_achieved' }, { eid: 'g001-e2', conclusion: null }])
  })
})

test('stdoutToFile keeps all of a large output from a program that exits right after writing it', async () => {
  const script = "process.stdout.write('x'.repeat(1 << 20)); process.exit(0)"
  const stdout = await exec(process.execPath, ['-e', script], { timeoutMs: 20_000, stdoutToFile: true })
  assert.equal(stdout.length, 1 << 20)
})

test('stdoutToFile reports a non-zero exit and a timeout like the pipe mode', async () => {
  await assert.rejects(exec(process.execPath, ['-e', 'process.exit(3)'], { timeoutMs: 20_000, stdoutToFile: true }),
    (error: unknown) => error instanceof CommandFailedError && error.code === 3)
  await assert.rejects(exec(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], { timeoutMs: 100, stdoutToFile: true }),
    (error: unknown) => error instanceof AdapterTimeoutError)
})

test('keeps the last snapshot in a file only its owner can read, and ignores a broken file or another format', async () => {
  await fixtureFiles(async (base, write) => {
    const path = join(base, 'state', 'agent-board', 'last-snapshot.json')
    assert.equal(await readLastSnapshot(path), null)
    const snapshot = {
      tiles: [], pinned: [], groups: [], roots: [], appearance: 'app' as const,
      updatedAt: 1, errors: []
    }
    await writeLastSnapshot(path, snapshot)
    assert.deepEqual(await readLastSnapshot(path), snapshot)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.deepEqual(await readdir(join(base, 'state', 'agent-board')), ['last-snapshot.json'])
    await writeLastSnapshot(path, { ...snapshot, updatedAt: 2 })
    assert.equal((await readLastSnapshot(path))?.updatedAt, 2)

    const relative = 'state/agent-board/last-snapshot.json'
    await write(relative, '{"format": 1, "snapshot": ')
    assert.equal(await readLastSnapshot(path), null)
    await write(relative, { format: SNAPSHOT_FORMAT + 1, snapshot })
    assert.equal(await readLastSnapshot(path), null)
    await write(relative, { format: SNAPSHOT_FORMAT, snapshot: { ...snapshot, groups: 'none' } })
    assert.equal(await readLastSnapshot(path), null)
  })
})

test('keeps tile numbers and names in a file only its owner can read, and drops what is broken', async () => {
  await fixtureFiles(async (base, write) => {
    const path = join(base, 'state', 'agent-board', 'tile-memory.json')
    assert.deepEqual(await readTileMemory(path), { numbers: {}, names: {} })
    const memory = {
      numbers: { '["all",null]': [['pane-a', 1, 10], ['pane-b', 3, 20]] as [string, number, number][] },
      names: { 'pane-a': { name: 'ログイン修正', savedAt: 5 } }
    }
    await writeTileMemory(path, memory)
    assert.deepEqual(await readTileMemory(path), memory)
    assert.equal((await stat(path)).mode & 0o777, 0o600)

    const relative = 'state/agent-board/tile-memory.json'
    await write(relative, '{"format": 1, ')
    assert.deepEqual(await readTileMemory(path), { numbers: {}, names: {} })
    await write(relative, { format: TILE_MEMORY_FORMAT + 1, ...memory })
    assert.deepEqual(await readTileMemory(path), { numbers: {}, names: {} })
    await write(relative, { format: TILE_MEMORY_FORMAT, numbers: { good: [['k', 2, 1]], bad: [['k', 'two', 1]] },
      names: { a: { name: '  ok  ', savedAt: 1 }, b: { name: 3, savedAt: 1 }, c: 'text' } })
    assert.deepEqual(await readTileMemory(path), { numbers: { good: [['k', 2, 1]] }, names: { a: { name: 'ok', savedAt: 1 } } })
  })
})

test('a tile name is one trimmed line of at most 40 characters, and the memory keeps only the newest names and views', () => {
  assert.equal(cleanTileName('  ログイン\n  修正  '), 'ログイン 修正')
  assert.equal(cleanTileName('   '), null)
  assert.equal(cleanTileName(3), null)
  assert.equal(Array.from(cleanTileName('あ'.repeat(50)) ?? '').length, 40)
  const names = Object.fromEntries(Array.from({ length: 305 }, (_, index) => [`k${index}`, { name: 'n', savedAt: index }]))
  const numbers = Object.fromEntries(Array.from({ length: 25 }, (_, index) =>
    [`v${index}`, [[`k${index}`, 1, index]] as [string, number, number][]]))
  const trimmed = trimTileMemory({ names, numbers }, 'v0')
  assert.equal(Object.keys(trimmed.names).length, 300)
  assert.ok(!('k0' in trimmed.names) && 'k304' in trimmed.names, 'the oldest names go')
  assert.equal(Object.keys(trimmed.numbers).length, 20)
  assert.ok('v0' in trimmed.numbers && 'v24' in trimmed.numbers && !('v1' in trimmed.numbers), 'the view just saved stays')
})

test('a last snapshot from the board before agent tiles is ignored', async () => {
  await fixtureFiles(async (base, write) => {
    const path = join(base, 'state', 'agent-board', 'last-snapshot.json')
    const relative = 'state/agent-board/last-snapshot.json'
    // One tile per task and no root list: the shape written with format 1.
    const before = { pinned: [], groups: [], defaultScope: 'all', appearance: 'app', quota: null, updatedAt: 1, errors: [] }
    assert.ok(SNAPSHOT_FORMAT > 1, 'the format is raised for the new shape')
    await write(relative, { format: 1, snapshot: before })
    assert.equal(await readLastSnapshot(path), null)
    const { defaultScope, ...current } = before
    // Format 2 had tiles and roots, but still carried the removed scope setting.
    await write(relative, { format: 2, snapshot: { ...current, tiles: [], roots: [], defaultScope } })
    assert.equal(await readLastSnapshot(path), null)
    // The current format without the tiles or the roots is not a snapshot either.
    await write(relative, { format: SNAPSHOT_FORMAT, snapshot: { ...current, roots: [] } })
    assert.equal(await readLastSnapshot(path), null)
    await write(relative, { format: SNAPSHOT_FORMAT, snapshot: { ...current, tiles: [] } })
    assert.equal(await readLastSnapshot(path), null)
    await write(relative, { format: SNAPSHOT_FORMAT, snapshot: { ...current, tiles: [], roots: [] } })
    assert.deepEqual(await readLastSnapshot(path), { ...current, tiles: [], roots: [] })
  })
})
