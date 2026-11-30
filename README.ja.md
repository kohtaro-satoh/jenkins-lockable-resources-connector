# jenkins-lockable-resources-connector

[English](README.md) | 日本語

_この文書は [README.md](README.md) の日本語版です。万が一内容が食い違う場合は英語版を優先します。_

この Action は、ネットワーク上で管理されたリソース (同時アクセスが出来ない計器や電子デバイスもしくは同時利用数に上限が定められているライセンスなど) を、本 Action を使う他の run との間で排他・占有利用 する仕組みを提供します。

本 Action で排他・占有したいリソースは Jenkins コントローラの [lockable-resources プラグイン](https://plugins.jenkins.io/lockable-resources/) で定義・管理されている必要があります。

本 Action の排他・占有要求は Jenkins [lockable-resources](https://plugins.jenkins.io/lockable-resources/) の Remote Server 機能向けに発行され、 Jenkins pipeline の `lock()` ステップの要求と **同じキュー** に積まれ、同等・同格の規則 (label、 priority、 quantity) の元でリソースを取得することが出来ます。

_**現在、本 Action はプレリリース (0.x) 版です。 v1.0 までは入力や挙動が変わることがあります。**_

## 必要なもの

- Jenkins コントローラ (リソースを管理し、本 Action の排他・占有要求 REST を受け付けて処理をするサーバー)
  - Jenkins で動作している lockable-resources は **1560.va_b_cd589f23eb_** 以上 (`group` 入力を使うなら 1588 以上)
- Jenkins にネットワークが到達可能なランナー（Jenkins が社内サーバーであるなら self-hosted runner が必要かもしれません）

### Jenkins 側の準備

[プラグイン README](https://plugins.jenkins.io/lockable-resources/) の [On the server (the controller that owns the resource)
](https://plugins.jenkins.io/lockable-resources/#plugin-content-on-the-server-the-controller-that-owns-the-resource) を参照ください。

1. remote API を有効にし、**expose label** を設定します。GitHub Actions からロックさせたいリソースにそのラベルを付加します。
2. 専用ユーザーを作り、**Overall/Read** と **Lockable Resources/RemoteUse** 権限だけを与えます。
3. そのユーザーの **API トークン** を作り本 Action で認証に使います。パスワードでは動きません (CSRF crumb の検査で拒否されます)。

## 使い方

### 「占有要求・確保 ～ 使用 ～ 解放」までの簡単なサンプル

```yaml
jobs:
  flash:
    runs-on: [self-hosted, lab]
    env:
      LOCKABLE_RESOURCES_SERVER_URL: ${{ vars.LOCKABLE_RESOURCES_SERVER_URL }}
      LOCKABLE_RESOURCES_USERNAME: ${{ vars.LOCKABLE_RESOURCES_USERNAME }}
    steps:
      # 各種規則を添えてリソースを要求します (取得できるまでブロックします)
      - uses: kohtaro-satoh/jenkins-lockable-resources-connector@<commit-sha>
        id: lock
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          label: plc
          quantity: 1
          variable: PLC
          timeout-for-allocate-resource: 30

      # ロックできたリソースを使うことが出来ます ("0" は 0 開始の添え字です (quantity 分だけ))
      - run: ./flash.sh "$PLC0"

      # 利用後のリソースは返却してください
      - uses: kohtaro-satoh/jenkins-lockable-resources-connector/release@<commit-sha>
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          lock-id: ${{ steps.lock.outputs.lock-id }}

      # このスクリプトでは返却済みリソースを使用できません
      - run: ./report.sh
```

リソースサーバ (Jenkins コントローラ) の URL とユーザー名は、 GitHub 組織またはリポジトリの **Variables** に置き、 Action からは環境変数経由で読ませることでワークフローごとに接続先を書かずに済みます。

token は `token` 入力からのみ読みます。
他のステップ（他の Action も含む）から参照されないように、ジョブの `env:` には置かないでください。

### リソース占有が解放されるタイミング

本 Action は明示的 `release` 呼び出し以外に、ジョブが正常終了した時には post ステップでの暗黙のリソース開放 (`release` 呼び出し) も行います。

| ジョブで起きたこと                                           | 保持中のリソース                                                                                                                                 |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| release ステップが走った                                     | そこで解放されます。後続のステップはリソースを使用できません                                                                                     |
| release ステップが無い (または未実行な) ままジョブが成功した | ジョブの終わりで Action の post ステップが解放します                                                                                             |
| リソース占有中にステップが失敗したもしくはキャンセルされた   | **解放しません** 本 Action から Jenkins サーバー宛の heartbeat が止まり、約 60 秒後に Jenkins で当該リソースが **STALE** 状態に遷移します (下記) |

なお、失敗ジョブの post ステップでは解放 (`release` 実行) せずに heartbeat だけを止めます。
失敗したジョブがリソース実体をどんな状態で残したかは誰にも分からないので、失敗ジョブはリソースを開放せずに `heartbeat` を停止し Jenkins サーバー側でリソースが `STALE` に遷移するように仕向けます。 **`STALE` なリソースの健全性はリソースの管理者が確かめるものとします** (Jenkins Lockable Resources Remote 機能の Failover ポリシー)。
管理者がリソース実体を確かめて (必要であれば物理的に復旧作業を実施し) Jenkins の画面を操作するまで、Jenkins リソース管理サーバーはリソースを開放 (`FREE` 状態に) しません。
本 Action は警告とジョブサマリーに、その占有状態を残します。

本 Action が post ステップでのリソース開放を実行するかどうかの判断に使うのは、post ステップに到達した時点でのジョブの状態です。

- `continue-on-error: true` が記録されている場合、ジョブは失敗とはみなされないので、 post でのリソース解放は抑制されません
- リソース占有中に発生したそれ以外の失敗は、**リソースに関連するかしないかにかかわらず post ステップでのリソース解放を抑制**します。
  - ジョブ内でリソースが利用済み (不要) となったら直ちに明示的なリソース開放 (`release` ステップ実行) を推奨します
  - リソースはいったん解放されてしまえば、それ以降のジョブのエラーに巻き込まれて `STALE` に陥ることが無くなるからです
- ジョブで複数のリソースが占有された場合、それぞれのリソース開放 post ステップは占有順とは逆順に実行されます。
  - どれかの解放が失敗 (リソース使用中にエラーが発生した場合や `release` がサーバに届かなかった場合など) すると、その後に走る post ステップはジョブが失敗したとみなして自分のリソースも `release` を発行せずに `STALE` に遷移させようとします。
  - もちろん先述の「使用直後 `release` ステップ実行」で回避できる場合があります。

現状の Jenkins pipeline の `lock()` では、ジョブが失敗してもブロックの終わりでリソースは解放されます。
本 Action もこれと同じ挙動にしたいときは、 `release` ステップに `if: always()` を付けてください。この方法は、「失敗のあとにリソースを確かめる必要がない場合に限り」使用するべきです。

(ジョブの実行中に `heartbeat` が 60 秒途絶えた場合など) すでに Jenkins サーバー側で `STALE` になってしまったリソースへの `release` ステップも post ステップでの暗黙 `release` も失敗扱いとなります。

Jenkins サーバーのリソース要求キューで待っている間にジョブが失敗・キャンセルされた場合は、本 Action はリソース要求を取り下げます。

### ロック (リソースの要求から解放までの区間・期間) は短く持つ

リソースは他のワークフローや Jenkins Pipeline と共有しています。あるジョブがリソースを占有し使用している間は、他のワークフローや Jenkins Pipeline からの要求はキューに積まれ待たされます。
リソースロックを取得し使用するジョブは、リソース占有を本当に使う処理区間だけにして、占有時間をなるべく短くするのが効率の良い設計です。

- **ほかの処理は別のジョブにする。** ビルド、単体テスト、パッケージ作成は前のジョブ（`needs:`）で済ませ、結果を artifact で授受します。レポート、アップロード、通知は後のジョブか、release ステップの後に置きます。
- **遅く取る。** checkout、ツールの準備、ダウンロードはロックのステップより前に置きます。
- **早く放す。** リソースを使う最後のステップの直後に release ステップを置きます。その後のステップはロックを持たず、
  そこで失敗してもリソースは `STALE` になりません。
- **待ち時間に上限を付ける。** 待ち時間には `timeout-for-allocate-resource` を付けます。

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
      - run: ./test-on-device.sh "$PLC0"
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

リソースが使用中の場合、ステップはリソースを確保せずに `acquired=false` で成功します。
この際の lock ID にはリソースが紐づいていないので、 `release` ステップはその lock ID を受け取っても何もせずに成功し、 post ステップでの暗黙 `release` も何もしません。

### 複数のロック

リソース毎に別のステップで Action を呼び、ステップの `id` で区別します。リソース解放は順次 `release` ステップで行います。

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

複数のリソースを1回の要求でまとめて取りたいときは `extra` を使うことが出来ます。

## 入力

既定値と選択肢は lockable-resources 1611.vd91dca_329d61 時点のものです。
選択肢の値は大文字・小文字を区別しません（`random` でも可）。

| 入力                            | 既定値                                | 説明                                                                                                                                                                                                                                                                                |
| ------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **接続**                        |                                       |                                                                                                                                                                                                                                                                                     |
| `server-url`                    | `$LOCKABLE_RESOURCES_SERVER_URL`      | Jenkins のルート URL。コンテキストパスまで含めます (例: `https://ci.example.com/jenkins`)                                                                                                                                                                                           |
| `username`                      | `$LOCKABLE_RESOURCES_USERNAME`        | **Overall/Read** と **Lockable Resources/RemoteUse** の権限を持つ Jenkins ユーザー                                                                                                                                                                                                  |
| `token`                         | (必須)                                | そのユーザーの API token (パスワードは不可)。secret から渡してください。環境変数からは読みません。                                                                                                                                                                                  |
| **ロックする対象**              |                                       | `resource`・`label`・`group` のどれかを指定します (`extra` にすべて書いても可)                                                                                                                                                                                                      |
| `resource`                      |                                       | ロックするリソースの名前。Jenkins の _Lockable Resources_ ページにある名前です。リソースが存在し、公開ラベル (expose label) が付いている必要があります。パイプラインの `lock()` と違い、無いリソースは作られません。`label` とは併用できません                                      |
| `label`                         |                                       | 名前ではなくラベルでリソースを選びます。`gpu && linux` や `board-a \|\| board-b` のようなラベル式も使えます。対象は公開ラベルの付いたリソースだけです。いくつ取るかは `quantity` で指定します。`resource` とは併用できません                                                        |
| `quantity`                      | `0`                                   | `label` (または `group`) に合うリソースのうち、いくつロックするか。`0` は合うものを**すべて**ロックするので、全部が空くまで待ちます。プールから空いているものを 1 つ取るなら `1` にします                                                                                           |
| `group`                         | `common`                              | このリソースグループの中からだけ選びます (lockable-resources 1588 以降)。`resource` と `label` はグループの中で照合され、ほかのグループには広げません。`group` だけ ()`resource` も `label` も無し) を指定するとグループ全体が対象になり、`quantity` はグループのメンバーを数えます |
| `extra`                         |                                       | 同じ要求でまとめてロックする追加のリソース。全部取れるか、何も取らないかのどちらかです。YAML (または JSON) のリストで、各要素に `resource` か `label` と、必要なら `quantity`・`group` を書きます (`group` の無い要素はメインの `group` を使います)。下の例を参照                   |
| `resource-select-strategy`      | `SEQUENTIAL`                          | 必要な数より多く合うとき、空いているリソースのどれを取るか。`SEQUENTIAL`: Jenkins のリソース一覧の順。`RANDOM`: ランダムな順                                                                                                                                                        |
| **キューでの待ち方**            |                                       |                                                                                                                                                                                                                                                                                     |
| `priority`                      | `0`                                   | 同じリソースを待つ要求の間の順番。数の大きいものから先に渡し、同じ数なら来た順です。負の数は既定の `0` より後になります。`inverse-precedence` とは併用できません                                                                                                                    |
| `inverse-precedence`            | `false`                               | `true`: 列に割り込みます。`true` の要求はほかの要求より先に渡され、`true` 同士では新しいものが先です。`priority` とは併用できません                                                                                                                                                 |
| `skip-if-locked`                | `false`                               | `true`: 待ちません。すぐにロックできなければ何もロックせず、出力 `acquired` を `false` にしてステップは成功します。後続のステップで確かめてください: `if: steps.<id>.outputs.acquired == 'true'`                                                                                    |
| `timeout-for-allocate-resource` | `0`                                   | この時間 (単位は `timeout-unit`) 待ってもロックできなければ諦め、ステップは `LOCK_WAIT_TIMEOUT` で失敗します。`0` は無期限に待ちます                                                                                                                                                |
| `timeout-unit`                  | `MINUTES`                             | `timeout-for-allocate-resource` の単位: `SECONDS`、`MINUTES`、`HOURS`。Java の `TimeUnit` のほかの名前 (`DAYS`、`MILLISECONDS` など) も使えますが、プラグインの文書にあるのはこの 3 つだけです                                                                                      |
| **ロック中**                    |                                       |                                                                                                                                                                                                                                                                                     |
| `variable`                      |                                       | 後続のステップに渡す環境変数の名前。この変数にはロックしたリソースの名前がカンマ区切りで入り、`<variable>0`、`<variable>1`、… にはそれぞれの名前とプロパティが入ります ([出力と環境変数](#出力と環境変数))。`GITHUB_` や `RUNNER_` で始まる名前は使えません                         |
| `reason`                        | `<workflow> #<run> (<job>) <run URL>` | ロック中、Jenkins の _Lockable Resources_ ページに表示されます。リソースがなぜ使用中か、ほかの人に分かるようにするためのものです                                                                                                                                                    |
| `client-id`                     | `github-actions:<owner>/<repo>`       | Jenkins のページでロックの横に表示され、どのクライアントが持っているかを示します                                                                                                                                                                                                    |

release ステップ (`/release`) は `lock-id` と、同じ `server-url`・`username`・`token` を取ります。

リソース確保要求のステップには内部用の入力 `job-status` が定義されています。ジョブが成功したかを post ステップに伝えるためのもので、workflow での変更は禁止します

Action が確かめるのは型と書式だけです。組み合わせが妥当か (`resource` と `label` の併用、`priority` と `inverse-precedence` の併用、対象なし) はサーバが判断し、ローカルの `lock()` と同じ文言で答えます。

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

`variable: PLC` とすると、後続ステップでは Jenkins の `lock()` ブロックと同じく、`PLC`、`PLC0`、`PLC0_<プロパティ名>`、`PLC_<プロパティ名>` (1 つ目のリソースのプロパティ)... を環境変数として受け取ります。

Action はプロパティの値を表示しません。ただし runner は、`GITHUB_ENV` で設定された変数を後続の各ステップのログの見出しに、値ごと一覧表示します。マスクはされないので、秘密をリソースのプロパティに入れないでください。

## 制限

- ロックは job (`jobs:` の下の 1 項目) 単位で有効です。
  - 遅くとも job の終わりでロックは終わります。job が成功していれば解放し、失敗・キャンセルなら `STALE` のまま残します。
  - ロックしたリソースを続けて占有して使うステップは 1 つの job にまとめ、ほかの処理は入れないでください
    （[ロックは短く持つ](#ロックは短く持つ)）。
- `lock()` の引数のうち、remote API が受け付けないものには対応する入力がありません: `serverId`、`shareId`、1611 で増えた `candidates`・`onReleaseDelay`・`onCancelDelay`。

## うまくいかないとき

| 失敗                                          | よくある原因                                                                                 |
| --------------------------------------------- | -------------------------------------------------------------------------------------------- |
| HTTP 401                                      | ユーザー名か token を間違えている、もしくは API トークンではなくパスワードを使っている       |
| HTTP 403                                      | ユーザーに Overall/Read か Lockable Resources/RemoteUse 権限が無い、または remote API が無効 |
| HTTP 404 `UNKNOWN_RESOURCE` / `UNKNOWN_LABEL` | リソースやラベルが存在しない、または expose label が付いていない                             |
| エラーコードの無い HTTP 404                   | `server-url` の誤り (`/jenkins` などのコンテキストパスを確かめる)、またはプラグインが古い    |
| "The server redirected"                       | `server-url` が最終的な URL ではない (例: `http://` が `https://` に転送されている)          |
| `LOCK_WAIT_TIMEOUT`                           | リソースが空く前に `timeout-for-allocate-resource` が切れた                                  |
| "not accepting new acquire requests" (503)    | サーバが保守のため受付を止めている。再開か期限まで Action は待つ                             |
| "is STALE on the server"                      | heartbeat が 60 秒途絶えた。管理者が確かめて lease を解放する必要がある                      |
| 警告 "was not released because the job ..."   | 保持中にステップが失敗した、またはキャンセルされた。lease は `STALE` になる (上記)           |
| `token` が空                                  | fork からのプルリクエストには secrets が渡されない                                           |

## セキュリティ

- token はログでマスクされ、ディスクには書かれず、`heartbeat` プロセスにはコマンドライン引数ではなく環境変数で渡されます
- `http://` の URL でも動作しますが、Basic 認証で token が平文で流れるため警告が出ます
- リダイレクトには従いません。認証情報が別の URL に送られることはありません
- 自己署名証明書には `NODE_EXTRA_CA_CERTS` を設定してください。証明書の検証を切るオプションはありません
- Action はタグではなくコミット SHA で固定してください

## 仕組み

ロックのステップは要求をキューに入れ、占有確保できるまで 3 秒ごとにポーリングします。
確保出来たら、 heartbeat バックグラウンドプロセス (10 秒ごとに heartbeat) を起動し、環境変数を書き出して終わります。
release ステップは、リソースが `STALE` でないことを確かめてから `release` を送り（heartbeat を続けたまま約 60 秒まで再送）、 heartbeat プロセスを止めます。
ジョブの終わりに post ステップは (まだ保持しているロックがあり かつ ジョブが成功していれば) 暗黙の release を実行、そうでない場合は heartbeat プロセスを止めるだけにします。
ジョブの状態は、既定値が `${{ job.status }}` の内部用の入力 `job-status` から読みます (ランナーは post ステップのためにこれを評価し直します)。
post ステップは、まだリソース確保されていないキューに積まれた要求も取り下げます。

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

E2E テストには専用の Jenkins が要ります。[e2e/server/README.ja.md](e2e/server/README.ja.md) を参照ください

## ライセンス

[MIT](LICENSE)。`dist/` のバンドルには他者のパッケージ (すべて MIT License) が含まれ、その著作権表示とライセンス文は [dist/licenses.txt](dist/licenses.txt) にあります。
このファイルは `npm run package` が作り直します。
許可した寛容なライセンス (MIT、ISC、BSD、Apache-2.0) 以外のパッケージが混ざると、ビルドが失敗します。
