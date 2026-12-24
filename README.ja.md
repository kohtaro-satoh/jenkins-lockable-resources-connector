# jenkins-lockable-resources-connector

[English](README.md) | 日本語

_この文書は [README.md](README.md) の日本語版です。万が一内容が食い違う場合は、この日本語版を優先します。_

この Action は、ネットワーク上で管理されている「同時使用ができない計測器・実機デバイス、同時利用数に上限のあるライセンスなど (以下、リソースと表記)」を、他の GitHub Actions ジョブや Jenkins Pipeline との間で「排他的に利用するための仕組み(以下、ロックと表記)」を提供します。

ロック対象のリソースは、Jenkins コントローラーの [lockable-resources プラグイン](https://plugins.jenkins.io/lockable-resources/) で定義・管理されている必要があります。

この Action からのロック取得リクエストは Jenkins [lockable-resources](https://plugins.jenkins.io/lockable-resources/) の Remote Server 機能宛てに送られ、Jenkins Pipeline の `lock` ステップと同じルール (`label`、`priority`、`quantity`) で対等に処理 (キューイング・リソース割り当て) されます。

## 必要なもの

- Jenkins コントローラー (リソースを管理し、この Action からの REST リクエストを受け付けるサーバー)
  - lockable-resources プラグインは **1560.va_b_cd589f23eb_** 以上 (`group` を使うなら 1588 以上、状態更新 `/update` を使うなら 1642 以上)
- Jenkins にネットワーク到達可能なランナー (社内 Jenkins の場合はセルフホステッド ランナーが必要になることがあります)

### Jenkins 側の準備

[lockable-resources-plugin README](https://plugins.jenkins.io/lockable-resources/) の [On the server (the controller that owns the resource)](https://plugins.jenkins.io/lockable-resources/#plugin-content-on-the-server-the-controller-that-owns-the-resource) を参照してください。

1. remote API を有効にし、**Expose label** を設定します。GitHub Actions からロックしたいリソースにそのラベルを付けます。
2. 専用ユーザーを作成し、**Overall/Read** と **Lockable Resources/RemoteUse** 権限だけを付与します。`/update` を使うなら、変更内容に応じた権限も付与します (例: 無効化なら **Lockable Resources/Disable**。[ロック中のリソースの状態を更新する (`/update`)](#ロック中のリソースの状態を更新する-update) を参照)。
3. そのユーザーの **API トークン** を発行し、この Action の認証に使います。パスワードでは動作しません (CSRF crumb チェックで拒否されます)。

## 使い方

### 基本的なサンプル (取得～使用～解放)

```yaml
jobs:
  flash:
    runs-on: [self-hosted, lab]
    env:
      LOCKABLE_RESOURCES_SERVER_URL: ${{ vars.LOCKABLE_RESOURCES_SERVER_URL }}
      LOCKABLE_RESOURCES_USERNAME: ${{ vars.LOCKABLE_RESOURCES_USERNAME }}
    steps:
      # 条件を指定してロックを取得します (取得できるまでブロックします)
      - uses: kohtaro-satoh/jenkins-lockable-resources-connector@v1
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          label: plc
          quantity: 1
          variable: PLC
          timeout-for-allocate-resource: 30

      # 取得したリソースを使用します ("0" は 0 始まりの添え字で quantity-1 まで振られます)
      - run: ./flash.sh "$PLC0"

      # ジョブの終わりに、この Action の post ステップが自動でロックを解放します
```

リソースサーバー(Jenkins コントローラー) の URL とユーザー名は GitHub の Organization またはリポジトリの Variables に登録し、環境変数経由で渡すことで、各ワークフローに接続先を直書きせずに済みます。

token は `token` 入力パラメーターからのみ読み込みます。他のステップ (別 Action を含む) から参照されないよう、ジョブの `env:` には置かないでください。

### ロックが解放されるタイミング

この Action は、ジョブの終了時に post ステップでロックを自動解放します。ジョブが成功しても、失敗・キャンセルされても同じです。Jenkins Pipeline の `lock()` がブロック終了時にリソースを解放するのと同じ挙動です。

| ジョブで起きたこと                                                                                 | ロック中のリソースの状態                                                                                                           |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| ジョブが終わった (成功・失敗・キャンセル)                                                          | ジョブ終了時に post ステップが自動解放します                                                                                       |
| 解放リクエストに Jenkins から応答がなかった、またはエラーが返った (通信断のままジョブが終わった等) | **解放されていない可能性があります**。heartbeat も止まるため、約 60 秒後に Jenkins 側で **`STALE` (状態不明)** に遷移します (後述) |

ロックを保持している間、この Action は 10 秒ごとに Jenkins へ heartbeat を送信します。heartbeat が 60 秒途絶えると、Jenkins はそのリソースを **`STALE` (状態不明)** にします。一度 `STALE` になったリソースは自動解放されず、他のジョブに割り当てられないよう隔離されます。

- 一時的なネットワーク不調で heartbeat が途絶えただけであれば、その後に届いた解放リクエストで `STALE` のリソースも正常に解放されます。 `lock-id` を知っているのはロック取得元だけなので、正規の解放リクエストとして処理されます。
- 解放リクエストが Jenkins に届かないままジョブが終わった場合 (ランナー消失や通信未復旧など) は、`STALE` のまま隔離されます。
  - 管理者がリソース実体を確認し (必要なら物理的に復旧し)、Jenkins の画面から手動で解放するまで **`FREE` (空き状態)** には戻りません。
- 解放リクエストへの応答がない・エラーが返った場合、この Action は警告とジョブサマリーへの記録のみを行い、ステップやジョブ自体は失敗させません (ワークフロー側では対処できないため)。

ロック取得待ち (リソースが割り当てられるまでリクエストはキューイングされます) の間にジョブが失敗・キャンセルされた場合は、ロック取得リクエストを取り下げます。

ジョブの終了を待たずに解放する方法は [ロックを保持する時間は短くする](#ロックを保持する時間は短くする) を参照してください。

### ブロックせずに try 型で実行する (`skip-if-locked`)

```yaml
- uses: kohtaro-satoh/jenkins-lockable-resources-connector@v1
  id: lock
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    resource: printer
    skip-if-locked: true
- if: steps.lock.outputs.acquired == 'true'
  run: ./print.sh
```

`skip-if-locked: true` を指定すると、他のジョブや Pipeline がロック中でも待たずに即座に成功終了します。取得できたかどうかは出力パラメーター `acquired` で判定してください。取得できなかった場合、post ステップは解放リクエストを送りません。

### 複数のリソースをロックする

リソースごとに別ステップでこの Action を呼べば、複数リソースをロックできます。各リソースはステップの `id` で区別でき、すべてジョブ終了時の post ステップで解放されます。

```yaml
- uses: kohtaro-satoh/jenkins-lockable-resources-connector@v1
  id: board
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    label: board
    quantity: 1
    variable: BOARD
- uses: kohtaro-satoh/jenkins-lockable-resources-connector@v1
  id: license
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    resource: compiler-license
- run: ./build-and-flash.sh "$BOARD0"
```

`extra` 入力パラメーターを使うと、1 回のロック取得ステップで複数リソースをまとめて取得することもできます。ステップを分けた場合は 1 つ目をロックしたまま 2 つ目を待つため、他のジョブや Jenkins Pipeline が同じリソースを逆の順で取得しようとすると、互いに相手の解放を待ち続けることがあります (デッドロック)。`extra` はすべてのリソースが揃った時点でまとめて取得するので、これを避けられます。

### ロックを保持する時間は短くする

リソースは他のジョブや Jenkins Pipeline と共有されています。ロックを握っている間、後続の要求はすべてキューで待たされるため、本当に必要な最小限の区間だけロックするのがシステム全体の効率を高めるコツです。

- **リソース不要の処理は別ジョブに分ける**: ビルド・単体テスト・パッケージングは前段のジョブ (下記 `flash:` が依存する `build:`) で済ませ、artifact で受け渡します。レポート作成や通知は後段ジョブ、またはリソース解放後に置きます。
- **ロック取得はなるべく後ろにずらす**: `checkout` やツール準備、artifact ダウンロードはロック取得ステップより前に置きます。
- **使い終わったらすぐ解放する**: リソースを使う最後のステップの直後に `/release` ステップを置くと、他ジョブの待ち時間を短縮できます。

```yaml
jobs:
  # リソースが不要な前段処理は別ジョブで済ませる
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - run: make firmware
      - uses: actions/upload-artifact@v7
        with:
          name: firmware
          path: out/firmware.bin

  flash:
    needs: build
    runs-on: [self-hosted, lab]
    env:
      LOCKABLE_RESOURCES_SERVER_URL: ${{ vars.LOCKABLE_RESOURCES_SERVER_URL }}
      LOCKABLE_RESOURCES_USERNAME: ${{ vars.LOCKABLE_RESOURCES_USERNAME }}
    steps:
      - uses: actions/checkout@v7 # ロック取得の前
      - uses: actions/download-artifact@v8
        with:
          name: firmware

      # リソースが必要になった時点でロックを取得する
      - uses: kohtaro-satoh/jenkins-lockable-resources-connector@v1
        id: lock
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          label: plc
          quantity: 1
          variable: PLC
          timeout-for-allocate-resource: 30
      - run: ./flash.sh "$PLC0" firmware.bin
      - run: ./test-on-device.sh "$PLC0"

      # (ここで解放しなくても post ステップで自動解放されますが)
      # 不要になったらその場で解放するのがおすすめです
      - uses: kohtaro-satoh/jenkins-lockable-resources-connector/release@v1
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          lock-id: ${{ steps.lock.outputs.lock-id }}

      # リソースが不要な後段処理は解放後に行う
      - uses: actions/upload-artifact@v7
        with:
          name: device-logs
          path: logs/
```

#### 明示的な解放ステップ (`/release`)

ジョブ内でリソースを使い終えたら、`/release` ステップで明示的に解放することを推奨します。

- ロック取得ステップと `/release` ステップには同じバージョン (例: どちらも `@v1`) を指定してください。`/release` は、ロック取得ステップがランナーに残した情報を読み込みます。
- `lock-id` にはロック取得ステップの出力パラメーター (上記サンプルでは `steps.lock.outputs.lock-id`) を渡します。`/release` が成功した後はそのリソースを使用しないでください。
- `/release` のリクエストに応答がない・エラーが返った場合、ジョブ終了時の post ステップがもう一度自動解放を試みます。
- 複数リソースを別々のステップでロックした場合は、それぞれの `lock-id` を使って個別に解放します。
- `skip-if-locked` で取得できなかったときの `lock-id` にはリソースが紐づいていないため、`/release` に渡しても何もせず成功終了します。

### ロック中のリソースの状態を更新する (`/update`)

`/update` ステップは、ロック中のリソースの状態を Jenkins Pipeline の `updateLock` と同じパラメーターで更新します。典型的な用途は、故障が判明したリソースを解放前に無効化し、次のジョブや Pipeline に渡らないようにすることです。

```yaml
- uses: kohtaro-satoh/jenkins-lockable-resources-connector@v1
  id: lock
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    label: plc
    quantity: 1
    variable: PLC
- run: ./test-on-device.sh "$PLC0"

# テスト失敗時に不安定になってしまったデバイスを無効化しておく手段として、 disabled-cause: 付きの /update が使えます
# (このステップは post ステップの解放より先に実行されます)
- if: failure()
  uses: kohtaro-satoh/jenkins-lockable-resources-connector/update@v1
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    lock-id: ${{ steps.lock.outputs.lock-id }}
    resource: ${{ env.PLC0 }}
    disabled-cause: Tests failed in ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}
```

- 更新できるのは、その `lock-id` でロック中のリソースだけです。未取得のリソースを指定すると失敗し、リソースの新規作成も行われません。
- `/update` は `/release` より前でのみ有効です。解放後の更新リクエストは失敗します。`if: failure()` は post ステップより先に動くので、上の例では終了時の自動解放より前に無効化 (`/update` がリクエスト) されます。
- 無効化したリソースは解放後も無効のままとなり、以降の要求 (すでにキュー待ちのものも含む) には割り当てられません。無効状態は Jenkins の _Lockable Resources_ ページで Enable を押すまで維持され、その間は無効化の原因・理由として `[remote: <client-id>] <disabled-cause>` が表示されています。
- Jenkins 側は `/update` リクエストによる操作に応じた権限を検証します。権限不足の場合は何も変更せず失敗します。

  | 操作           | パラメーター                                  | 必要な権限                  |
  | -------------- | --------------------------------------------- | --------------------------- |
  | 無効化・有効化 | `disabled-cause` / `enable`                   | `RemoteUse` + `Disable`     |
  | Note 更新      | `set-note`                                    | `RemoteUse` + `Reserve` ※   |
  | ラベル操作     | `set-labels` / `add-labels` / `remove-labels` | `RemoteUse` + `Configure` ※ |

  **※ `Reserve` と `Configure` は強力な権限です。付加する際にはその必要性・セキュリティ要件を十分に検討してください。**

- 更新リクエストにエラー応答が返ってきた場合、ステップは失敗します (Jenkins Pipeline の `updateLock` と同じ)。応答なし・一時的エラーの場合は、解放時と同様に最大約 60 秒間リトライします。
- `jenkins-lockable-resources-connector` Action 側ではパラメーターの組み合わせや権限チェックを行わず、そのまま Jenkins へ送信します。判定は Jenkins が行い、 Jenkins Pipeline の `updateLock` と同じメッセージを返します。

## 入力パラメーター

既定値と選択肢は lockable-resources **1642.vd7a_eb_a_8c8a_53** 時点のものです。選択肢は大文字・小文字を区別しません (例: `RANDOM` / `random` / `Random` いずれも可)。

### ロック取得 (`jenkins-lockable-resources-connector` ルート Action)

<table>
  <thead>
    <tr>
      <th>カテゴリ</th>
      <th>パラメーター名</th>
      <th>必須</th>
      <th>既定値</th>
      <th>説明</th>
    </tr>
  </thead>
  <tbody>
    <!-- 接続 (3行) -->
    <tr>
      <th rowspan="3" align="left">接続</th>
      <td><code>server-url</code></td>
      <td align="center">-</td>
      <td><code>$LOCKABLE_RESOURCES_SERVER_URL</code></td>
      <td>Jenkins のルート URL。コンテキストパスを含めます (例: <code>https://ci.example.com/jenkins</code>)</td>
    </tr>
    <tr>
      <td><code>username</code></td>
      <td align="center">-</td>
      <td><code>$LOCKABLE_RESOURCES_USERNAME</code></td>
      <td><strong>Overall/Read</strong> と <strong>Lockable Resources/RemoteUse</strong> 権限を持つ Jenkins ユーザー</td>
    </tr>
    <tr>
      <td><code>token</code></td>
      <td align="center">○</td>
      <td>-</td>
      <td>該当ユーザーの API トークン (パスワード不可)。secrets から渡し、環境変数からは読みません</td>
    </tr>
    <!-- ロック対象 (6行) -->
    <tr>
      <th rowspan="6" align="left">ロック対象</th>
      <td><code>resource</code> (※1)</td>
      <td rowspan="2" align="center">○<br/>どちらか</td>
      <td>-</td>
      <td>リソースに固有の名前。Jenkins の <em>Lockable Resources</em> ページに登録されている名前から直接指定します。Jenkins Pipeline の <code>lock</code> とは異なり、存在しないリソース (ephemeral リソース) は作成されません。<code>label</code> とは併用不可</td>
    </tr>
    <tr>
      <td><code>label</code> (※1)</td>
      <td>-</td>
      <td>リソースに付加されたラベル。<code>gpu &amp;&amp; linux</code> や <code>board-a || board-b</code> のようなラベル式も使えます。 <code>resource</code> とは併用不可</td>
    </tr>
    <tr>
      <td><code>group</code> (※1)</td>
      <td align="center">-</td>
      <td><code>common</code> (※2)</td>
      <td>リソースが登録されているグループ。<code>resource</code> と <code>label</code> はこのグループに登録のリソースから抽出されます。<br/>(<code>group</code> は lockable-resources 1588 以降で有効です)</td>
    </tr>
    <tr>
      <td><code>quantity</code></td>
      <td align="center">-</td>
      <td><code>0</code></td>
      <td><code>label</code>、 <code>group</code> 及びその組み合わせに一致するリソースの中から実際に取得したい数。<code>0</code> は一致するリソース<strong>すべて</strong>を取得するため全数が空くまで待ちます。候補から 1 つだけ取得したいなら <code>1</code> を指定します</td>
    </tr>
    <tr>
      <td><code>extra</code> (※1)</td>
      <td align="center">-</td>
      <td>-</td>
      <td>複数条件を組み合わせたリソースセットを定義し、 <code>resource</code> または <code>label</code> でのロック要求に追加します。すべてのリソースが揃うまで待ちます。取得したいリソースセットは YAML または JSON リストで指定し、リストの各要素には <code>resource</code> か <code>label</code> さらに必要に応じて <code>quantity</code> と <code>group</code> が記述できます。記述例は (※3) を参照してください</td>
    </tr>
    <tr>
      <td><code>resource-select-strategy</code></td>
      <td align="center">-</td>
      <td><code>SEQUENTIAL</code></td>
      <td>必要数より空きが多いときの選択順。<code>SEQUENTIAL</code>: Jenkins の一覧順、<code>RANDOM</code>: ランダム</td>
    </tr>
    <!-- キューでの待ち方 (5行) -->
    <tr>
      <th rowspan="5" align="left">キューでの待ち方</th>
      <td><code>priority</code></td>
      <td align="center">-</td>
      <td><code>0</code></td>
      <td>同じリソースを待つ要求間の優先度。数値が大きい順 (同値なら到着順)。負数は既定の <code>0</code> より後になります。<code>inverse-precedence</code> とは併用不可</td>
    </tr>
    <tr>
      <td><code>inverse-precedence</code></td>
      <td align="center">-</td>
      <td><code>false</code></td>
      <td><code>true</code> の場合は列に割り込みます。<code>true</code> の要求は他より先に渡され、<code>true</code> 同士では新しいものが先になります。<code>priority</code> とは併用不可</td>
    </tr>
    <tr>
      <td><code>skip-if-locked</code></td>
      <td align="center">-</td>
      <td><code>false</code></td>
      <td><code>true</code> の場合は待機しません。すぐ取れなければ何も取得せず、<code>acquired</code> を <code>false</code> にして成功終了します。後続ステップで <code>if: steps.&lt;id&gt;.outputs.acquired == 'true'</code> のように判定します</td>
    </tr>
    <tr>
      <td><code>timeout-for-allocate-resource</code></td>
      <td align="center">-</td>
      <td><code>0</code></td>
      <td>指定時間 (単位は <code>timeout-unit</code>) 待っても取得できなければ諦め、<code>LOCK_WAIT_TIMEOUT</code> で失敗します。<code>0</code> は無期限に待ちます</td>
    </tr>
    <tr>
      <td><code>timeout-unit</code></td>
      <td align="center">-</td>
      <td><code>MINUTES</code></td>
      <td><code>timeout-for-allocate-resource</code> の単位: <code>SECONDS</code>、<code>MINUTES</code>、<code>HOURS</code>。Java の <code>TimeUnit</code> の他名 (<code>DAYS</code>、<code>MILLISECONDS</code> 等) も使えますが、プラグインのドキュメントに記載があるのはこの 3 つだけです</td>
    </tr>
    <!-- ロック中 (3行) -->
    <tr>
      <th rowspan="3" align="left">ロック中</th>
      <td><code>variable</code></td>
      <td align="center">-</td>
      <td>-</td>
      <td>後続ステップに渡す環境変数名。取得したリソース名がカンマ区切りで入り、<code>&lt;variable&gt;0</code>、<code>&lt;variable&gt;1</code>… に個別の名前とプロパティが入ります (<a href="#出力パラメーターと環境変数">出力パラメーターと環境変数</a>)。<code>GITHUB_</code> や <code>RUNNER_</code> で始まる名前は使用不可</td>
    </tr>
    <tr>
      <td><code>reason</code></td>
      <td align="center">-</td>
      <td><code>&lt;workflow&gt; #&lt;run&gt; (&lt;job&gt;) &lt;run URL&gt;</code></td>
      <td>ロック中に Jenkins の <em>Lockable Resources</em> ページへ表示される理由</td>
    </tr>
    <tr>
      <td><code>client-id</code></td>
      <td align="center">-</td>
      <td><code>github-actions:&lt;owner&gt;/&lt;repo&gt;</code></td>
      <td>Jenkins のページでロック中リソースの横に表示されるクライアント識別子</td>
    </tr>
  </tbody>
</table>

- (※1) `jenkins-lockable-resources-connector` でロック要求するリソースには必ず **Expose label** を付加してください。
- (※2) lockable-resources 1588 以降では、すべてのリソースは必ずどれかひとつのグループに属し、グループ未指定のリソースは `common` という既定グループに暗黙的に属しています。 `resource` または `label` が指定されかつグループ指定が省略された時はグループは暗黙で `common` が選択されたとみなされます。
- (※3) `extra` で `resource` と `label` を組み合わせたリソースセットを要求する例 (`THERMO-HI` と同時に、 `LICENSE-AP`、ラベル `TESTDEV-TCS` から 2 つ、合計 4 つのリソースを同時に要求):
  ```yaml
  resource: THERMO-HI
  extra: |
    - resource: LICENSE-AP
    - label: TESTDEV-TCS
      quantity: 2
  ```
  ※ `extra` に記述の `resource` と `label` はリストの別要素として指定するため併用 (禁止条件) にはなりません。

_Jenkins Pipeline の `lock` の引数のうち、上記以外のもの (`serverId`、`shareId`、1610 追加の `candidates`、1611 追加の `onReleaseDelay`・`onCancelDelay`、1641 追加の `access`) には非対応です。_

この Action 側でチェックするのは型と書式のみです。組み合わせの妥当性 (`resource` と `label` の併用、`priority` と `inverse-precedence` の併用など) は Jenkins 側で判定され、 Jenkins Pipeline `lock` と同じメッセージを含むレスポンスが返されます。

### リソース解放 (`jenkins-lockable-resources-connector/release`)

`/release` ステップの入力パラメーターは `lock-id` と、同じ `server-url`・`username`・`token` です。

### リソース更新 (`jenkins-lockable-resources-connector/update`)

<table>
  <thead>
    <tr>
      <th>カテゴリ</th>
      <th>パラメーター名</th>
      <th>必須</th>
      <th>既定値</th>
      <th>説明</th>
    </tr>
  </thead>
  <tbody>
    <!-- 接続 (3行) -->
    <tr>
      <th rowspan="3" align="left">接続</th>
      <td><code>server-url</code></td>
      <td align="center">-</td>
      <td><code>$LOCKABLE_RESOURCES_SERVER_URL</code></td>
      <td>ロック取得ステップと同じ</td>
    </tr>
    <tr>
      <td><code>username</code></td>
      <td align="center">-</td>
      <td><code>$LOCKABLE_RESOURCES_USERNAME</code></td>
      <td>ロック取得ステップと同じ<br/>さらに下記カテゴリ操作に応じた追加の権限が必要になります (操作と必要な権限は <a href="#ロック中のリソースの状態を更新する-update">ロック中のリソースの状態を更新する (<code>/update</code>)</a> に記載の <b>操作・権限対応テーブル</b> を参照)。</td>
    </tr>
    <tr>
      <td><code>token</code></td>
      <td align="center">○</td>
      <td>-</td>
      <td>ロック取得ステップと同じ</td>
    </tr>
    <!-- 対象 (2行) -->
    <tr>
      <th rowspan="2" align="left">操作対象</th>
      <td><code>lock-id</code></td>
      <td align="center">○</td>
      <td>-</td>
      <td>ロック取得ステップの出力パラメーター <code>lock-id</code> を指定</td>
    </tr>
    <tr>
      <td><code>resource</code></td>
      <td align="center">○</td>
      <td>-</td>
      <td>更新するリソース名。その <code>lock-id</code> でロック中のリソースであること</td>
    </tr>
    <!-- 状態 (2行) -->
    <tr>
      <th rowspan="2" align="left">状態</th>
      <td><code>disabled-cause</code></td>
      <td align="center">-</td>
      <td>-</td>
      <td>リソースを無効化する際は、必ず理由を記入します。未記入指定は何もしません</td>
    </tr>
    <tr>
      <td><code>enable</code></td>
      <td align="center">-</td>
      <td><code>false</code></td>
      <td><code>true</code>: リソースを有効化します。<code>disabled-cause</code> とは併用不可</td>
    </tr>
    <!-- ラベル (3行) -->
    <tr>
      <th rowspan="3" align="left">ラベル</th>
      <td><code>set-labels</code></td>
      <td align="center">-</td>
      <td>-</td>
      <td>ラベルを置き換えます (複数指定は空白区切り)。<code>add-labels</code> / <code>remove-labels</code> とは併用不可</td>
    </tr>
    <tr>
      <td><code>add-labels</code></td>
      <td align="center">-</td>
      <td>-</td>
      <td>ラベルを追加します (複数追加は空白区切り)</td>
    </tr>
    <tr>
      <td><code>remove-labels</code></td>
      <td align="center">-</td>
      <td>-</td>
      <td>ラベルを削除します (複数削除は空白区切り)</td>
    </tr>
    <!-- Note (1行) -->
    <tr>
      <th align="left">Note</th>
      <td><code>set-note</code></td>
      <td align="center">-</td>
      <td>-</td>
      <td>リソースの Note を書き換えます</td>
    </tr>
  </tbody>
</table>

_リソース有効化・無効化の挙動は Jenkins Pipeline の `updateLock` と異なります。`updateLock` では `disabledCause: ''` で無効化中のリソースが有効化されますが、 `jenkins-lockable-resources-connector/update` では `disabled-cause` の空指定は何もしません。有効化には `enable: true` を使ってください。また、 Jenkins Pipeline `updateLock` の `serverId` パラメーターに相当する入力はありません (接続先 Jenkins サーバーは `server-url` で指定します)。_

## 出力パラメーターと環境変数

| 出力パラメーター | 内容                                   |
| ---------------- | -------------------------------------- |
| `lock-id`        | サーバーが発行した lock ID             |
| `state`          | `ACQUIRED` または `SKIPPED`            |
| `acquired`       | `true` / `false`                       |
| `resources`      | 取得したリソース名の JSON 配列         |
| `env-vars`       | サーバーが返した `lockEnvVars` の JSON |

`variable: PLC` を指定すると、Jenkins Pipeline の `lock` と同様、`PLC`、`PLC0`、`PLC0_<プロパティ名>`、`PLC_<プロパティ名>` (1 つ目のリソースのプロパティ)… が後続ステップの環境変数に設定されます。

この Action 自体はプロパティ値を出力しませんが、ランナーは `GITHUB_ENV` に書かれた変数を後続ステップのログ見出しに値ごと表示します。マスクされないため、secrets をリソースのプロパティに入れないでください。

## 制限

- ロックはジョブ (`jobs:` 配下の 1 項目) 単位で有効です。
  - 遅くともジョブ終了時に自動解放されます (成否・キャンセル問わず)。
  - リソースを連続して使うステップは 1 つのジョブにまとめ、不要な処理はなるべく外に出してください ([ロックを保持する時間は短くする](#ロックを保持する時間は短くする))。
- 前述のとおり、Jenkins Pipeline の `lock` の一部引数には非対応です。

## うまくいかないとき

| 症状                                                            | よくある原因                                                                                                                                 |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP 401                                                        | ユーザー名か token の誤り、または API トークンではなくパスワードを使っている                                                                 |
| HTTP 403                                                        | Overall/Read または Lockable Resources/RemoteUse 権限がない、または remote API が無効                                                        |
| HTTP 404 `UNKNOWN_RESOURCE` / `UNKNOWN_LABEL` / `UNKNOWN_GROUP` | リソース・ラベル・グループが存在しない、または該当するリソースに expose label が付いていない                                                 |
| エラーコードのない HTTP 404                                     | `server-url` の誤り (`/jenkins` 等のコンテキストパスを確認)、またはプラグインが古い                                                          |
| "The server redirected"                                         | `server-url` が最終 URL ではない (例: `http://` が `https://` にリダイレクトされている)                                                      |
| `LOCK_WAIT_TIMEOUT`                                             | 空く前に `timeout-for-allocate-resource` が経過した                                                                                          |
| "not accepting new acquire requests" (503)                      | サーバーがメンテナンス等で新規受付を停止中。再開またはタイムアウトまで待機します                                                             |
| 警告 "answered LOCK_STALE to a heartbeat"                       | heartbeat が 60 秒以上届かなかった (一時的な通信不調等)。その後の解放リクエストが届けば正常に解放されます                                    |
| 警告 "Could not release lock ..."                               | 解放リクエストに応答がない、またはエラーが返った。未解放の場合は `STALE` のまま残るため、管理者が確認・手動解放する必要があります (上記参照) |
| `token` が空                                                    | fork からのプルリクエストには secrets が渡されない                                                                                           |
| `/update` で HTTP 403 `MISSING_PERMISSION`                      | 変更内容に応じた権限 (無効化なら Disable など) が不足している。不足権限はメッセージに表示されます                                            |
| `/update` で HTTP 404 `RESOURCE_NOT_HELD`                       | その `lock-id` でロックしていないリソースを指定した                                                                                          |
| `/update` で HTTP 410                                           | `/release` の後に `/update` を呼んだ (`/update` は `/release` より前に置くこと)                                                              |
| "The server does not support updates"                           | Jenkins 側の lockable-resources が古く、`/update` に対応していない                                                                           |

## セキュリティ

- token はログでマスクされ、ディスクには書き込まれず、heartbeat プロセスにはコマンドライン引数ではなく環境変数経由で渡されます
- `http://` の URL でも動作しますが、Basic 認証で token が平文送信されるため警告が出ます
- リダイレクトには追従しないため、認証情報が別 URL に送られることはありません
- 自己署名証明書には `NODE_EXTRA_CA_CERTS` を使用してください。証明書検証を無効化するオプションはありません
- サンプルでは `@v1` を指定していますが、GitHub はサードパーティ Action をコミット SHA で固定することを推奨しています (例: `@<commit-sha> # v1.0.0`)。Dependabot もこの形式の更新に対応しています

## 仕組み

ロック取得ステップは Jenkins のキューに要求を積み、取得できるまで 3 秒ごとにポーリングします。取得後は heartbeat バックグラウンドプロセス (10 秒間隔) を起動し、環境変数を書き出して終了します。

`/release` ステップは解放リクエストを送り (応答なし・一時的エラー時は heartbeat を維持したまま最大約 60 秒間リトライ)、heartbeat プロセスを停止します。

ジョブ終了時には post ステップが、未解放のリソースがあれば成否を問わず自動解放します。キュー待ちで未取得の要求が残っていた場合も取り下げます。

REST API との対応は次のとおりです (パスは `<server-url>/lockable-resources/remote/v1` 以下)。

| 操作            | REST API                                                                 |
| --------------- | ------------------------------------------------------------------------ |
| ロック取得      | `POST /acquire/` (取得できるまで `GET /acquire/{lock-id}/` でポーリング) |
| heartbeat       | `POST /lease/{lock-id}/heartbeat`                                        |
| 解放 / 取り下げ | `POST /lease/{lock-id}/release`                                          |
| 状態更新        | `POST /lease/{lock-id}/update`                                           |

- [docs/design.ja.md](docs/design.ja.md): 設計とその理由
- [docs/testing.ja.md](docs/testing.ja.md): 単体・結合・ランナー挙動・E2E のテストと結果
- [CHANGELOG.md](CHANGELOG.md) (英語)

## 開発

```sh
npm ci
npm run lint && npm run typecheck
npm test                 # 単体テスト
npm run package          # dist/ をバンドル (コミット対象)
npm run test:integration # モックサーバーを相手に main -> デーモン -> update / release -> post
```

E2E テストには専用の Jenkins が必要です。[e2e/server/README.ja.md](e2e/server/README.ja.md) を参照してください。

## ライセンス

[MIT](LICENSE)。`dist/` のバンドルにはサードパーティ製パッケージ (すべて MIT License) が含まれ、著作権表示とライセンス文は [dist/licenses.txt](dist/licenses.txt) にあります。このファイルは `npm run package` で再生成されます。許可されたライセンス (MIT、ISC、BSD、Apache-2.0) 以外のパッケージが混入するとビルドが失敗します。
