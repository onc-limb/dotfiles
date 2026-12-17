# Agent Dashboard

WezTerm と Orca のターミナルで、エージェントの会話と作業状況を表示する読み取り専用の TUI です。親を持たないエージェントを、番号順に横一列のタイルで表示します。番号は 1〜7 で、消えたタイルの番号は 30 秒間、ほかに空きがある間は再利用しません。8 体目以降と TAKT のタスクは右の引き出しで確認できます。

WezTerm の agent タブは従来どおり Cmd+0 で開きます。Orca ではワークツリーのターミナルからリポジトリの `bin/agent-dashboard` を実行します。リポジトリのルートから事前にビルドする場合は次のコマンドを使います。

```bash
cargo build --release --locked --manifest-path tui/agent-dashboard/Cargo.toml
bin/agent-dashboard
bin/agent-dashboard --backend orca --root ~/src/example-project
```

起動スクリプトはバイナリが無いか、ソース・マニフェスト・ロックファイルのほうが新しいときにビルドします。ビルドに失敗するとエラーを端末に残します。 `install.sh` も cargo が見つかればビルドします。

| 操作 | キー |
| --- | --- |
| 隣のタイル、番号で選択 | `h` / `l` / ← / →、`1`〜`7` |
| 3 行、1 画面のスクロール | `j` / `k` / ↓ / ↑、`J` / `K` / PageDown / PageUp |
| 先頭、末尾 | `g`、`G` |
| 全画面と解除 | Enter で切り替え、Esc で解除 |
| 引き出し | `b` で切り替え、Esc で閉じる、`j` / `k` で移動、Enter で選択 |
| エージェントのペインへ移動 | `o` |
| 全部 / work / private | `s` |
| 今すぐ読み直す、キー一覧、終了 | `r`、`?`、Ctrl+C |

タイルをクリックすると選択し、500 ms 以内に同じタイルをもう一度クリックすると全画面になります。ホイールはポインター下のタイルをスクロールします。会話の末尾を表示している間は新しい発言に追従します。遡っている間は位置を維持し、「↓ 新しい発言」を表示します。

## データの取得元

- **WezTerm** は `WEZTERM_PANE` があるときに選びます。`wezterm cli list --format json` と `~/.local/state/agents/<pane>.json` を照合します。隠しワークスペースのエージェントは、その `home` ペインの属するワークスペースに含めます。許可待ちと返事待ちは返事待ちとして表示します。移動には `bin/agent-view show <pane>` を使います。「最近終わった」の判定は `state_at` を使います。`state_at` のない古い状態ファイルでは `updated_at` を使います。
- **Orca** は `WEZTERM_PANE` が無く、`ORCA_PANE_KEY` または `ORCA_WORKTREE_ID` があるときに選びます。`orca worktree ps --json` を `ORCA_WORKTREE_ID` のワークツリーで絞ります。明示した `--root` を優先し、いずれも無い場合は現在のディレクトリを使います。ハッシュ化したペインキーに対応する `~/.local/state/agent-board/transcripts/` のリンクは、ペインキーとホーム配下の JSONL パスを確認して読みます。移動には `orca terminal switch --terminal <address>` を使います。この引数と実機の `prompt` 欄は実機検証の対象です。
- `--backend wezterm|orca` は環境変数より優先します。エージェントに profile が無いときは、作業ディレクトリが `~/work/` 配下なら work、それ以外なら private です。一覧取得が失敗すると前回の結果とヘッダーの警告を表示します。
- 会話は Claude Code の JSONL の末尾から読み、最近の 100 メッセージを表示します。名前には、セッションの最初のユーザー発言を使います。長い記録では名前用に先頭から最大 16 MB を調べます。発言が取れないときは task、次にディレクトリ名を使います。Codex の記録を解釈できない場合は状態と task を表示します。
- 番号はバックエンド、ワークスペースまたはワークツリー、profile ごとに `~/.local/state/agent-dashboard/tile-memory.json` に保存します。
- TAKT は `tasks.yaml` と `runs/*/meta.json` を読みます。探索先は `AGENT_DASHBOARD_TAKT_GLOBS` と `AGENT_DASHBOARD_TAKT_RUN_GLOBS` にコロン区切りで指定できます。git のブランチと差分、PR の状態はそれぞれキャッシュします。

## 端末での表示

空いている番号のスペースを詰め、タイルの横幅を揃えます。Web の影と吹き出しの角は、端末の角丸罫線と背景色で表現します。画像は「［画像］」と表示します。キー札の端には Nerd Font の角丸記号を使います。作業中の青い印は 1 秒ごとに ● と ◉ を切り替えます。`~/.local/state/wezterm/palette.json` の更新を取り込み、回答の背景に `card`、コードに `surface`、ユーザーの吹き出しに `deco7` を使います。

## 直接依存

| クレート | 用途と採用理由 |
| --- | --- |
| ratatui | 端末の差分描画、罫線、スタイル、TestBackend。再輸出された crossterm で端末と入力を制御します。 |
| serde | 番号の保存形式と WezTerm の応答を構造体に対応付けます。 |
| serde_json | JSON と JSONL を解析し、壊れたデータを判別します。ツール入力のフィールド順も保持します。 |
| unicode-width | 全角を含む文字列の表示幅を測り、ratatui のセル幅と揃えます。 |

SHA-256、引数、時刻、TAKT が出す YAML の読解には標準ライブラリを使います。

```bash
cargo test --locked --manifest-path tui/agent-dashboard/Cargo.toml
cargo clippy --locked --manifest-path tui/agent-dashboard/Cargo.toml --all-targets -- -D warnings
cargo fmt --manifest-path tui/agent-dashboard/Cargo.toml --check
python3 -m unittest discover -s bin/tests -v
```
