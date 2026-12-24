# TAKT の設定

TAKT は仕事用とプライベート用で、グローバル設定の置き場（`TAKT_CONFIG_DIR`）を分けて動かす。
ワークフローと facets（判断の手順）は共通で、モデルと支払い方だけが違う。

**守ること: 仕事用は、どの経路でも Claude API・OpenCode・OpenRouter を使わない。** 迷ったら仕事用で動かす。

## 置き場

| 置き場 | 使われるとき | 支払い |
|---|---|---|
| `~/.takt-work` | wrapper（`bin/takt`）が仕事用と判定したとき | Claude のサブスクリプション + Codex のサブスクリプション |
| `~/.takt-private` | wrapper がプライベート用と判定したとき | 4 段で切り替える: Claude API（`api`）→ Codex + 実装だけ OpenCode Go（`opencode`）→ 全部 Codex（`codex`）→ 全部 Claude のサブスクリプション（`claude`）。下の「プライベートの支払いの段」 |
| `~/.takt` | wrapper を通らない起動（実行ファイルを直接呼んだとき） | 仕事用の設定の**コピー**（ここへの書き込みは dotfiles に戻らない） |

`install.sh` が 3 つの置き場に、`config.yaml`・`runtime.yaml`（生成）・`facets/`（リンク）・`workflows/`（コピー）を作る。
TAKT が入れる SDK（`claude-sdk`・`codex`・`opencode`）は置き場ごとに入れる:

```bash
TAKT_CONFIG_DIR=~/.takt-work    /opt/homebrew/bin/takt install claude-sdk   # codex も同じ
TAKT_CONFIG_DIR=~/.takt-private /opt/homebrew/bin/takt install opencode     # opencode はプライベートだけ
```

仕事用の置き場に `opencode` を入れると install.sh が失敗する。

## どちらで動くか（wrapper の判定）

プライベート用になるのは、次の 2 つがそろったときだけ。それ以外はすべて仕事用。

1. プロジェクト（git の top level。シンボリックリンクは解決する）が `~/Documents/onclimb-industries/` 配下にある。
2. プロジェクトに `.takt/private.conf` がある（linked worktree では、本体の checkout の `.takt/private.conf` も見る）。

`~/work/` 配下はいつも仕事用。仕事用で次が見つかったら、黙って進まずに止まる:

- `.takt/private.conf` や旧 `.takt/auth.conf`
- `TAKT_CONFIG_DIR` が `~/.takt-private` のまま（プライベート用の run の中からの起動）
- プロジェクトの `.takt/config.yaml`・`runtime.yaml` や `~/.takt-work` に `opencode`・`openrouter`・`api_key`・`base_url`・`assignments`
- 引数の `--provider` / `--model` に opencode・openrouter、`--runtime-assignment`、`--runtime-file`

仕事用では、課金を切り替える環境変数（`ANTHROPIC_*`・`CLAUDE_CODE_USE_*`・`OPENAI_API_KEY`・`CODEX_API_KEY`・
`OPENROUTER_*`・`TAKT_*_API_KEY` など）を消し、Anthropic のプロファイルの置き場を空のディレクトリに、
OpenCode の CLI を `/usr/bin/false` に向けてから起動する。

### `.takt/private.conf`

git の対象外に置く（仕事用のリポジトリには置かない）。

```
anthropic_profile=takt  # 段 api で使う `ant auth login --profile <name>` のプロファイル
billing=<段>            # 任意。このプロジェクトだけ段を固定したいとき
```

### プライベートの支払いの段（2026-12-04）

Claude のサブスクリプションは仕事用と共有なので、プライベートでは最後に使う。

| 段 | 動くもの | 次の段へ |
|---|---|---|
| `api` | 全部 Claude API | クレジット切れ（`Credit balance is too low`）で run が止まる。TAKT はこれを使用上限と見なさないので、wrapper が `takt run`・`takt watch` の後に見つけ、共通の段を `opencode` にして再開の手順を出す |
| `opencode` | 全部 Codex（計画・判定・テスト設計・設計のレビューは `gpt-6.3-astra`、レビュー・その他は `gpt-6.2-sol`）。実装・やり直しだけ OpenCode Go | OpenCode Go の上限は TAKT が見分けるので、`rate_limit_fallback` がその工程を Codex に移す。後の run は `takt billing codex` |
| `codex` | 全部 Codex（実装は仕事用と同じモデル） | Codex の上限で、その工程を Claude のサブスクリプション（Sonnet）に移す。後の run は `takt billing claude` |
| `claude` | 全部 Claude のサブスクリプション | — |

- 段は、`TAKT_BILLING`（1 回だけ）→ `private.conf` の `billing=`（プロジェクトの固定）→ 共通の状態 `~/.takt-private/billing` → `api` の順に、最初に見つかったものを使う。
- API のクレジットはアカウント単位なので、ふだんは共通の状態で切り替える:

```bash
takt billing            # 今の共通の段を見る
takt billing opencode   # 段を変える（api | opencode | codex | claude）
```

- `api` 以外の段では Anthropic の API のプロファイルと API キー（OpenAI・Codex のものも）を消して起動する。代わりの Claude はサブスクリプションで動く。
- 止まった run は `takt list`（retry →「Resume failed position」）で、今の段のまま再開する。
- 旧 `billing=subscription` は止まる（`opencode` に読み替える）。

## モデルの割当

- `common/targets.yaml`: どのステップ・persona にどの役割を当てるか（共通の表）。
  - 振り分けだけをする内部の役（`internal_agents.selector`。どのレビューを動かすかなどを選ぶ）は `router`（Haiku）。
  - 最後の確認（`final-gate`・`final-gate-direct`）・裁定・計画・テスト設計は Opus（段 `api` と仕事用）。設計のレビューは、レビュー役の上位のモデル（`reviewer-top`）。
    最後の確認を Sonnet に下げない（裁定を省いた回は、ここが要件を Opus で確かめる唯一のステップになる）。
  - 判定のフェーズ（結果をルールに当てはめる Phase 3）は、TAKT 0.75 ではステップと同じモデルで動き、別のモデルにできない。
- `work/profiles.yaml`・`private/profiles.yaml`: 役割に当てるモデル。
  - 仕事用（2026-12-04）: 計画・計画の見直し・裁定・テスト設計・最後の確認は Claude（Opus）。実装とレビュー（`reviewer`・設計のレビューは `reviewer-top`）は Codex。
    レビューは run の Claude の使用量の約 3 割、実装は約 16%（全工程 Claude の run 17 本の集計）だったので、レビューを移す方が Claude のサブスクリプションを節約できる。
  - プライベート: `roles` が段 `api`、`assignments.opencode`・`assignments.codex` がその名前の段。段 `claude` は `roles` を API のプロファイル無しで使う。
- Claude のモデルは、`work/profiles.yaml`・`private/profiles.yaml` の先頭の `models:` で席の種類ごとに決める（2026-12-22）。役割は `*claude-top` などの名前で参照する。
  - `claude-top`: Fable の席（いまは `planner-top` だけ）。中身は当面 Opus 5.6。新しい Fable を使うときは、両方のファイルのこの行だけを変える（`test_no_profile_uses_fable` と、モデル名を比べるテストも直す）。
  - `claude-high`: Opus の席（Opus 5.6）。`claude-mid`: Sonnet の席（Sonnet 5.6）。`claude-mid` を変えたら、`config.yaml` の `rate_limit_fallback` も同じ値にする。
  - 別名（`opus`・`sonnet`）は使わない。TAKT 0.75 が抱える Claude Code 2.1.300 では 5.5 になる。2.1.300 は 5.6 を知らず文脈長を 20 万と見なすので、`[1m]` を付けて 100 万にする。
- レビュー役は persona で振り分ける（`ai-antipattern-reviewer`・`coding-reviewer` など。修正の確認役 `fix-verifier` も `coding-reviewer`）。
- `build-runtime.py` が 2 つを合わせて `runtime.yaml` を作る。仕事用は `--deny opencode --deny openrouter` 付きで作る。

## ワークフロー（共通）

| ワークフロー | 使う作業 |
|---|---|
| `agora-default` | ふだんの作業 |
| `agora-design-flow` | 設計判断から始める作業 |
| `agora-light` | 小さく、範囲と受け入れ条件がはっきりした作業（下の節） |

### 軽量ワークフロー `agora-light`（2026-12-22）

計画 → 実装 → レビュー ⇄ 修正（最大 2 回）を Sonnet、最後のまとめ（`summary.md`）を Haiku で行う。

```bash
takt -w agora-light          # tasks.yaml なら workflow: agora-light
```

- 省いているもの: 計画の見直し、独立したテスト設計、複数のレビュー役、裁定、最後の確認、agora の設計方針（`agora-design`）。
  その分、プロジェクトの `.takt/config.yaml` の検査（`implement`・`fix` の lint・テスト）に頼る。検査の無いプロジェクトでは、人が PR をよく見る。
- 計画の時点で、要件があいまい・設計判断が要る・大きすぎると分かったら、実装せずに止まる（`plan.md` に理由を書く）。
- モデルはステップのタグ（`light`・`light-mini`）で決まり、どの環境・どの段でも変わらない。段 `api` 以外のプライベートでは Claude のサブスクリプションを使う。
  使用上限に当たったときだけ、`rate_limit_fallback` で Codex に移る。
- Haiku に任せるのは、レポートの内容を書き写すまとめだけ。判断のあるステップは Haiku にしない。

### `agora-default`・`agora-design-flow`

`agora-default`・`agora-design-flow` は、組み込みの `development-core`・`peer-review`・`development-implement-dynamic`・`development-remediation-dynamic` を写して手を加えた
`agora-development-core`・`agora-peer-review`・`agora-implement`・`agora-remediation` を呼ぶ（TAKT を上げたら組み込みとの差分を見る）。

- **計画の見直し**: 計画の後に `plan-review`（判断役のモデル）が 5 項目を確かめる。
  - 確かめる 5 項目:
    1. ゴールが受け入れ条件で閉じている
    2. 範囲外の扱いが決まっている
    3. 受け入れを run の中で確かめられる
    4. 設計判断を勝手に決めていない
    5. 1 回の run に収まる大きさ
  - 見直しの結果ごとの行き先:
    - 進める → テストの作成へ。
    - 計画を直す → `plan-revise`（`planner-top`。Fable の席だが、いまは Opus）→ `plan-review-2` へ。
    - 人に戻す → 中止。
  - 差し戻しは 1 回まで。`plan-review-2` からは計画へ戻る道がない。
- **計画の昇格**: テストの作成から計画へ戻ったときは、2 回目の `plan` が `planner` から `planner-top` に上がる（`promotion: [{at: 2}]`）。
  いまはどちらも Opus。TAKT のワークフローでは Fable を使わない（最上位のモデルが要る判断は、job を書く時点で済ませる）。
- **修正の周回の上限**: レビュー → 裁定 → 修正の周回は、修正 2 回までにする。3 回目の修正が要ると決まった時点で止めて、人に戻す。止めたときは、判定役が残っている問題と止めた理由を書く。
  - TAKT は、次に入るステップが周期の先頭のときだけ上限を確かめる。周期を修正から始めているので、裁定が「直すものなし」と決めた回は止まらずに最後の確認へ進む。
  - 2026-12 まで上限は「修正 3 回」だった。ただし、3 回目の修正の後は再レビューされずに必ず止まっていたので、3 回目の修正（12〜58 分）は成果に結びついていなかった。
- **1 回の裁定の中の修正の上限**（2026-12-24）: 上の上限は「裁定 → 修正 → レビュー」の外側の周回だけを数える。
  修正の工程（`agora-remediation`）の中の「修正 → 検証 → 計画の見直し → 修正」は別に数え、`fix` と `fix-retry` を合わせて 3 回までにする。
  4 回目に入る手前で止めて、人に戻す。止めたときは、判定役が残っている問題と、残りの作業の見込みを書く。
  - 組み込みは 4 回で判定役に続けるかを聞くが、「健全」と答え続けられる。2026-12 の記録では、131 回の修正の工程のうち 127 回が 3 回以内、2 回が 4 回目で解決、
    残る 2 回は 6 回と 7 回まで続き、3 回目より後だけで約 2 時間ずつかかっていた。
  - TAKT は「次に入る工程がすでに通った工程のとき」しか止められない。3 回直した後の 4 回目が初めての `fix-retry` になる順番などは数えられず、最大 5 回まで進む。
  - 上限を変えるときは、`agora-remediation.yaml` の `loop_monitors` とテスト（`FixCapInsideRemediation`）を一緒に変える。
- **最後の確認の軽い指摘**: 最後の確認（`final-gate`・`final-gate-direct`）がひとりで見つけた問題のうち、軽いものは差し戻さずに `summary.md` の「残した指摘」に書く（`agora-final-gate-minor-findings`）。PR を読む人が、後続の課題にするかを決める。
  - 軽い問題の条件は 3 つ。受け入れ条件・計画・既存の契約を破らない。データの消失・秘密の漏れ・異常終了・誤った判定結果につながらない。まれな入力か、表示の細部に限られる。
  - 迷うものや、前段の裁定が直すと決めて残っているものは、これまでどおり差し戻す。
  - 2026-12 の記録では、5 本中 4 本で、裁定が「直すものなし」とした後に最後の確認が細かい反例で差し戻し、1 回あたり約 55 分かかっていた。
- **裁定の省略**: 最初のレビューで全員が承認したら、裁定を飛ばして最後の確認（`final-gate-direct`）へ進む。
  - 最後の確認には「裁定が無い」ことを伝える指示（`agora-final-gate-direct`）を足す。裁定が見るはずだった、レビューの「指摘にしなかった懸念」と計画の「留意点」も、ここで確かめる。
  - ここで REJECT になったら、修正へ直接は進まず、裁定へ回す（修正の工程は裁定のレポートを読むため）。
  - 修正の後のレビュー（2 周目以降）は、全員が承認しても裁定を通す（前の指摘が解消したことを記録するのが裁定のため）。
- **レビュー役と裁定にも agora の設計方針**（2026-12-25）: `review_policy_additions` に `agora-design` を入れ、専門レビュー役と裁定にも渡す。
  - `review_policy` は修正の計画と最後の確認にしか届かない。2026-12 の記録では、どのレビュー役と裁定にも `agora-design` が渡っておらず、実装者だけが知っていた。
  - 渡す役が 7 つほど増えるので、1 回の run の入力が増える。`agora-light` には入れていない。
- **範囲の関門**:
  - 裁定とレビュー（`agora-review-scope`）: 前からある問題や範囲外の改善は、今回は直さず後続の課題として記録する。
  - 修正の確認（`agora-fix-verification-scope`）: 裁定が決めた受け入れ条件だけで判定する。
- **手戻りを減らす変更**（2026-11 の実行記録 63 件の分析から。確かめるテストは `test_workflows.py` の `FewerReworks`）:
  - **自己点検の差し替え**: 組み込みの自己点検（`post-edit-self-scan`）は、TAKT 本体にしか無いテストの実行を求める。
    `facets/partials/instructions/post-edit-self-scan.md` に、その一文を外して「重複と既存の再利用の走査」を足した版を置く。
    - TAKT は、指示が取り込む部品（`{{include:...}}`）を、その指示がある層から下へ探す。組み込みの指示のままでは、こちらの部品は使われない。
    - 実装の指示は、こちらの層に置いた `agora-implement-with-reports`・`agora-reimplement-with-reports`（中身は組み込みを `{extends:...}` で継ぐ 1 行）にする。
    - 修正の指示（`apply-fix-plan`・`apply-fix-verification`）は、組み込みの修正のワークフローが名前で呼ぶため、同じ名前の写しを置いて上書きする。
      写しは組み込みと 1 文字も変えない（テストが比べる）。TAKT を上げてテストが落ちたら、写し直す。
  - **環境で実行できない検証だけが残ったら、再計画を通さない**: `agora-implement` は、実装と実行できる検証が終わり、
    環境の都合で実行できない検証だけが残ったとき `unverified_only` を返し、`agora-development-core` はそのままレビューへ進める。
    - 組み込みでは再計画へ回り、再計画が「そのままレビューへ」と決めるだけだった。
    - 実装役には、指示書が人・CI に任せた検証を試さないこと、環境づくりは 1 回試して止めること、実行できる検証は省かないことを伝える（`agora-unverifiable-checks`）。
    - 計画の不備、外部の回答待ち、条件が両立しない場合は、これまでどおり再計画へ回る。
  - **指示書が run の外に任せた確認で止めない**: 最後の確認（`final-gate`・`final-gate-direct`）は、指示書が「人が確かめる」「CI で確かめる」
    とした確認が済んでいないことを BLOCKED の理由にせず、`summary.md` の「人が確かめること」に書く（`agora-final-gate-delegated-checks`）。
    指示書に扱いが無い確認は、組み込みのとおり BLOCKED のまま。
  - **計画に落としやすい項目の節を足す**: 計画の指示と書式（`agora-plan`）は、組み込みのシナリオつきの計画に 5 つの節を足す。
    指示書の決まりの守り方、消す・変えるものの参照元、範囲外の問題と設計判断の扱い、受け入れの確かめ方、テストの作成が使う既存の資産。
  - **テストの作成が計画の調査をやり直さない**: テストの作成の指示（`agora-write-tests-first`）は、計画が `file:line` で示した事実を調査の結果として使わせる。
- **最終レポートを PR の本文へ**: TAKT 0.75 は、自分で作る PR の本文に「完了した」という決まった一文しか書かない。
  - 最後の確認（`final-gate`・`final-gate-direct`）に指示（`agora-final-report`）を足し、`summary.md` の末尾に、指示書の「最終レポートに書くこと」を項目ごとに書かせる。
  - wrapper は `takt run`・`takt watch` の後に `bin/takt-pr-report` を動かし、完了した task の最新の `summary.md` を、開いている PR の本文に足す。
    目印（`<!-- takt:final-report -->`）があれば何もしない。ローカルのパスは書かない。
  - wrapper を通らずに終わった run は、手で `takt-pr-report <プロジェクト>`（`--dry-run` で中身だけ見る）。

### 反映したら記録する

ワークフローや facets を変えて置き場に効かせたら、[`CHANGELOG.md`](CHANGELOG.md) に、効いた時刻（JST と run 名の UTC）・
変えたこと・run の記録で見分ける目印を 1 件足す。反映の前後で run を比べるための記録になる。
反映後の最初の run では、`workflow-bundle` に目印があることを確かめる（読み込みのテストだけでは、
呼び出し元が渡す引数で指示が差し替わる場合を見落とす）。

## テスト

```bash
bash takt/tests/test_wrapper.sh && TEST_BASH=/bin/bash bash takt/tests/test_wrapper.sh
python3 -m unittest discover -s takt/tests -p 'test_*.py'
```

`test_build_runtime.py` は、TAKT が入っていれば TAKT 自身の検証（`tests/validate-runtime.mjs`）でも生成物を確かめる。
`test_pr_report.py` は、偽の `gh` で `takt-pr-report` の書き込み先・一度だけ・パスを消すことを確かめる。
`test_workflows.py` は、共通のワークフローを TAKT のローダーで読み、見直しの行き先・昇格・周回の上限の形と、
差し替えた指示が解決後の本文に効いていること（`tests/fixtures/facet-probe.yaml`）を確かめる。置き場の `facets/` のリンクを通して読むので、`install.sh` の後に動かす。
