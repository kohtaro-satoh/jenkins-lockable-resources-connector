# jenkins-lockable-resources-connector

[English](README.md) | 日本語

> この文書は [README.md](README.md) の日本語版です。内容が食い違う場合は英語版が正です。

Jenkins コントローラで定義されたリソース（[lockable-resources プラグイン](https://plugins.jenkins.io/lockable-resources/)）を、
GitHub Actions のジョブからロックする Action です。要求は Jenkins の `lock()` と**同じキュー**に並び、
同じ順序規則（priority、inversePrecedence）と同じ排他で扱われます。GitHub Actions のワークフローと Jenkins の
パイプラインの間で、実機、検証環境、ライセンスなどを安全に共有できます。

> **状態: プレリリース（0.x）。** GitHub ホストランナー（Linux、Windows、macOS）から、
> lockable-resources 1560 と 1611 を相手に E2E テストを通しています（[docs/testing.ja.md](docs/testing.ja.md)）。
> 1.0 までは入力や挙動が変わることがあります。

## 必要なもの

- Jenkins 側の lockable-resources が **1560.va_b_cd589f23eb_** 以上（`group` 入力を使うなら 1588 以上）
- Jenkins にネットワークで届くランナー（社内の Jenkins なら self-hosted runner）

### Jenkins 側の準備

プラグイン README の remote の節のとおりです。

1. remote API を有効にし、**expose label** を設定します。GitHub Actions からロックさせたいリソースに、
   そのラベルを付けます。
2. 専用ユーザーを作り、**Overall/Read** と **Lockable Resources/RemoteUse** だけを与えます。
3. そのユーザーの **API トークン**を作ります。パスワードでは動きません（CSRF crumb の検査で拒否されます）。

## 使い方

```yaml
jobs:
  flash:
    runs-on: [self-hosted, lab]
    env:
      LOCKABLE_RESOURCES_SERVER_URL: ${{ vars.LOCKABLE_RESOURCES_SERVER_URL }}
      LOCKABLE_RESOURCES_USERNAME: ${{ vars.LOCKABLE_RESOURCES_USERNAME }}
    steps:
      - uses: kohtaro-satoh/jenkins-lockable-resources-connector@<commit-sha>
        id: lock
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          label: plc
          quantity: 1
          variable: PLC
          timeout-for-allocate-resource: 30

      - run: ./flash.sh "$PLC0" # ロック中

      # 推奨。リソースを使い終えたらすぐ解放します。
      # 書かなければ、ジョブの終わりまでロックを持ち続けます（下記）。
      - uses: kohtaro-satoh/jenkins-lockable-resources-connector/release@<commit-sha>
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          lock-id: ${{ steps.lock.outputs.lock-id }}

      - run: ./report.sh # 解放後
```

サーバの URL とユーザー名は、組織またはリポジトリの **Variables** に置き、Action に環境変数から読ませてください。
ワークフローごとに接続先を書かずに済みます。token だけは例外で、`token` 入力からしか読みません。
ジョブの `env:` に置くと、ほかのすべてのステップ（他者の action も含む）から読めてしまうためです。

### ロックが解放されるとき

| ジョブで起きたこと                                           | 保持中のロック                                                                                       |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| release ステップが走った                                     | そこで解放されます。後続のステップはロックなしで走ります。                                           |
| release ステップが無い（またはまだ走っていない）まま成功した | ジョブの終わりに、Action の post ステップが解放します。                                              |
| ロックを持っている間にステップが失敗した、キャンセルされた   | **解放しません。** heartbeat が止まり、約 60 秒後に Jenkins が lease を **STALE** にします（下記）。 |

**失敗したら、リソースは人が確かめます。** 失敗したジョブが実機をどんな状態で残したかは誰にも分からないので、
post ステップは解放せずに heartbeat だけを止めます。管理者が実機を確かめて Jenkins の画面で解放するまで、
Jenkins はリソースを持ち続けます。ジョブはもう失敗しているので、post ステップがさらに失敗にすることはありません。
警告とジョブサマリーに、そのロックを示します。

判断に使うのは、post ステップが走る時点のジョブの状態です。

- `continue-on-error: true` のステップの失敗はジョブを失敗にしないので、ロックは解放されます。
- それ以外の失敗は、ジョブの終わりまでのどこで起きても数えます。リソースと関係の無いステップ
  （レポートのアップロードなど）の失敗でもそうです。release ステップがもう走っていれば別です。
  作業の直後に release ステップを置くよう勧めるのは、このためです。
- ロックが複数あると、post ステップは逆順に走ります。どれかが失敗すると（lease が STALE だった、
  サーバに届かなかった）、その後に走る post ステップはジョブが失敗したと見て、自分のロックも STALE のまま残します。
  これも release ステップで避けられます。

Jenkins の `lock()` は、失敗してもブロックの終わりで解放します。同じ挙動にしたいときは、release ステップに
`if: always()` を付けてください。失敗のあとにリソースを確かめる必要がない場合に限って使ってください。

release ステップも post ステップも、すでに STALE になった lease（ジョブの実行中に heartbeat が 60 秒途絶えたもの）は
解放せず、失敗します。

キューで待っている間にジョブが失敗・キャンセルされた場合は、要求を取り下げます。まだどのステップも
リソースに触れていないからです。

### ロックは短く持つ

リソースはほかのワークフローや Jenkins のパイプラインと共有しています。ジョブが持っている間、ほかの要求は待ちます。
ロックを取るジョブは、リソースを本当に使う処理だけにして、占有時間をなるべく短くするのがうまい設計です。

- **ほかの処理は別のジョブにする。** ビルド、単体テスト、パッケージ作成は前のジョブ（`needs:`）で済ませ、
  結果を artifact で渡します。レポート、アップロード、通知は後のジョブか、release ステップの後に置きます。
- **遅く取る。** checkout、ツールの準備、ダウンロードはロックのステップより前に置きます。
- **早く放す。** リソースを使う最後のステップの直後に release ステップを置きます。その後のステップはロックを持たず、
  そこで失敗しても lease は STALE になりません。
- **時間に上限を付ける。** 待ち時間には `timeout-for-allocate-resource` を、リソースを使うステップには
  `timeout-minutes` を付けます。止まったステップが何時間もリソースを持ち続けないようにするためです。

```yaml
jobs:
  build: # ロックは要らない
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
      - uses: actions/checkout@v7 # ロックの前
      - uses: actions/download-artifact@v8
        with:
          name: firmware

      - uses: kohtaro-satoh/jenkins-lockable-resources-connector@<commit-sha>
        id: lock
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          label: plc
          quantity: 1
          variable: PLC
          timeout-for-allocate-resource: 30
      - run: ./flash.sh "$PLC0" firmware.bin
        timeout-minutes: 10
      - run: ./test-on-device.sh "$PLC0"
        timeout-minutes: 30
      - uses: kohtaro-satoh/jenkins-lockable-resources-connector/release@<commit-sha>
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          lock-id: ${{ steps.lock.outputs.lock-id }}

      - uses: actions/upload-artifact@v7 # 解放の後
        with:
          name: device-logs
          path: logs/
```

### skip-if-locked

```yaml
- uses: kohtaro-satoh/jenkins-lockable-resources-connector@<commit-sha>
  id: lock
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    resource: printer
    skip-if-locked: true
- if: steps.lock.outputs.acquired == 'true'
  run: ./print.sh
- uses: kohtaro-satoh/jenkins-lockable-resources-connector/release@<commit-sha>
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    lock-id: ${{ steps.lock.outputs.lock-id }}
```

リソースが使用中なら、ステップは `acquired=false` で成功します。このとき何も保持していないので、
release ステップはその lock ID を受け取って何もせずに成功し、post ステップも何もしません。

### 複数のロック

ロックごとに Action を呼び、`id` と `variable` を分けます。解放もロックごとに release ステップで行います。

```yaml
- uses: kohtaro-satoh/jenkins-lockable-resources-connector@<commit-sha>
  id: board
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    label: board
    quantity: 1
    variable: BOARD
- uses: kohtaro-satoh/jenkins-lockable-resources-connector@<commit-sha>
  id: license
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    resource: compiler-license
- run: ./build-and-flash.sh "$BOARD0"
- uses: kohtaro-satoh/jenkins-lockable-resources-connector/release@<commit-sha>
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    lock-id: ${{ steps.license.outputs.lock-id }}
- uses: kohtaro-satoh/jenkins-lockable-resources-connector/release@<commit-sha>
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    lock-id: ${{ steps.board.outputs.lock-id }}
```

複数のリソースを 1 つの要求でまとめて取りたいときは、代わりに `extra` を使います。

## 入力

既定値と選択肢は lockable-resources 1611.vd91dca_329d61 時点のものです。選択肢の値は大文字・小文字を区別しません（`random` でも可）。

| 入力                            | 既定値                                | 説明                                                                                                                                                                                                                                                                                  |
| ------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **接続**                        |                                       |                                                                                                                                                                                                                                                                                       |
| `server-url`                    | `$LOCKABLE_RESOURCES_SERVER_URL`      | Jenkins のルート URL。コンテキストパスまで含めます（例: `https://ci.example.com/jenkins`）。                                                                                                                                                                                          |
| `username`                      | `$LOCKABLE_RESOURCES_USERNAME`        | **Overall/Read** と **Lockable Resources/RemoteUse** の権限を持つ Jenkins ユーザー。                                                                                                                                                                                                  |
| `token`                         | （必須）                              | そのユーザーの API token（パスワードは不可）。secret から渡してください。環境変数からは読みません。                                                                                                                                                                                   |
| **ロックする対象**              |                                       | `resource`・`label`・`group` のどれかを指定します（`extra` にすべて書いても可）。                                                                                                                                                                                                     |
| `resource`                      |                                       | ロックするリソースの名前。Jenkins の _Lockable Resources_ ページにある名前です。リソースが存在し、公開ラベル（expose label）が付いている必要があります。パイプラインの `lock()` と違い、無いリソースは作られません。`label` とは併用できません。                                      |
| `label`                         |                                       | 名前ではなくラベルでリソースを選びます。`gpu && linux` や `board-a \|\| board-b` のようなラベル式も使えます。対象は公開ラベルの付いたリソースだけです。いくつ取るかは `quantity` で指定します。`resource` とは併用できません。                                                        |
| `quantity`                      | `0`                                   | `label`（または `group`）に合うリソースのうち、いくつロックするか。`0` は合うものを**すべて**ロックするので、全部が空くまで待ちます。プールから空いているものを 1 つ取るなら `1` にします。                                                                                           |
| `group`                         | `common`                              | このリソースグループの中からだけ選びます（lockable-resources 1588 以降）。`resource` と `label` はグループの中で照合され、ほかのグループには広げません。`group` だけ（`resource` も `label` も無し）を指定するとグループ全体が対象になり、`quantity` はグループのメンバーを数えます。 |
| `extra`                         |                                       | 同じ要求でまとめてロックする追加のリソース。全部取れるか、何も取らないかのどちらかです。YAML（または JSON）のリストで、各要素に `resource` か `label` と、必要なら `quantity`・`group` を書きます（`group` の無い要素はメインの `group` を使います）。下の例を参照。                  |
| `resource-select-strategy`      | `SEQUENTIAL`                          | 必要な数より多く合うとき、空いているリソースのどれを取るか。`SEQUENTIAL`: Jenkins のリソース一覧の順。`RANDOM`: ランダムな順。                                                                                                                                                        |
| **キューでの待ち方**            |                                       |                                                                                                                                                                                                                                                                                       |
| `priority`                      | `0`                                   | 同じリソースを待つ要求の間の順番。数の大きいものから先に渡し、同じ数なら来た順です。負の数は既定の `0` より後になります。`inverse-precedence` とは併用できません。                                                                                                                    |
| `inverse-precedence`            | `false`                               | `true`: 列に割り込みます。`true` の要求はほかの要求より先に渡され、`true` 同士では新しいものが先です。`priority` とは併用できません。                                                                                                                                                 |
| `skip-if-locked`                | `false`                               | `true`: 待ちません。すぐにロックできなければ何もロックせず、出力 `acquired` を `false` にしてステップは成功します。後続のステップで確かめてください: `if: steps.<id>.outputs.acquired == 'true'`。                                                                                    |
| `timeout-for-allocate-resource` | `0`                                   | この時間（単位は `timeout-unit`）待ってもロックできなければ諦め、ステップは `LOCK_WAIT_TIMEOUT` で失敗します。`0` は無期限に待ちます。指定を勧めます。待ち時間はジョブの時間上限と課金に含まれ、消えたランナーが残した要求も期限が来れば自然に消えます。                              |
| `timeout-unit`                  | `MINUTES`                             | `timeout-for-allocate-resource` の単位: `SECONDS`、`MINUTES`、`HOURS`。Java の `TimeUnit` のほかの名前（`DAYS`、`MILLISECONDS` など）も使えますが、プラグインの文書にあるのはこの 3 つだけです。                                                                                      |
| **ロック中**                    |                                       |                                                                                                                                                                                                                                                                                       |
| `variable`                      |                                       | 後続のステップに渡す環境変数の名前。この変数にはロックしたリソースの名前がカンマ区切りで入り、`<variable>0`、`<variable>1`、… にはそれぞれの名前とプロパティが入ります（[出力と環境変数](#出力と環境変数)）。`GITHUB_` や `RUNNER_` で始まる名前は使えません。                        |
| `reason`                        | `<workflow> #<run> (<job>) <run URL>` | ロック中、Jenkins の _Lockable Resources_ ページに表示されます。リソースがなぜ使用中か、ほかの人に分かるようにするためのものです。                                                                                                                                                    |
| `client-id`                     | `github-actions:<owner>/<repo>`       | Jenkins のページでロックの横に表示され、どのクライアントが持っているかを示します。                                                                                                                                                                                                    |

release ステップ（`/release`）は `lock-id` と、同じ `server-url`・`username`・`token` を取ります。

ロックのステップには内部用の入力 `job-status` もあります。ジョブが成功したかを post ステップに伝えるためのもので、
指定しないでください。

Action が確かめるのは型と書式だけです。組み合わせが妥当か（`resource` と `label` の併用、`priority` と
`inverse-precedence` の併用、対象なし）はサーバが判断し、ローカルの `lock()` と同じ文言で答えます。

`extra` の例: メインの `resource` か `label` と一緒に、`resource4` と、ラベル `gpu` のリソース 2 つをロックします。

```yaml
extra: |
  - resource: resource4
  - label: gpu
    quantity: 2
```

## 出力と環境変数

| 出力        | 内容                                 |
| ----------- | ------------------------------------ |
| `lock-id`   | サーバが発行した lock ID             |
| `state`     | `ACQUIRED` または `SKIPPED`          |
| `acquired`  | `true` / `false`                     |
| `resources` | ロックしたリソース名の JSON 配列     |
| `env-vars`  | サーバが返した `lockEnvVars` の JSON |

`variable: PLC` とすると、後続ステップは Jenkins の `lock()` ブロックと同じく、`PLC`、`PLC0`、
`PLC0_<プロパティ名>`、`PLC_<プロパティ名>`（1 つ目のリソースのプロパティ）… を環境変数として受け取ります。

Action はプロパティの値を表示しません。ただし runner は、`GITHUB_ENV` で設定された変数を後続の各ステップの
ログの見出しに、値ごと一覧表示します。マスクはされないので、秘密をリソースのプロパティに入れないでください。

## 制限

- ロックは job（`jobs:` の下の 1 項目）単位で有効です。
  - 遅くとも job の終わりでロックは終わります。job が成功していれば解放し、失敗・キャンセルなら STALE のまま残します。
  - ロックしたリソースを続けて占有して使うステップは 1 つの job にまとめ、ほかの処理は入れないでください
    （[ロックは短く持つ](#ロックは短く持つ)）。
- `lock()` の引数のうち、remote API が受け付けないものには対応する入力がありません: `serverId`（すべてのロックは設定した
  1 台のサーバに行きます。delegated mode と同じです）、`shareId`、1611 で増えた `candidates`・`onReleaseDelay`・`onCancelDelay`。

## うまくいかないとき

| 失敗                                          | よくある原因                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| HTTP 401                                      | ユーザー名か token の誤り、または API トークンではなくパスワードを使っている               |
| HTTP 403                                      | ユーザーに Overall/Read か Lockable Resources/RemoteUse が無い、または remote API が無効   |
| HTTP 404 `UNKNOWN_RESOURCE` / `UNKNOWN_LABEL` | リソースやラベルが存在しない、または expose label が付いていない                           |
| エラーコードの無い HTTP 404                   | `server-url` の誤り（`/jenkins` などのコンテキストパスを確かめる）、またはプラグインが古い |
| "The server redirected"                       | `server-url` が最終的な URL ではない（例: `http://` が `https://` に転送されている）       |
| `LOCK_WAIT_TIMEOUT`                           | リソースが空く前に `timeout-for-allocate-resource` が切れた                                |
| "not accepting new acquire requests"（503）   | サーバが保守のため受付を止めている。再開か期限まで Action は待つ                           |
| "is STALE on the server"                      | heartbeat が 60 秒途絶えた。管理者が確かめて lease を解放する必要がある                    |
| 警告 "was not released because the job ..."   | 保持中にステップが失敗した、またはキャンセルされた。lease は STALE になる（上記）          |
| `token` が空                                  | fork からのプルリクエストには secrets が渡されない                                         |

## セキュリティ

- token はログでマスクされ、ディスクには書かれず、heartbeat プロセスにはコマンドライン引数ではなく環境変数で渡されます。
- `http://` の URL も動きますが、警告を出します。Basic 認証で token が平文で流れるためです。
- リダイレクトには従いません。認証情報が別の URL に送られることはありません。
- 自己署名証明書には `NODE_EXTRA_CA_CERTS` を設定してください。証明書の検証を切るオプションはありません。
- Action はタグではなくコミット SHA で固定してください。

## 仕組み

ロックのステップは要求をキューに入れ、許可されるまで 3 秒ごとにポーリングします。許可されたら、ステップより長く
生きる heartbeat プロセス（10 秒ごとに heartbeat）を起動し、環境変数を書き出して終わります。release ステップは、
lease が STALE でないことを確かめてから release を送り（heartbeat を続けたまま約 60 秒まで再送）、
heartbeat プロセスを止めます。ジョブの終わりに post ステップは、まだ保持しているロックがあれば、ジョブが成功していれば
同じ手順で解放し、そうでなければ heartbeat プロセスを止めるだけにします。ジョブの状態は、既定値が `${{ job.status }}` の
内部用の入力 `job-status` から読みます（ランナーは post ステップのためにこれを評価し直します）。post ステップは、
引き渡し前の要求の取り下げもします。

- [docs/design.ja.md](docs/design.ja.md): 設計とその理由
- [docs/testing.ja.md](docs/testing.ja.md): 単体・結合・ランナー挙動・E2E のテストと結果
- [CHANGELOG.md](CHANGELOG.md)（英語）

## 開発

```sh
npm ci
npm run lint && npm run typecheck
npm test                 # 単体テスト
npm run package          # dist/ をバンドル（コミットする）
npm run test:integration # 偽サーバを相手に main -> デーモン -> release -> post
```

E2E テストには専用の Jenkins が要ります。[e2e/server/README.ja.md](e2e/server/README.ja.md) を見てください。

## ライセンス

[MIT](LICENSE)。`dist/` のバンドルには他者のパッケージ（すべて MIT License）が含まれ、その著作権表示とライセンス文は
[dist/licenses.txt](dist/licenses.txt) にあります。このファイルは `npm run package` が作り直します。
許可した寛容なライセンス（MIT、ISC、BSD、Apache-2.0）以外のパッケージが混ざると、ビルドが失敗します。
