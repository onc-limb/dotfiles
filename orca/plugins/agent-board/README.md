# Orca Agent Board

Orca のタブで並行タスクの状態、エージェントの発言、ols のゴール、TAKT の進み具合を確認し、下の入力欄から指示を送るプラグインです。

## インストール

Orca 1.4.259 以降で、リポジトリのルートから実行します。

```sh
orca plugin install orca/plugins/agent-board
```

Orca が表示する権限を確認して承認し、プラグイン設定でルートを指定します。送信には権限を足していません（送信は Orca の CLI で行います）。

## ボードの開き方

- 空の `.agentboard` ファイルを、Orca のワークスペースのどれかの中に置きます（例: `~/src/example-root/board.agentboard`）。
- そのファイルを Orca で開くと、ボードがタブに表示されます。
- プラグイン設定の「ボードのファイル」にそのパスを入れておくと、`Mod+Shift+A`（macOS では Cmd+Shift+A。Cmd+Shift+B は Orca の内蔵ブラウザが使っています。ファイルの編集中は、Orca の「Add Review Note」が同じキーを使います）か、コマンドの「Agent Board を開く」で開けます。ファイルのあるワークスペースに切り替わり、ボードのタブが開きます。ショートカットは Orca のキーボードショートカットの設定で変えられます。
- Orca はワークスペースの中のファイルしか開けないので、どのワークスペースからでも開ける同梱のファイルは使えません。ショートカットのために、ワークスペースを開いてファイルを開く権限（`workspace:write`）を足しています。

## 使い方

- 実行中のタスクが最大 9 枚のタイルに並びます。止まっているタスクと 10 件目以降は下の帯から開けます。帯では「片付けの候補だけ」で絞り込めます。
- タイル内のやり取りは直近 20 件から表示し、遡ると最大 100 件まで読み込みます。エージェントがいない TAKT のタイルにはステップの歩みが出ます。
- タイルのダブルクリック、またはタイルを選んで Enter で詳細が開きます。Esc または「← 戻る」でボードへ戻れます。詳細の表示中も同じ入力欄を使えます。
- タイルのクリック、または入力欄の外で 1〜9 を押して送り先を選びます。入力欄の上に表示された送り先を確認して送信します。「変える」から、そのタスクの別のエージェントや実行中の TAKT を選べます。
- 作業中のチャットには、今の作業の後に並べるか、割り込むかを選べます。既定は並ぶ方式です。「送信を受け付けました」は Orca または TAKT が受理した時点の表示です。失敗した場合は理由が出て、本文が残ります。

| 送り先 | 送信経路 |
|---|---|
| チャット | `orca agent send`。割り込む場合は `--now`。本文が `--` で始まる場合は `--text=` で本文として渡します |
| ターミナル | `orca terminal send --terminal <ID> --text=<本文> --enter --json`。宛先 ID は Orca のワークツリー一覧または状態通知から取得します。CLI はアクティブでないワークツリーのターミナルにも届きます（host API の `terminal.sendText` はアクティブなワークツリーにしか届かないので使いません） |
| TAKT | ワークツリークローンで実行中のタスクに、プロジェクトのパスで `takt-mcp` を起動し `takt_tell_run` で積みます。次のステップの開始時に渡ります |

Orca で対象を開く、PR を開く、会話の再開、新しいエージェントの起動、ワークツリーの片付けは 3 本目です。

## 設定

| 項目 | 形式・既定値 |
|---|---|
| ルート | 1 行につき `名前 \| work または private \| パス`。パスは絶対パス、または `~` から始まるホームディレクトリ内のパス |
| 片付けの候補にする日数 | 0 以上の整数。既定は 7 日 |
| 既定の表示 | 全部・work・private。既定は「全部」 |

```text
example-work | work | ~/src/example-root
example-private | private | ~/src/example-private
```

「全部」には Orca のすべてのワークツリーが出ます。設定されたルートに含まれるローカルのワークツリーを対象に、TAKT、GitHub、git の情報を取得します。GitHub の PR は `origin` のリポジトリとブランチで照合します。git の upstream を確認できない行は片付けの候補に入りません。

worker から PATH 上の `orca`、`takt`、`takt-mcp`、`gh`、`git` を使います。PR の取得には `gh` の認証が必要です。ols と Claude の利用制限はホームディレクトリに保存されたファイルを読みます。取得に失敗した情報源は画面上部に表示され、取得できた情報は引き続き確認できます。

## 権限

| 権限 | 用途 |
|---|---|
| `workspace:read` | ワークスペースの一覧・状態と作成・削除の通知 |
| `history:read` | ワークスペースごとの会話履歴 |
| `agent:read` | エージェントの状態が変わったときの通知 |
| `settings:own` | このプラグインの設定の読み込み |

## 開発時の検証

```sh
orca plugin validate orca/plugins/agent-board
orca plugin test orca/plugins/agent-board
orca plugin check orca/plugins/agent-board
```

TypeScript の型を確認するときは `orca plugin types orca/plugins/agent-board` で Orca の型定義を生成します。TypeScript と Node.js の型定義を備えた開発環境で、`tsconfig.json` を使って検査できます。テストは仮の入力と Orca のテストホストを使います。
