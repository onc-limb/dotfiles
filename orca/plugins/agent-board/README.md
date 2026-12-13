# Orca Agent Board

Orca のタブでワークツリーの状態、エージェントの発言、ols のゴール、TAKT の実行と進み具合を一覧・詳細で確認するプラグインです。

## インストール

Orca 1.4.259 以降で、リポジトリのルートから実行します。

```sh
orca plugin install orca/plugins/agent-board
```

Orca が表示する権限を確認して承認し、プラグイン設定でルートを指定します。空の `example.agentboard` ファイルを作って Orca で開くと、一覧がタブに表示されます。上下キーで一覧の行を選び、詳細のゴールや本筋のステップを開けます。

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

worker から PATH 上の `orca`、`takt`、`gh`、`git` を使います。PR の取得には `gh` の認証が必要です。ols と Claude の利用制限はホームディレクトリに保存されたファイルを読みます。取得に失敗した情報源は画面上部に表示され、取得できた情報は引き続き確認できます。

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
