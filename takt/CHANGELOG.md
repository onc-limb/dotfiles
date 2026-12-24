# TAKT の設定の反映記録

ワークフローと指示（facets）を変えたとき、**いつから run に効いたか**を残す。
反映の前後で run を比べるための記録なので、コミットした時刻ではなく、置き場
（`~/.takt-work`・`~/.takt-private`・`~/.takt`）に効いた時刻を書く。

- run の名前の先頭（`YYYYMMDD-HHMMSS`）は **UTC**。境目は UTC でも書く。
- facets は置き場からのリンクなので、ファイルを書いた時点で効く。ワークフローはコピーした時点で効く。
- 動いている run は、開始時に読んだワークフローのまま進む。境目は run の開始時刻で見る。
- 案件の名前や run の中身は書かない（退避先の実行記録を見る）。

## run がどの版で動いたかの確かめ方

各 run の `workflow-bundle/objects/*.json` に、その run が使ったワークフローと、解決後の指示の本文が入っている。
下の「目印」の文字列を、退避先（`data/takt-runs/<project>/<worktree>/<run>/`）で検索する。

```sh
grep -l '<目印>' <run>/workflow-bundle/objects/*.json
```

## 2026-12-25 01:10 JST（run 名 `20261224-161054` 以降）: レビュー役と裁定にも agora の設計方針を渡した

新しい `agora-default.yaml`・`agora-design-flow.yaml`（3 つの置き場にコピー）が、この時刻に効いた。
`review_policy_additions` に `agora-design` を足した。専門レビュー役（最初のレビューと修正の後のレビュー）と裁定に渡る。

- 理由: `review_policy` は修正の計画と最後の確認にしか届かない。2026-12 の記録では、どのレビュー役と裁定にも `agora-design` が渡っておらず、計画・実装・修正の役だけが知っていた。
- 工程・指示・モデルの割当は変えていない。`agora-light` には入れていない。
- 反映の前に始まっていた run は、始まったときのワークフローのまま進む。
- 目印（run の記録）: `workflow-bundle/objects/*.json` のうちレビュー役と裁定の工程に、`agora-design` の本文がある（正確な検索の文字列は、反映後の run で確かめてから書き足す）。
- 未確認: 反映後の実際の run ではまだ確かめていない。次の数本で、レビュー役の入力に本文が切れずに入っているか、入力の量と所要時間がどれだけ増えたか、設計方針を根拠にした指摘が出るかを確かめる。

## 2026-12-24 00:24 JST（run 名 `20261223-152400` 以降）: 1 回の裁定の中の修正を 3 回までにした

新しい `agora-remediation.yaml`（3 つの置き場にコピー）と、新しい指示 `agora-fix-cap.md`（facets のリンク経由）が、この時刻までに効いた。
`agora-default`・`agora-design-flow` が、組み込みの `development-remediation-dynamic` の代わりにこれを呼ぶ。

- 上限: `fix` と `fix-retry` を合わせて 3 回。4 回目に入る手前で止めて人に戻す（順番によっては最大 5 回。理由は README）。外側の周回の上限（修正 2 回）は変えていない。
- 工程・指示・モデルの割当は、組み込みと同じ。
- 反映の前に始まっていた run は、始まったときのワークフローのまま進む。
- 目印（run の記録）: `workflow-bundle/objects/*.json` に `1 回の裁定に対する修正が上限` がある。
- 未確認: 反映後の実際の run ではまだ確かめていない。4 回目で直るはずだった run を止めすぎていないかを、次の数本で確かめる（過去の記録では、4 回以上になった 4 回のうち 2 回が 4 回目で解決していた）。

## 2026-12-22 09:51 JST（run 名 `20261222-005158` 以降）: 軽量ワークフロー `agora-light` を足した

既存のワークフローの流れとモデルの割当は変えていない。`workflow: agora-light` を指定した run だけが使う。

- 計画 → 実装 → レビュー ⇄ 修正（最大 2 回）を Sonnet 5.6、最後のまとめを Haiku で行う。`runtime.yaml` にタグ `light`・`light-mini` の割当を足した。
- 目印（run の記録）: `logs/*usage-events.phase.jsonl` の `model` が、`plan`・`implement`・`review`・`fix` は `claude-sonnet-5-6[1m]`、`report` は `haiku`。
- 確認: 小さなバグ修正を、仕事用とプライベート（段 `codex`）の設定で流して完走した（どちらも約 1 分 45 秒）。大きくあいまいな依頼は、計画で止まった。修正の周回は、実際の run ではまだ通っていない（テストで形だけ確かめた）。

## 2026-12-22 09:20 JST（run 名 `20261222-002022` 以降）: Claude のモデルを Opus 5.6・Sonnet 5.6 にした

ワークフローと facets は変えていない。`runtime.yaml` と `config.yaml`（どちらも 3 つの置き場）が、この時刻に効いた。

- 別名の `opus`・`sonnet`（TAKT が抱える Claude Code 2.1.300 では 5.5 になる）を、`claude-opus-5-6[1m]`・`claude-sonnet-5-6[1m]` にした。上限に当たったときの代わり（`rate_limit_fallback`）の Sonnet も同じ。`haiku` と Codex・OpenCode・ローカルの割当は変えていない。
- `[1m]` は、2.1.300 が 5.6 を知らず文脈長を 20 万と見なすのを、100 万に直すため。stderr に `unrecognized_model` の警告が出るが、動作には影響しない。
- `profiles.yaml` の先頭に席の種類（`claude-top` = Fable の席、`claude-high` = Opus の席、`claude-mid` = Sonnet の席）を置いた。Fable の席は `planner-top` だけで、中身は当面 Opus 5.6。
- 目印（run の記録）: `logs/*usage-events.phase.jsonl` の `model` に `claude-opus-5-6[1m]`・`claude-sonnet-5-6[1m]` が出る。
- 確認: 3 ステップの短いワークフローを、仕事用・プライベートの両方の設定で、サブスクリプションで流して完走した。Claude API の課金（段 `api`）と、実際の job ではまだ確かめていない。

## 2026-12-14 08:06 JST（run 名 `20261213-230631` 以降）: Codex の上位モデルを gpt-6.3-astra にした

ワークフローと facets は変えていない。`runtime.yaml`（3 つの置き場）と `work/config.yaml`（`~/.takt` にはコピー）が、この時刻に効いた。

- `gpt-6.2-astra` だった割当を、すべて `gpt-6.3-astra` にした。仕事用はやり直しの実装・設計のレビュー・上限に当たったときの代わり、プライベートは Codex の段の計画・判定・テスト設計・設計のレビュー。`gpt-6.2-sol` の割当は変えていない。
- Codex CLI を 0.177.4 に上げた。0.169.1 は ChatGPT のアカウントで `gpt-6.3-astra` を受け付けない。
- 目印（run の記録）: `logs/*usage-events.phase.jsonl` の `model` に `gpt-6.3-astra` が出る。
- 未確認: 反映後の実際の run ではまだ確かめていない。

## 2026-12-09 10:55 JST（run 名 `20261209-015536` 以降）: 修正の周回の上限を 3 回目の修正の前に移し、最後の確認の軽い指摘で差し戻さないようにした

`agora-peer-review.yaml`（3 つの置き場にコピー）と、新しい指示 `agora-final-gate-minor-findings.md`（facets のリンク経由）が、この時刻に効いた。PR #28。

- 上限: `loop_monitors` の周期を `[remediation, reviewers, review-adjudication]` にした。3 回目の修正に入る直前で止まる（修正は最大 2 回）。裁定が「修正対象なし」の回は止まらない。
- 最後の確認: `final-gate`・`final-gate-direct` がひとりで見つけた軽い問題（受け入れ条件・契約を破らず、消失・漏れ・異常終了・誤判定につながらず、まれな入力か表示の細部に限られる）は、差し戻さずに `summary.md` の「残した指摘」に書く。
- 反映の前に始まっていた run は、始まったときのワークフローのまま進む。
- 目印（run の記録）: `workflow-bundle/objects/*.json` に `この確認で新しく見つけた、軽い問題の扱い` があり、`loopMonitors` の `cycle` が `remediation` で始まる。
- 未確認: 反映後の実際の run ではまだ確かめていない。周回の数と、「残した指摘」に実害のある問題が混ざっていないかを、次の数本で確かめる。

## 2026-12-04 14:46 JST（run 名 `20261204-054648` 以降）: モデルの割当を変えた（仕事用のレビューを Codex へ、プライベートを 4 段に）

ワークフローと facets は変えていない。`runtime.yaml`（3 つの置き場）と `private/config.yaml` が、この時刻に効いた。

- 仕事用: レビュー役を Codex に移した。persona で振り分ける: `ai-antipattern-reviewer` / `coding-reviewer`（`fix-verifier` を含む）/ `frontend-reviewer` / `security-reviewer` / `testing-reviewer` / `cqrs-es-reviewer` / `terraform-reviewer` は `gpt-6.2-sol`、`architecture-reviewer` は `gpt-6.2-astra`。計画・計画の見直し・裁定・テスト設計・最後の確認は Opus のまま。
- プライベート: 段を api → opencode（全部 Codex、実装だけ OpenCode Go）→ codex（全部 Codex）→ claude（全部 Claude のサブスクリプション）にした。段は共通の状態 `~/.takt-private/billing`（`takt billing`）で選ぶ。`rate_limit_fallback` を入れた。
- 目印（run の記録）: `logs/*usage-events.phase.jsonl` の `provider`。仕事用は `*-review`・`fix-verifier` が `codex`。プライベートの段 opencode / codex は `plan` が `codex`（`gpt-6.2-astra`）。
- 未確認: 反映後の実際の run ではまだ確かめていない。

## 2026-12-02 15:01 JST（run 名 `20261202-060107` 以降）: 実装ステップの自己点検の差し替えを直した

- 直したこと: `agora-development-core` が実装のワークフローへ渡す指示の名前が同梱のまま
  （`development-implement-with-reports`）で、`agora-implement` の既定を上書きしていた。
  このため、下の 2026-12-01 の変更のうち 1 と 5 が、実装・再実装のステップにだけ効いていなかった。
  既定を `agora-implement-with-reports` / `agora-reimplement-with-reports` に変えた。
- 見つけた経緯: 反映後の run の `workflow-bundle` に、実装ステップの指示として同梱の一文が残っていた。
- 目印（実装ステップに効いたか）: `agora-implement` の object（`"unverified_only"` を含み
  `"落としやすい"` を含まない方）の `steps[].instruction` に `重複と既存の再利用の走査` があり、
  `releaseVerificationWiring` が無い。
- 未確認: 反映後の実際の run ではまだ確かめていない。次の run の `workflow-bundle` で確かめる。

## 2026-12-01 09:04〜09:07 JST（run 名 `20261201-000743` 以降）: 手戻りを減らす変更

facets は 09:04〜09:05、ワークフローのコピーは 09:07:43。この間に始まった run は無い。

| # | 変更 | 効くステップ | 目印 |
|---|---|---|---|
| 1 | 存在しない配線テストの実行要求を外す | 修正（fix）。実装・再実装は 2026-12-02 15:01 から | 指示に `releaseVerificationWiring` が無い |
| 2 | 環境で実行できない検証だけが残ったら、再計画を通さずレビューへ | 実装・再実装 | `unverified_only` |
| 2 | 指示書が人・CI に任せた確認では、最後の確認が止めない | 最後の確認 | `人が確かめること` |
| 4 | 計画に落としやすい項目の節を 5 つ足す | 計画 | `落としやすい` |
| 5 | 自己点検に重複と既存の再利用の走査を足す | 修正（fix）。実装・再実装は 2026-12-02 15:01 から | `重複と既存の再利用の走査` |
| 7 | テストの作成が計画の調査をやり直さない | テストの作成 | `計画の調査をやり直さない` |

- 見送り: 計画の 2 回書き（3）、2 周目のレビューの絞り込み（6）。
- 比べるときの区切り:
  - 〜 `20261201-000743` より前: 変更前
  - `20261201-000743` 〜 `20261202-060107`: 1 と 5 が実装・再実装に効いていない版
  - `20261202-060107` 以降: すべて効いた版
