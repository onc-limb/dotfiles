# Agent Board Core

Orca の Agent Board が使用する Rust のライブラリと実行ファイルです。一覧、分類、会話、TAKT の進捗と手順、タイル番号と名前の保存、指示の送信、許可への応答、ボードを開く先の決定を扱います。TypeScript の worker は子プロセスとの通信と Orca API の呼び出しを担当します。

```bash
cargo build --release --locked --manifest-path crates/agent-board-core/Cargo.toml
crates/agent-board-core/target/release/agent-board-core serve
```

`install.sh` は cargo が利用できるときに release ビルドを行い、`~/.local/bin/agent-board-core` に配置します。ライブラリには `Board`、`BoardOptions`、`Host`、`CommandRunner` と protocol の型があります。実行ファイルは `SystemRunner` と標準入出力を使う `BridgeHost` を組み合わせます。

## TypeScript と Rust の対応

| TypeScript | Rust |
| --- | --- |
| `protocol.ts`, `requests.js` | `src/protocol.rs`, `src/requests.rs` |
| `paths.js`, `model.ts`, `row-state.js`, `run-state.js` | `src/paths.rs`, `src/model.rs`, `src/row_state.rs`, `src/run_state.rs` |
| 旧 `worker.ts` の閲覧、更新、タイル記憶 | `src/board.rs` |
| 旧 `worker.ts` の送信と `adapters/mcp.ts` | `src/board.rs`、`src/send.rs`、`src/adapters/{orca,takt,mcp}.rs` |
| 旧 `terminal-dialog.ts` と `open-board.ts` の行き先選択 | `src/terminal_dialog.rs`、`src/open_target.rs` |
| `adapters/{exec,files,git,github,host,ledger,ols,orca,takt,transcript}.ts` | `src/adapters/` の同名モジュール |
| `adapters/{snapshot-store,takt-launchers,tile-memory}.ts` | `src/adapters/{snapshot_store,takt_launchers,tile_memory}.rs` |
| `adapters/test-fixtures.ts` | `tests/support/mod.rs` と `tests/golden.rs` の差し替え |
| 標準入出力による接続 | `src/main.rs`, `src/serve.rs` |
| JavaScript の数値・日時・パスと Node のハッシュ API | `src/js/mod.rs`, `src/sha256.rs` |

## serve のやり取り

標準入力と標準出力の各行は UTF-8 の JSON です。接続部は `{"id","method","params"}` を送り、`{"id","result"}` または `{"id","error":{"code","message"}}` を受け取ります。標準入力を開いたまま次の要求を送ると、スナップショットが存在しないときに `{"id":1,"result":null}` を返します。

```json
{"id":1,"method":"board.lastSnapshot","params":{}}
```

| method | params | result |
| --- | --- | --- |
| `board.snapshot` | `{"scope":"all"}`。値は `all`、`fast`、`slow` | `BoardSnapshot` |
| `board.lastSnapshot` | `{}` | `BoardSnapshot` または `null` |
| `board.refreshWorkspace` | `workspaceId`、`workspaceListId`、`path`、`removed` | `BoardSnapshot` |
| `board.conversation` | `orcaSessionId`、`limit`（1〜100） | `Conversation` |
| `board.taktSteps` | `projectPath`、`runSlug` | `StepLogEntry[]` |
| `board.tileMemory` | `{}` | `TileMemory` |
| `board.saveTileNumbers` | `view`、`numbers`（`[rowKey, number, seenAt][]`） | `null` |
| `board.renameTile` | `key`、`name`（文字列または `null`） | 記憶した名前または `null` |
| `board.send` | `target`（`chat`、`terminal`、`takt`）、`text`、`mode` | `{status, message}` |
| `board.readDialog` | `orcaSessionId` | 端末のダイアログまたは `null` |
| `board.answerDialog` | `orcaSessionId`、`id`、`answer`（番号、`next`、`cancel`） | `{status, dialog}`。失敗時に `message` |
| `board.checkBoardFiles` | `{}` | 設定やファイルの案内が必要なら `{message}`、読めるボードがあれば `null` |
| `board.openTarget` | `workspaces`、`workspaceId`（選択中の ID または `null`） | `{workspaceId, path}`（ワークスペース内の相対パス）または `{message}` |

`open-board` は最初に `board.checkBoardFiles` を呼び、案内があればその文面を返します。読めるボードがあれば、接続部は Orca から取得したワークスペースの一覧と選択中の ID を `board.openTarget` に渡します。中核は要求ごとに設定を問い合わせ、ボードのファイルを読みます。接続部はコマンドごとに Orca の設定を一度読み、確認と行き先決定の両方に同じ値を返します。単独の `board.openTarget` と refresh はその時点の設定を使います。設定やワークスペースの取得が失敗したときは、そのエラーを返します。

Core も同じ標準出力から Host に問い合わせます。接続部は同じ ID の応答を標準入力へ返します。Core の問い合わせは `host-1` のような連番を持ちます。`method` がある行は要求として扱うので、接続部の要求 ID が同じ文字列でも問い合わせの応答とは衝突しません。

```json
{"id":"host-1","method":"host.settings","params":{}}
{"id":"host-1","result":{"roots":"example | work | ~/src/example","appearance":"app"}}
```

| Core の問い合わせ | params | Host の result |
| --- | --- | --- |
| `host.settings` | `{}`。ボードの確認時は `{"request":"board.checkBoardFiles"}`、行き先決定時は `{"request":"board.openTarget"}` | Orca の設定オブジェクト |
| `host.workspaceList` | `{"includeStatus":true}` | `{"workspaces":[...]}` |
| `host.listSessions` | `{"workspaceId":"ws","limit":200}` | `{"sessions":[...],"truncated":false}` |

`{"method":"cancel","params":{"id":1}}` は保留中の要求を取り消し、その ID に `cancelled` を一度返します。待ち行列にある refresh は開始前に除外されます。取り消した ID の遅れて届く結果は廃棄されます。未知 ID の取り消しは応答を生成しません。

要求のエラーコードは `invalid_json`、`invalid_request`、`unknown_method`、`invalid_params`、`cancelled`、`failed` です。Host の失敗と時間切れは、refresh の `errors` にソース名とともに入ります。要求の処理中に panic が起きた場合は、その要求に `failed` を返します。標準入力を閉じると、未開始の要求には `cancelled` を返し、実行中の処理と書き込みを待って終了します。

通常のソース期限は 20 秒、GitHub ソースは 30 秒です。コマンドごとの期限は GitHub が 20 秒、それ以外が 8 秒です。`AGENT_BOARD_SOURCE_TIMEOUT_MS` に正の整数のミリ秒を指定すると、テストや診断で通常のソース期限を変えられます。状態は `$HOME/.local/state/agent-board/` にある format 3 の `last-snapshot.json`、format 1 の `tile-memory.json`、既存の transcript リンクを利用します。

## Golden テスト

移植した処理の `expected` は旧 TypeScript 版から `GOLDEN_WRITE=1 orca plugin test orca/plugins/agent-board` で生成した固定値です。切り替え後は Rust のテストで照合します。変更を意図した場合は入力と期待値をレビューして更新し、Rust の出力からの一括再生成は行いません。プラグインの `golden.test.ts` は、`model/` のうち画面に残る `classifyRow` だけを呼ぶシナリオを選んで実行します。現在の対象は `model/model-14.json`〜`model-20.json` の 7 件です。

```sh
cargo test --locked --manifest-path crates/agent-board-core/Cargo.toml
orca plugin test orca/plugins/agent-board
```

各 JSON は `description`、`target`、`input`、`expected` を持ちます。Board の `steps` は同じ Board に順に適用します。テストは `{{base}}` を一時ディレクトリに展開し、エラー内の一時ファイル名の PID と連番を正規化します。送信の fixture は外部コマンドの引数、takt-mcp の作業ディレクトリと送受信、停止も記録します。オブジェクトのキー順を無視し、配列の順序、値、null、フィールドの有無を比較します。JSON の値として読めない差は `expectedJson` と `rustExpectedJson`、差の理由は `knownDifference` に記録します。

画面側の 5 ファイルのテストデータは `orca/plugins/agent-board/src/test-data/` にあります。既存の画面側の検査に加え、`screen_test_data_matches_the_core` が各入力に対する中核の出力を照合します。

## テストの対応

以下の JSON パスは `tests/golden/` からの相対パスです。Rust のテスト名は `tests/serve.rs` または併記したモジュールにあります。

### `model.test.ts`

| 旧テスト | 移行先または扱い |
| --- | --- |
| a well-formed line becomes a root and ~ expands to the home folder | `model/model-01.json` |
| malformed lines become errors with their line numbers and blank lines are skipped | `model/model-02.json` |
| an optional fourth column names the gh config folder, which must be absolute or start with ~ | `model/model-03.json` |
| only a leading ~ expands; an absolute path stays as written | `model/model-04.json` |
| one row per Orca worktree, with the root rows pinned first | `model/model-05.json` |
| a row takes the work or private kind of the root it sits under | `model/model-06.json` |
| a conversation on ols/<eid> goes to the TAKT run of that task, others stay on the row | `model/model-07.json` |
| names that only look alike are not tied together | `model/model-08.json` |
| keeps known TAKT conversations out of ordinary history when runs are unavailable | `model/model-09.json` |
| moves an ols conversation from the root to the run on the project row | `model/model-10.json` |
| a TAKT clone at the same path as an Orca worktree goes to that row, not the project row | `model/model-11.json` |
| a clone path that only shares a prefix with a worktree stays on the project row | `model/model-12.json` |
| an ols goal is tied to the TAKT run named ols-<eid> and sits on that run's row | `model/model-13.json` |
| an agent waiting for a reply or a permission needs attention | `model/model-14.json` |
| a failed TAKT run needs attention, also when it stopped by exceeding or failing its PR | `model/model-15.json` |
| a PR whose CI failed or that has changes requested needs attention | `model/model-16.json` |
| a working agent or a running or pending TAKT run is active | `model/model-17.json` |
| attention wins over active when a row matches both | `model/model-18.json` |
| completed exactly 24 hours ago is still recent, 1 ms later it is not | `model/model-19.json` |
| a row that matches nothing is idle | `model/model-20.json` |
| a row that meets every condition is a candidate | `model/model-21.json` |
| only idle rows are candidates | `model/model-22.json` |
| an open PR keeps the row | `model/model-23.json` |
| uncommitted changes or unpushed commits keep the row | `model/model-24.json` |
| unknown git state is not treated as clean | `model/model-25.json` |
| the main checkout of a project is never a candidate | `model/model-26.json` |
| unavailable PR data is not treated as no PR | `model/model-27.json` |
| a live agent keeps the row | `model/model-28.json` |
| exactly the configured days is not yet a candidate, 1 ms more is | `model/model-29.json` |
| the number of days comes from the argument | `model/model-30.json` |
| pins roots first and orders groups attention, active, recent, idle, newest first inside each | `model/model-31.json` |
| joins PRs by repository worktree and exact branch before classifying the row | `model/model-32.json` |
| uses the execution PR URL independently of the row and execution branches | `model/model-33.json` |
| groups repeated ols executions and summarizes the most urgent run with its current step | `model/model-34.json` |
| ties only the matching root agent to the ledger worktree | `model/model-35.json` |
| the task row takes the work or private kind of its root from the roots setting | `model/model-36.json` |
| two tied agents have separate tiles while the Orca worktree keeps its own agent | `model/model-37.json` |
| a merged ledger row uses Orca’s branch for its open PR and cleanup eligibility | `model/model-38.json` |
| a ledger whose pane is absent names a band row while both other agents get their own tiles | `model/model-39.json` |
| ledger activity keeps the latest agent timestamps and drops removed ledger paths | `model/model-40.json` |
| a ledger at the root path itself is not a task and does not rename the root row | `model/model-41.json` |
| the task row gets the PR and git state read for its path | `model/model-42.json` |
| a stopped task row follows the cleanup guards: unknown, dirty or unpushed git keeps it | `model/model-43.json` |
| merging a ledger into a main checkout keeps it out of the cleanup candidates | `model/model-44.json` |
| without ledgers the rows are as before | `model/model-45.json` |

### `progress.test.ts`

| 旧テスト | 移行先または扱い |
| --- | --- |
| running in peer-review: marks, nested steps and the innermost step | `model/progress-01.json` |
| a newly recorded reimplement step stays under implement after peer-review | `model/progress-02.json` |
| marks plan-review current in the board while its plan-revise step runs | `model/progress-03.json` |
| marks plan-review current in the board while its plan-review-2 step runs | `model/progress-04.json` |
| marks peer-review current in the board while its replan step runs | `model/progress-05.json` |
| keeps plan-review current before and after the first plan-revise record is saved | `model/progress-06.json` |
| keeps plan-review current before and after the first plan-review-2 record is saved | `model/progress-07.json` |
| keeps implement current before and after the first replan record is saved | `model/progress-08.json` |
| keeps peer-review current before and after the first replan record is saved | `model/progress-09.json` |
| keeps plan-review current after write_tests sends planning back, before saving plan-revise | `model/progress-10.json` |
| keeps plan-review current after write_tests sends planning back, after saving plan-revise | `model/progress-11.json` |
| keeps plan-review current after write_tests sends planning back, before saving plan-review-2 | `model/progress-12.json` |
| keeps plan-review current after write_tests sends planning back, after saving plan-review-2 | `model/progress-13.json` |
| marks plan-review current when requeued at plan-revise before its first record | `model/progress-14.json` |
| marks plan-review current when requeued at plan-revise after its first record | `model/progress-15.json` |
| marks plan-review current when requeued at plan-review-2 before its first record | `model/progress-16.json` |
| marks plan-review current when requeued at plan-review-2 after its first record | `model/progress-17.json` |
| requeued at replan: the detail has a current step with no mainline parent | `model/progress-18.json` |
| running early: steps not reached yet are pending with count 0 | `model/progress-19.json` |
| completed: no step is current and the elapsed time stops at the end | `model/progress-20.json` |
| failed: no step is current and without an end time the elapsed time stops at the last update | `model/progress-21.json` |
| sent back to plan: counts of 2, and the current step comes from the stack, not the last record | `model/progress-22.json` |
| without a stack the last record stands in for the current step | `model/progress-23.json` |
| a missing file counts zero of each | `model/progress-24.json` |
| issued, delivered and unconsumed instructions are counted apart | `model/progress-25.json` |
| after the run ends, the instructions it never used count as unconsumed, not pending | `model/progress-26.json` |
| a line still being appended is skipped, not fatal | `model/progress-27.json` |
| without the Agora core definition, steps follow first recorded order | `model/progress-28.json` |

### `step-log.test.ts`

| 旧テスト | 移行先または扱い |
| --- | --- |
| step_start and step_complete lines become the steps of the run in time order | `model/step-log-01.json` |
| the same words inside a message, a line still being written and other events are not steps | `model/step-log-02.json` |

### `adapters/adapters.test.ts`

| 旧テスト | 移行先または扱い |
| --- | --- |
| rejects with a timeout error naming the source when the work takes too long | `output_limit_and_source_timeout`（`src/adapters/exec.rs`） |
| passes the result through when the work finishes in time | `output_limit_and_source_timeout`（`src/adapters/exec.rs`） |
| reads the newest runs with their task folder, branch, progress and main checkout | `adapters/takt/pipeline.json` |
| keeps only the newest ${PIPELINE_RUNS} runs | `adapters/takt/pipeline.json` |
| is null for a worktree with a tasks.yaml or without runs, and refuses a linked .takt | `adapters/takt/pipeline.json` |
| runs takt list as JSON in the project folder with a time limit | `adapters/takt/cache-and-retry.json` |
| cut-off JSON is fetched once more and the second answer is used | `adapters/takt/cache-and-retry.json` |
| two broken answers in a row fail with a parse error after exactly one retry | `adapters/takt/command-failures.json` |
| a command failure is returned without retrying | `adapters/takt/command-failures.json` |
| rejects a linked ${entry} before running TAKT (target exists: ${targetExists}) | `adapters/takt/symlinks.json` |
| reads exact TAKT run slugs in the clone and prefers instructions in the project | `adapters/takt/clone-and-instructions.json` |
| reuses the takt list answer while tasks.yaml is unchanged, for at most a minute | `adapters/takt/cache-and-retry.json` |
| reads Orca worktrees and normalizes agent states and messages | `adapters/orca/reads.json` |
| reads a direct TAKT run without a suffix and restores the step from its resume stack | `adapters/takt/direct-run.json` |
| uses each task start time when duplicate TAKT names truncate to the same slug | `adapters/takt/duplicate-names.json` |
| attaches TAKT records to their task directory, including when waiting for a retry | `adapters/takt/task-directory.json` |
| reads GitHub PR checks and reviews and sorts an open PR ahead of a closed PR | `adapters/github/checks.json` |
| reads PRs with GH_CONFIG_DIR set to the given gh config folder | `adapters/github/checks.json` |
| reads git changes, unpushed commits and the GitHub repository from origin | `adapters/git/status-and-origin.json` |
| a branch without an upstream has an unknown unpushed count, not an error | `adapters/git/status-and-origin.json` |
| reads ols title, status and execution conclusions from their files | `adapters/ols/goals.json` |
| stdoutToFile keeps all of a large output from a program that exits right after writing it | `adapters/exec/file-output.json` |
| stdoutToFile reports a non-zero exit and a timeout like the pipe mode | `adapters/exec/failures.json` |
| keeps the last snapshot in a file only its owner can read, and ignores a broken file or another format | `adapters/snapshot-store/format-three.json` |
| keeps tile numbers and names in a file only its owner can read, and drops what is broken | `adapters/tile-memory/format-one.json` |
| a tile name is one trimmed line of at most 40 characters, and the memory keeps only the newest names and views | `adapters/tile-memory/format-one.json` |
| a last snapshot from the board before agent tiles is ignored | `adapters/snapshot-store/invalid.json` |

### `adapters/ledger.test.ts`

| 旧テスト | 移行先または扱い |
| --- | --- |
| uses AGENT_BOARD_LEDGER_DIR when it is set | `adapters/ledger/records.json` |
| falls back to ~/.local/state/agent-board/tasks when the variable is missing or empty | `adapters/ledger/records.json` |
| reads every field of one entry | `adapters/ledger/records.json` |
| reads the end time of an ended agent | `adapters/ledger/records.json` |
| reads an old entry without endedAt as an agent that has not ended | `adapters/ledger/records.json` |
| rejects an endedAt that is not null or an ISO 8601 time | `adapters/ledger/skipped.json` |
| accepts a missing branch written as null (a detached worktree) | `adapters/ledger/records.json` |
| rejects broken JSON, a missing field and a field of the wrong type | `adapters/ledger/skipped.json` |
| reads a well-formed entry whose worktree is still there | `adapters/ledger/records.json` |
| reads the directory named by AGENT_BOARD_LEDGER_DIR instead of the default | `adapters/ledger/records.json` |
| skips broken, incomplete and orphaned entries and temporary files, and deletes none of them | `adapters/ledger/skipped.json` |
| one unreadable entry does not hide the others | `adapters/ledger/skipped.json` |
| a missing ledger directory means no tasks, but a directory that cannot be read fails | `adapters/ledger/skipped.json` |

### `adapters/takt-launchers.test.ts`

| 旧テスト | 移行先または扱い |
| --- | --- |
| uses AGENT_BOARD_TAKT_LAUNCHER_DIR when it is set | `adapters/takt-launchers/records.json` |
| falls back to ~/.local/state/agent-board/takt-launchers when the variable is missing or empty | `adapters/takt-launchers/records.json` |
| reads every field of a running and of an ended record | `adapters/takt-launchers/records.json` |
| reads the worktree takt ran in, and accepts a record written before bin/takt noted it | `adapters/takt-launchers/records.json` |
| accepts a missing terminal handle written as null | `adapters/takt-launchers/records.json` |
| rejects broken JSON, a missing field and a field of the wrong type | `adapters/takt-launchers/skipped.json` |
| reads the well-formed records of the default directory | `adapters/takt-launchers/records.json` |
| reads the directory named by AGENT_BOARD_TAKT_LAUNCHER_DIR instead of the default | `adapters/takt-launchers/records.json` |
| skips broken and incomplete records and temporary files, and deletes none of them | `adapters/takt-launchers/skipped.json` |
| keeps a record whose project folder is gone: the record only says who started the run | `adapters/takt-launchers/skipped.json` |
| a missing directory means no records, but a directory that cannot be read fails | `adapters/takt-launchers/skipped.json` |

### `adapters/transcript.test.ts`

| 旧テスト | 移行先または扱い |
| --- | --- |
| joins the lines of one model message and attaches each tool result to its step | `adapters/transcript/transcript-01.json` |
| a turn goes on until the model ends it; an interruption ends it | `adapters/transcript/transcript-02.json` |
| says what is still running: a tool waiting for its result, then work left in the background until its notice | `adapters/transcript/transcript-03.json` |
| a new prompt or an interruption leaves no tool waiting, and a /loop wake-up shows until it comes | `adapters/transcript/transcript-04.json` |
| names a tool by the words it was given | `adapters/transcript/transcript-05.json` |
| shows what the user typed and leaves out what Claude Code adds | `adapters/transcript/transcript-06.json` |
| names tools and their input as Claude Code does | `adapters/transcript/transcript-07.json` |
| reads the newest messages from the end of a large transcript and says whether there are older ones | `adapters/transcript/tail.json` |
| follows the link bin/agent-state writes, only to a .jsonl file in the home folder | `adapters/transcript/link.json` |

### `adapters/messaging.test.ts`

| 旧テスト | 移行先または扱い |
| --- | --- |
| keeps the agent pane, session and parent from orca worktree ps and tells chats from terminals | `adapters/orca/reads.json` |
| reads a bounded chat history with the display messages, state and cut-off flag | `adapters/orca/reads.json` |
| keeps the order and kind of non-message items for matching without exposing them as messages | `adapters/orca/reads.json` |
| sends to a chat as separate arguments, with --now only when interrupting | `board/send-chat-queue.json`、`board/send-chat-now.json`、`a_chat_send_lists_the_agents_again_and_passes_the_body_as_one_text_argument`（`tests/serve.rs`）。旧テストの本文例 4 種は、代表入力 `--hello` と同じ `--text=<本文>` を単一の引数に組み立てる経路を通るため、個別のケースとしては移していません。 |
| a chat send failure is returned as the command error | `board/send-command-failure.json` |
| only structured chat refusal reasons replace the command diagnostic | `board/send-not-found.json` |
| a send whose outcome Orca cannot tell, or that times out, is unknown rather than failed | `board/send-runtime-timeout.json`、`board/send-runtime-unavailable.json`、`board/send-operation-unknown.json`、`board/send-timeout.json`、`terminal_send_timeout_has_an_unknown_outcome`（`tests/golden.rs`） |
| sends to a terminal with the CLI, which reaches terminals outside the active worktree | `board/send-terminal-fresh-handle.json`、`a_terminal_send_reports_not_found_with_the_structured_cli_message`（`tests/serve.rs`） |
| returns the run slug and the run folder it read for each TAKT task | `adapters/takt/task-linked.json` |
| reads the step history from the run logs, newest 50 in time order | `adapters/takt/newest-steps.json` |
| tells a running TAKT run through takt-mcp started in the project folder: initialize, initialized, then the tool call | `board/send-takt-accepted.json` |
| a tool error or a JSON-RPC error from takt-mcp is a TaktMcpError with the reason | `board/send-takt-tool-error.json`, `board/send-takt-rpc-error.json` |
| stops waiting for takt-mcp after the time limit and kills it | `board/send-takt-timeout.json` |

### `terminal-dialog.test.ts`

| 旧テスト | 移行先または扱い |
| --- | --- |
| reads a permission prompt: what it asks, the command, and the numbered choices | `board/dialog-permission-details.json` |
| reads one question with descriptions, and several questions with a multi-select and the Submit page | `board/dialog-question.json`, `board/dialog-answer-next-cancel.json` |
| a toggled option makes a new dialog id, so an answer to the old one is not sent | `board/dialog-question.json`, `board/dialog-permission-details.json` |
| no dialog on a screen without one, or one it cannot read | `board/dialog-unrecognized.json` |

### `open-board.test.ts`

| 旧テスト | 移行先または扱い |
| --- | --- |
| the first line of a board file names its scope, or nothing for every task | `board-scope.test.ts` |
| a root name on the first line makes the board of that root, matched without case or surrounding spaces | `board-scope.test.ts` |
| work and private stay scopes even when a root has that name | `board-scope.test.ts` |
| only the first line names the board | `board-scope.test.ts` |
| a first line that names no root shows every task and keeps the name to report it | `board-scope.test.ts` |
| with a root name used twice in the setting, the first root wins | `board-scope.test.ts` |
| from a workspace of a root the command opens the board of that root before the board of its kind | `board/open-target-root.json` |
| the board of another root is not taken for the focused root; its kind, then an empty board, comes first | `open_target_takes_the_board_of_the_kind_then_an_empty_board_for_a_root_without_its_own_board`（`tests/serve.rs`） |
| a root name on the second line does not make a root board for the command | `open_target_does_not_read_a_root_name_on_the_second_line`（`tests/serve.rs`） |
| from a work workspace the command opens the work board in its workspace | `board/open-target-kind.json` |
| from a private workspace the command opens the private board | `open_target_prefers_the_private_board_from_a_private_workspace`（`tests/serve.rs`） |
| outside every root, or with no focused workspace, an unscoped board wins, then the first | `open_target_outside_every_root_or_without_a_focused_workspace_takes_an_unscoped_board_then_the_first`（`tests/serve.rs`） |
| a single board file opens from anywhere, as before | `open_target_opens_the_only_board_from_a_workspace_of_another_kind`（`tests/serve.rs`） |
| without a usable setting, or with missing files, the command says so and opens nothing | `board/open-target-no-setting.json`、`board/open-target-no-file.json`、`check_board_files_returns_guidance_unless_a_configured_file_is_readable`（`tests/serve.rs`）。案内を返すときに workspace API を呼ばないことは `connector.test.ts` で確認します。 |
| a board file outside every workspace is reported, not opened | `board/open-target-no-owner.json` |
| the worker registers the command, which reads the settings | `connector.test.ts` |

### `worker-send.test.ts`

| 旧テスト | 移行先または扱い |
| --- | --- |
| chat: an accepted send re-reads the agent list first and passes the text and interrupt choice | `board/send-chat-queue.json`, `board/send-chat-now.json` |
| chat: a failed send reports the reason and does not touch the source errors | `board/send-not-found.json`、`chat_send_refusal_does_not_add_a_snapshot_error`（`tests/golden.rs`） |
| chat: an agent gone from the fresh list is not sent to, even though the cached snapshot still had it | `board/send-chat-gone.json` |
| chat: a failed fresh read of the agent list fails the send without sending or recording a source error | `board/send-list-failure.json`、`send_worktree_lookup_failure_does_not_add_a_snapshot_error`（`tests/golden.rs`） |
| chat: an interrupt is refused if the fresh state no longer permits it on the same agent | `board/send-chat-not-working.json` |
| terminal: an accepted send types the text and Enter into the terminal | `a_terminal_send_uses_the_handle_orca_lists_now_and_presses_enter` |
| terminal: snapshot address is selectable without notifications and reaches host input after refresh | `board/send-terminal-fresh-handle.json` |
| two agents in one root have distinct selectable tiles, each sending to its own session | 画面の選択は `agent-tiles.test.ts` と `sender.test.ts`、送信は `a_chat_send_uses_the_requested_session_when_two_agents_share_a_worktree`（`tests/serve.rs`）。 |
| terminal: a send ${label} is a failure with a reason | 旧テストが差し替えていた `terminal.sendText` の境界は廃止しました。CLI の拒否理由と引数は `a_terminal_send_reports_not_found_with_the_structured_cli_message`（`tests/serve.rs`）、後続の snapshot は `terminal_send_refusal_does_not_add_a_snapshot_error`（`tests/golden.rs`）で確認します。 |
| a timeout while sending is unknown, but a timeout while rechecking the target is a failure | `board/send-timeout.json`、`board/send-takt-timeout.json`、`board/send-recheck-timeout.json`、`terminal_send_timeout_has_an_unknown_outcome`（`tests/golden.rs`） |
| terminal: the send uses the handle Orca lists now, not the one the screen remembered | `board/send-terminal-fresh-handle.json` |
| terminal: a terminal agent gone from the fresh list is not sent to | `board/send-terminal-gone.json` |
| terminal: a new session in the same pane cannot receive a stale send | `board/send-terminal-new-session.json` |
| TAKT: an accepted send re-reads the project and tells the run in the project folder | `board/send-takt-accepted.json` |
| TAKT: a takt-mcp failure is a failure with its reason | `board/send-takt-tool-error.json`、`takt_tool_error_does_not_add_a_snapshot_error`（`tests/golden.rs`） |
| TAKT: a run that is no longer running is not sent to | `board/send-takt-gone.json` |
| TAKT: a running task without a clone on the fresh read fails without calling MCP | `board/send-takt-no-clone.json` |
| TAKT: a takt-wt pipeline run is not sent to, since it is in no tasks.yaml that takt-mcp reads | `board/send-takt-pipeline.json` |
| refuses blank text, interrupting a terminal or TAKT, an unknown mode and an unknown project | `board/send-empty-body.json`、`board/send-terminal-now-invalid.json`、`takt_rejects_interrupts_and_unknown_modes`・`chat_rejects_later_as_an_invalid_mode`（`src/send.rs`）、`board/send-not-on-board.json`、`a_takt_run_slug_from_an_unlisted_project_is_rejected_before_starting_commands`（`tests/golden.rs`） |
| reads a conversation at the asked size and refuses sizes outside 1 to 100 without rounding | `board/conversation.json` |
| reads a Claude Code tile from its transcript and any other agent, or a tile without one, through Orca | `board/conversation.json` |
| reads a Claude Code terminal's dialog and answers it with its key, after checking it is still the same | `board/dialog-answer-sent.json`, `board/dialog-answer-changed.json`、`answer_dialog_with_a_choice_the_dialog_does_not_have_is_invalid_params`、`answer_dialog_sends_no_key_when_the_dialog_disappears_from_the_same_terminal`（`tests/serve.rs`） |
| a failed conversation read rejects that request only and leaves the source errors alone | `conversation_read_failure_rejects_only_that_request`（`tests/golden.rs`） |
| reads TAKT steps from the run folder the worker found, not from a path the editor sends | `board/takt-steps.json` |
| terminal: a ledger-tied pane still sends through the same terminal path | 台帳からの選択は `agent-tiles.test.ts`、端末送信は `board/send-terminal-fresh-handle.json`。 |
| a linked running TAKT is an alternate recipient and sends through tellRun | 候補の選択は `agent-tiles.test.ts`、TAKT への送信は `board/send-takt-accepted.json`。 |

### `worker.test.ts`

| 旧テスト | 移行先または扱い |
| --- | --- |
| shows an unsafe TAKT project error and keeps runs from other projects | `board/takt-unsafe-recovery.json` |
| keeps the last snapshot for a board that opens, and has none before the first refresh | `board/snapshot.json` |
| a restarted worker hands over the snapshot the previous one left, and leaves every fresh one for the next | `board/snapshot.json` |
| a snapshot that differs from the last one kept only in its time is not written again | `board/snapshot.json` |
| a snapshot that cannot be written shows as an error of its own and the board keeps working | `board/snapshot-write-recovery.json` |
| a failed TAKT read keeps its last runs, and a failed git read leaves git unknown | `board/source-fallback.json` |
| keeps tile numbers per view and names given on the board, writing the whole memory each time | `board/tile-memory.json` |
| reads PRs with the root's gh config folder first, falls back to the other accounts, and names a repository none can read | `board/github-accounts.json` |
| keeps other sources, caches slow data, and updates the same worker through agent changes and workspace creation and removal | `board/workspace.json` |
| matches a short PR branch to the Orca ref before grouping, cleanup and display | `board/git-and-cleanup.json` |
| folder workspaces remain visible and searched for TAKT but skip git and GitHub | `board/workspace.json` |
| history errors persist across other workspace updates and clear on recovery or removal | `board/history.json` |
| workspace removal is idempotent with a stale worktree list (initial list fails: ${firstListFails}) | `board/initial-list-success.json`, `board/initial-list-failure.json` |
| uses configured cleanup days and defaults to seven days in worker snapshots | `board/git-and-cleanup.json` |
| matches PR URLs and groups separately for two repositories on the same branch | `board/git-and-cleanup.json` |
| fast refresh replaces the TAKT state and progress for the same run | `board/linked-run-lifecycle.json` |
| task ledgers name agent tiles, and their worktrees are read for git and GitHub | `board/ledgers-launchers.json` |
| a failed ledger read is reported as its own source, keeps the last ledgers and leaves the other rows | `board/record-fallback.json` |
| unreadable ledger files are named in an error while the readable ones still show | `board/record-fallback.json` |
| an agent appearing in the root is tied to its ledger when only that workspace is refreshed | `board/ledger-arrives-on-refresh.json` |
| a ledger task retains activity after its ${state} agent disappears from the same worker | `board/retained-working-boundaries.json`, `board/retained-done-boundaries.json` |
| a run started by a root agent is shown on that agent tile, and the snapshot carries the roots | `board/ledgers-launchers.json` |
| the same worker moves a run into the band when its caller leaves and drops it when it expires or leaves the list | `board/linked-run-lifecycle.json` |
| a failed launcher read is reported as its own source and keeps the last records | `board/record-fallback.json` |
| unreadable launcher records are named in an error while the readable ones still tie their runs | `board/record-fallback.json` |

### `golden.test.ts`

旧テストの各シナリオと同じファイルを `tests/support/golden_scenarios.rs` から登録し、`tests/golden.rs` で照合します。プラグイン側で実行する `classifyRow` のシナリオは、[Golden テスト](#golden-テスト)に記載しています。

## 依存

| 直接依存 | 採用理由 |
| --- | --- |
| `serde` (`derive`) | protocol のデータ構造に JSON のフィールド名、null、省略を対応付けます。 |
| `serde_json` (`preserve_order`) | JSON と JSONL を解析し、オブジェクトの順序を保持します。ツール入力から最初の値を選ぶ処理とタイル記憶の同順位の項目で順序が使われるため、推移的に `indexmap` が入ります。 |

プロセス、ファイル、並行実行には標準ライブラリを使います。transcript リンクの SHA-256 はクレート内で計算します。

## 互換性の既知差

- Rust の日時解釈は ISO 形式を対象とし、時刻がありオフセットのない日時はローカル時刻、日付だけの入力は UTC で扱います。V8 が RFC 1123 形式を受け付ける例は `adapters/orca/date-parsing.json` と `board/non-iso-date.json` の `expected` と `rustExpected` に記録しています。
- Bash のツール詳細に `x` 98 個と `😀x` を入力すると、UTF-16 で 100 単位に収める処理が絵文字の途中で切ります。TypeScript の JSON 出力は `x` 98 個に `\ud83d…` が続き、Rust は `x` 98 個に `�…` が続きます。固定版の `serde_json 1.0.157` は孤立したサロゲートを直接解析できないため、`adapters/transcript/split-surrogate.json` は両方の出力を JSON テキストとして保持します。
- 存在しない executable をファイル受けで起動すると、TypeScript 版ではクリーンアップ後に出力ファイルの読込が走り、Node の未捕捉例外になる場合があります。Rust の `file_capture_reports_a_missing_program_without_an_exit_code` は、この入力で終了コードのないコマンド失敗が返ることを検査します。
