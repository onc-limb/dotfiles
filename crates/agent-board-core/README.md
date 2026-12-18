# Agent Board Core

Agent Board の読み取り処理を提供する Rust のライブラリと実行ファイルです。一覧、分類、会話、TAKT の進捗と手順、タイル番号と名前を扱います。将来 Orca プラグインと TUI が共通で利用するためのクレートです。現行プラグインは引き続き TypeScript の worker を起動します。

```bash
cargo build --release --locked --manifest-path crates/agent-board-core/Cargo.toml
crates/agent-board-core/target/release/agent-board-core serve
```

`install.sh` は cargo が利用できるときに release ビルドを行います。ライブラリには `Board`、`BoardOptions`、`Host`、`CommandRunner` と protocol の型があります。実行ファイルは `SystemRunner` と標準入出力を使う `BridgeHost` を組み合わせます。

## TypeScript と Rust の対応

| TypeScript | Rust |
| --- | --- |
| `protocol.ts`, `requests.js` | `src/protocol.rs`, `src/requests.rs` |
| `paths.js`, `model.ts`, `row-state.js`, `run-state.js` | `src/paths.rs`, `src/model.rs`, `src/row_state.rs`, `src/run_state.rs` |
| `worker.ts` の読み取り・タイル記憶 | `src/board.rs` |
| `adapters/{exec,files,git,github,host,ledger,ols,orca,takt,transcript}.ts` | `src/adapters/` の同名モジュール |
| `adapters/{snapshot-store,takt-launchers,tile-memory}.ts` | `src/adapters/{snapshot_store,takt_launchers,tile_memory}.rs` |
| `adapters/test-fixtures.ts` | `tests/support/mod.rs` と `tests/golden.rs` の差し替え |
| 標準入出力による接続 | `src/main.rs`, `src/serve.rs` |
| JavaScript の数値・日時・パスと Node のハッシュ API | `src/js/mod.rs`, `src/sha256.rs` |

## serve のやり取り

標準入力と標準出力の各行は UTF-8 の JSON です。接続部は `{"id","method","params"}` を送り、`{"id","result"}` または `{"id","error":{"code","message"}}` を受け取ります。例えば以下の要求は、スナップショットが存在しないときに `{"id":1,"result":null}` を返します。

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

Core も同じ標準出力から Host に問い合わせます。接続部は同じ ID の応答を標準入力へ返します。Core の問い合わせは `host-1` のような連番を持ちます。`method` がある行は要求として扱うので、接続部の要求 ID が同じ文字列でも問い合わせの応答とは衝突しません。

```json
{"id":"host-1","method":"host.settings","params":{}}
{"id":"host-1","result":{"roots":"example | work | ~/src/example","appearance":"app"}}
```

| Core の問い合わせ | params | Host の result |
| --- | --- | --- |
| `host.settings` | `{}` | Orca の設定オブジェクト |
| `host.workspaceList` | `{"includeStatus":true}` | `{"workspaces":[...]}` |
| `host.listSessions` | `{"workspaceId":"ws","limit":200}` | `{"sessions":[...],"truncated":false}` |

`{"method":"cancel","params":{"id":1}}` は保留中の要求を取り消し、その ID に `cancelled` を一度返します。待ち行列にある refresh は開始前に除外されます。取り消した ID の遅れて届く結果は廃棄されます。未知 ID の取り消しは応答を生成しません。

要求のエラーコードは `invalid_json`、`invalid_request`、`unknown_method`、`invalid_params`、`cancelled`、`failed` です。Host の失敗と時間切れは、refresh の `errors` にソース名とともに入ります。標準入力を閉じると、受け付けた処理と書き込みを終えて終了します。

通常のソース期限は 20 秒、GitHub ソースは 30 秒です。コマンドごとの期限は GitHub が 20 秒、それ以外が 8 秒です。`AGENT_BOARD_SOURCE_TIMEOUT_MS` に正の整数のミリ秒を指定すると、テストや診断で通常のソース期限を変えられます。状態は `$HOME/.local/state/agent-board/` にある format 3 の `last-snapshot.json`、format 1 の `tile-memory.json`、既存の transcript リンクを利用します。

## golden の作り直し方

リポジトリのルートから実行します。

```bash
GOLDEN_WRITE=1 orca plugin test orca/plugins/agent-board
orca plugin test orca/plugins/agent-board
cargo test --locked --manifest-path crates/agent-board-core/Cargo.toml
```

各ファイルは `description`、`target`、`input`、TypeScript が生成する `expected` を持ちます。`input` は時刻、ファイル、コマンド応答、Host 応答を設定します。Board の `steps` は 1 個の Board に順に適用されます。両言語のテストは `{{base}}` をそれぞれの一時ディレクトリへ展開し、比較の前に置き戻します。呼び出しはコマンドと引数と作業ディレクトリでまとめ、同じ GitHub コマンドのアカウント試行順を保持します。比較ではオブジェクトのキー順を無視し、配列順、値、null、フィールドの有無を検査します。

| 層 | シナリオ数 |
| --- | ---: |
| adapters | 44 |
| model、進捗、手順ログ | 75 |
| Board | 29 |
| 合計 | 148 |

adapter の内訳は exec、files、git、github、host、ledger、ols、snapshot-store、takt-launchers、tile-memory が各 2、orca が 3、takt が 11、transcript が 10 です。Rust の `every_golden_is_registered_and_each_layer_has_its_minimum` は登録漏れと件数を調べます。

JSON の値として読み込めない言語差は、出力全体をエスケープ済みの JSON テキストとして比較します。この形式の fixture は差の説明を `knownDifference` に、各言語の出力を `expectedJson` と `rustExpectedJson` に持ちます。`GOLDEN_WRITE=1` は TypeScript 側の期待値を再生成します。

## テストの対応

| TypeScript のテスト | Rust で確認する条件とテスト |
| --- | --- |
| `adapters/adapters.test.ts` | `adapters/exec/{file-output,failures}.json` が出力上限、ファイル受け、コマンド終了と時間切れを確認します。ソース期限は `output_limit_and_source_timeout`、`time_limits_are_independent` と `serve.rs` で確認します。TAKT のコマンド、リトライ、キャッシュ、clone と interventions、直接の run、重複名、タスクディレクトリは `adapters/takt/` にあります。`adapters/takt/symlinks.json` は実在するリンク先を持つ `.takt` と `.takt/.gitignore` をコマンド起動前に拒否すること、`adapters/takt/pipeline.json` は件数上限と、同じ worktree にタスク一覧がある場合の除外を検査します。Orca の worktree、Git/GitHub、OLS、snapshot と tile memory はそれぞれの adapter ディレクトリにあります。 |
| `adapters/ledger.test.ts` | `adapters/ledger/{records,skipped}.json` が既定と設定パス、終了日時と branch の null、旧レコード、読めない・欠落した・消えた worktree を持つレコード、正常レコードの保持と読み取り前後のファイル一覧が同じであることを検査します。 |
| `adapters/takt-launchers.test.ts` | `adapters/takt-launchers/{records,skipped}.json` が既定と設定パス、nullable handle、旧レコード、リンク元の worktree、壊れた項目のスキップと読み取り前後のファイル一覧が同じであることを検査します。 |
| `adapters/transcript.test.ts` | `adapters/transcript/transcript-01.json` から `transcript-07.json` は元テストの入力を記録しています。`transcript-01.json` には短縮境界でペアを分断しない共通期待値のケースもあります。`split-surrogate.json` は分断した場合の両言語の JSON テキストを比較します。`link.json` はホーム外、拡張子違い、相対パス、別 pane、壊れた JSON の拒否を、`tail.json` と `grows_the_tail_window_to_find_the_earlier_message` は末尾読み取りを検査します。 |
| `model.test.ts` | `model/model-01.json` から `model-45.json` は各テストの呼び出しを順に再現します。ルート、セッションと TAKT の紐づけ、分類、片付け候補、PR、タイルと台帳を扱います。 |
| `progress.test.ts` | `model/progress-01.json` から `progress-28.json` が stack、親の手順、やり直し、終了時刻、interventions を元テストの入力で確認します。 |
| `step-log.test.ts` | `model/step-log-{01,02}.json` が手順の順序、本文中の文字列、書きかけの行を検査します。`adapters/takt/newest-steps.json` がファイルをまたいだ 50 件の上限を確認します。 |
| `worker.test.ts` | `board/{snapshot,snapshot-write-recovery,scopes,source-fallback,takt-unsafe-recovery}.json` が前回値、保存と再試行、scope、ソースの失敗と回復を確認します。`workspace.json`、`initial-list-failure.json`、`history.json`、`time-outs.json` と履歴の並行単体テストが履歴と更新対象を検査します。`git-and-cleanup.json` と `github-accounts.json` が PR の紐づけ、片付け条件、アカウント試行を検査します。`tile-memory.json`、`ledgers-launchers.json`、`record-fallback.json`、`retained-activity.json`、`linked-run-lifecycle.json`、`takt-steps.json` が同じ Board に対する更新を確認します。 |
| `worker.test.ts` の履歴、GitHub、台帳の連続操作 | `board/initial-list-{success,failure}.json` は初回一覧の成否それぞれで、異なる ID の削除を繰り返したときの行、履歴、追加取得を確認します。`board/history-removal.json` は失敗中の対象が一覧から消えたときに、削除フラグを付けない対象指定更新と全体の fast 更新で、対象の履歴とエラーが消えることを確認します。`board/github-accounts.json` は全アカウントの失敗も、`board/github-source-timeout.json` は GitHub 固有の期限と PR の保持も検査します。`board/ledger-arrives-on-refresh.json` は台帳と pane が後から現れた場合の対象指定更新、`board/retained-{working,done}-boundaries.json` はエージェントが直接消えた場合の完了時刻と 24 時間・7 日の境界を検査します。 |
| 追加のプロセス統合テスト | `tests/serve.rs` が実行ファイルからエラー応答、ID の振り分け、cancel、Host の期限、refresh の順序、既存形式の保存と再読込を確認します。 |

画面側の操作、送信、許可への応答、`open-board` の実行はそれぞれ元のプラグインのテストで扱います。会話の読み取りは `board/conversation.json` でも検査します。

## 依存

| 直接依存 | 採用理由 |
| --- | --- |
| `serde` (`derive`) | protocol のデータ構造に JSON のフィールド名、null、省略を対応付けます。 |
| `serde_json` (`preserve_order`) | JSON と JSONL を解析し、オブジェクトの順序を保持します。ツール入力から最初の値を選ぶ処理とタイル記憶の同順位の項目で順序が使われるため、推移的に `indexmap` が入ります。 |

プロセス、ファイル、並行実行には標準ライブラリを使います。transcript リンクの SHA-256 はクレート内で計算します。

## 互換性の既知差

- Rust の日時解釈は ISO 形式を対象とし、オフセットのない日時は UTC で扱います。V8 が RFC 1123 形式を受け付ける例は `adapters/orca/date-parsing.json` と `board/non-iso-date.json` の `expected` と `rustExpected` に記録しています。
- 同時刻に作成された ledger のペインキー順では、Rust は ASCII の大文字小文字を無視した比較を使います。TypeScript は `localeCompare` を使います。
- Bash のツール詳細に `x` 98 個と `😀x` を入力すると、UTF-16 で 100 単位に収める処理が絵文字の途中で切ります。TypeScript の JSON 出力は `x` 98 個に `\ud83d…` が続き、Rust は `x` 98 個に `�…` が続きます。固定版の `serde_json 1.0.157` は孤立したサロゲートを直接解析できないため、`adapters/transcript/split-surrogate.json` は両方の出力を JSON テキストとして保持します。
- 存在しない executable をファイル受けで起動すると、TypeScript 版ではクリーンアップ後に出力ファイルの読込が走り、Node の未捕捉例外になる場合があります。Rust の `file_capture_reports_a_missing_program_without_an_exit_code` は、この入力で終了コードのないコマンド失敗が返ることを検査します。
