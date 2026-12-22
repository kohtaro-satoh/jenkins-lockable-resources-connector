# jenkins-lockable-resources-connector

[English](README.md) | 日本語

_この文書は [README.md](README.md) の日本語版です。万が一内容が食い違う場合はこの日本語版を優先します。_

この Action は、ネットワーク上で管理されたリソース (同時アクセスができない計器や電子デバイスもしくは同時利用数に上限が定められているライセンスなど) を、本 Action を使う他のジョブや Jenkins Pipeline との間で排他・占有利用する仕組みを提供します。

本 Action で排他・占有したいリソースは Jenkins コントローラーの [lockable-resources プラグイン](https://plugins.jenkins.io/lockable-resources/) で定義・管理されている必要があります。

本 Action の占有要求は Jenkins [lockable-resources](https://plugins.jenkins.io/lockable-resources/) の Remote Server 機能向けに発行され、Jenkins Pipeline の `lock()` ステップの要求と **同じキュー** に積まれ、同等・同格の規則 (label、priority、quantity) のもとでリソースを占有することができます。

## 必要なもの

- Jenkins コントローラー (リソースを管理し、本 Action の占有要求・解放要求 (REST) を受け付けて処理をするサーバー)
  - Jenkins で動作している lockable-resources は **1560.va_b_cd589f23eb_** 以上 (`group` 入力パラメーターを使うなら 1588 以上、変更のステップ (`/update`) を使うなら [#1154](https://github.com/jenkinsci/lockable-resources-plugin/pull/1154) を取り込んだ版以上 (未リリース))
- Jenkins にネットワークが到達可能なランナー (Jenkins が社内サーバーであるならセルフホステッド ランナー (self-hosted runner) が必要かもしれません)

### Jenkins 側の準備

[lockable-resources-plugin README](https://plugins.jenkins.io/lockable-resources/) の [On the server (the controller that owns the resource)
](https://plugins.jenkins.io/lockable-resources/#plugin-content-on-the-server-the-controller-that-owns-the-resource) を参照ください。

1. remote API を有効にし、**expose label** を設定します。GitHub Actions からロックさせたいリソースにそのラベルを付加します。
2. 専用ユーザーを作り、**Overall/Read** と **Lockable Resources/RemoteUse** 権限だけを与えます。変更のステップ (`/update`) で占有中のリソースを変更するなら、変更に応じた権限も与えます (例えば無効化には **Lockable Resources/Disable**。[占有中のリソースを変更する](#占有中のリソースを変更する-update) を参照)。
3. そのユーザーの **API トークン** を作り本 Action で認証に使います。パスワードでは動きません (CSRF crumb の検査で拒否されます)。

## 使い方

### 「占有要求 ～ 使用 ～ 解放」までの簡単なサンプル

```yaml
jobs:
  flash:
    runs-on: [self-hosted, lab]
    env:
      LOCKABLE_RESOURCES_SERVER_URL: ${{ vars.LOCKABLE_RESOURCES_SERVER_URL }}
      LOCKABLE_RESOURCES_USERNAME: ${{ vars.LOCKABLE_RESOURCES_USERNAME }}
    steps:
      # 各種規則を添えてリソースの占有要求を出します (占有できるまでブロックします)
      - uses: kohtaro-satoh/jenkins-lockable-resources-connector@v1
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          label: plc
          quantity: 1
          variable: PLC
          timeout-for-allocate-resource: 30

      # 占有できたリソースを使うことができます ("0" は 0 開始の添え字です (quantity 分だけ))
      - run: ./flash.sh "$PLC0"

      # ジョブの終わりに、本 Action の post ステップがリソースを解放します
```

リソースサーバー (Jenkins コントローラー) の URL とユーザー名は、GitHub 組織またはリポジトリの **Variables** に置き、本 Action からは環境変数経由で読ませることで接続先の値を各ワークフローに直接書かずに済みます。

token は `token` 入力パラメーターからのみ読みます。
他のステップ (他の Action も含む) から参照されないように、ジョブの `env:` には置かないでください。

### 占有したリソースが解放されるタイミング

本 Action は、ジョブの終わりに post ステップで、占有しているリソースを暗黙的に解放します。
ジョブが成功しても、失敗・キャンセルされても同じです。Jenkins Pipeline の `lock()` がブロックの終わりで (ブロックが成功しても失敗しても) リソースを解放するのと同じ挙動です。

| ジョブで起きたこと                                                                                                                         | 占有中のリソース                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ジョブが終わった (成功・失敗・キャンセルのいずれでも)                                                                                      | ジョブの終わりで本 Action の post ステップが解放します                                                                                                               |
| 解放要求に Jenkins サーバーから応答が無かった、またはエラー応答が返った (ランナーとサーバーの間の通信が途絶えたままジョブが終わった、など) | **解放されていない可能性があります**。heartbeat も止まるため、解放されていなければ約 60 秒後に Jenkins でそのリソースは「**状態不明** (`STALE`)」に遷移します (後述) |

本 Action はリソースを占有している間、10 秒ごとに Jenkins サーバーへ heartbeat を送ります。
heartbeat が 60 秒途絶えると、Jenkins サーバーはそのリソースを「**状態不明**」とします。「**状態不明**」となっているリソースは自動では解放されず、後続の占有要求にて占有されることはありません。

- 一時的なネットワーク不調などで heartbeat が途絶えただけなら、その後に届いた解放要求で占有中のリソースは正常に解放されます。lock ID を知っているのはリソースを占有したクライアントだけなので、Jenkins サーバーはその解放要求を正常な要求として受け付けます。
- heartbeat 同様、解放要求についても Jenkins サーバーに届かないままジョブが終わった場合 (ランナーが消えた、通信が戻らなかった、など) は、占有中のリソースは「**状態不明**」のまま残留します。
  - 管理者がリソース本体を確認し (必要であれば物理的に復旧作業を実施し) Jenkins の画面から解放操作をするまで、Jenkins サーバーはリソースを「**解放状態** (`FREE`)」にはしません。
- 解放要求に応答が無かった、またはエラー応答が返ったとき、本 Action は警告とジョブサマリーにその旨を残すだけで、ステップやジョブを失敗にはしません (ワークフロー側では対処できないため)。

占有要求が Jenkins サーバーのキューで待たされている間にジョブが失敗・キャンセルされた場合は、本 Action は占有要求を取り下げます。

ジョブの終わりを待たずに解放する方法は [占有 (リソースを占有してから解放するまでの区間・期間) は短くする](#占有-リソースを占有してから解放するまでの区間期間-は短くする) を参照ください。

### 占有要求をブロックせずにいわゆる try 型で実行する (skip-if-locked)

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

`skip-if-locked: true` を指定することで、ステップは他のジョブもしくは Jenkins Pipeline が占有しているリソースの解放待ちブロックをせず、占有できなかったときは占有要求を諦めて即時成功終了します。
リソースが占有できたかどうかは出力パラメーター `acquired` で確認できます。
リソースを占有していないジョブの post ステップは解放要求を送りません。

### 複数の占有要求

リソースごとに別のステップで本 Action を呼び、複数のリソースを占有することができます。リソースはステップの `id` で区別できます。
どのリソースもジョブの終わりの post ステップが解放します。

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

`extra` 入力パラメーターを使って 1 回の占有要求で複数のリソースを占有することもできます。

### 占有 (リソースを占有してから解放するまでの区間・期間) は短くする

リソースは他のジョブや Jenkins Pipeline と共有しています。あるジョブがリソースを占有し使用している間は、その占有中のリソースに対する他のジョブや Jenkins Pipeline からの要求は Jenkins サーバーのキューに積まれ待たされます。
リソースを使用したいワークフローは、本当にリソースが必要な最小限の処理区間だけでリソースを占有し占有期間をなるべく短くするべきです。
この思想がシステム全体としては効率の良い設計となります。

- (リソースを使用しない) **他の処理は別のジョブにする。** ビルド、単体テスト、パッケージ作成は前のジョブ (`needs:`) で済ませ、結果を artifact で授受します。レポート、アップロード、通知は後のジョブか、解放のステップの後に置きます。
- **占有要求は遅く出す。** checkout、ツールの準備、ダウンロードは占有要求のステップより前に置きます。
- **早く解放する。** リソースを最後に使ったステップの直後に解放のステップ (`/release`) を置くことで、その後のステップではリソースを占有しないため他のジョブや Jenkins Pipeline での待ち時間を短縮できるかもしれません。

```yaml
jobs:
  # リソースが不要な前段処理は占有要求の前に済ませてしまう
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
      - uses: actions/checkout@v7 # 占有要求の前
      - uses: actions/download-artifact@v8
        with:
          name: firmware

      # リソースは必要になった時点で占有要求する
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

      # (ここで解放しなくとも flash ジョブの post ステップで解放されるけど)
      # リソースが不要になったら即時解放がおすすめ
      - uses: kohtaro-satoh/jenkins-lockable-resources-connector/release@v1
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          lock-id: ${{ steps.lock.outputs.lock-id }}

      # リソースが不要な後段処理はリソース解放後に行う
      - uses: actions/upload-artifact@v7
        with:
          name: device-logs
          path: logs/
```

#### 明示的解放のステップ (`/release`)

ジョブ内でリソースが利用済み (不要) となったら、直ちに解放のステップで明示的にリソースを解放することを推奨します。
ジョブの終わりを待たずに解放することで、他のジョブや Jenkins Pipeline を待たせる時間が短くなります。

- 占有要求のステップと解放のステップには同じ版 (例: どちらも `@v1`) を指定してください。解放のステップは、占有要求のステップがランナーに残した情報を読みます。
- 解放のステップには、占有要求のステップの出力パラメーター `lock-id` を渡します。解放のステップより後のステップでは、そのリソースを使用できません。
- 解放のステップの解放要求に応答が無かった、またはエラー応答が返った場合は、post ステップがジョブの終わりにもう一度暗黙的解放要求を試行します。
- 複数リソースの解放は、それぞれの占有要求で受け取った `lock-id` を使って個別に解放します。
- skip-if-locked 占有要求でかつリソースが占有できなかったときの lock ID にはリソースが紐づいていないので、解放のステップはその lock ID を受け取っても何もしません (エラーにならず成功します)。

### 占有中のリソースを変更する (`/update`)

変更のステップ (`/update`) は、占有中のリソースを Jenkins Pipeline の `updateLock` と同じオプションで変更します。
よくある使い方は、壊れていると分かったリソースを解放前に無効化して、誰も確かめていないリソースを次のジョブや Jenkins Pipeline が占有しないようにすることです。

```yaml
- uses: kohtaro-satoh/jenkins-lockable-resources-connector@v1
  id: lock
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    label: plc
    quantity: 1
    variable: PLC
- run: ./test-on-device.sh "$PLC0"

# テストが失敗したら、そのリソースを無効化する (post ステップの解放より先に動きます)
- if: failure()
  uses: kohtaro-satoh/jenkins-lockable-resources-connector/update@v1
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    lock-id: ${{ steps.lock.outputs.lock-id }}
    resource: ${{ env.PLC0 }}
    disabled-cause: Tests failed in ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}
```

- 変更できるのは、その lock ID で占有中のリソースだけです。占有していないリソースを指定すると失敗します。リソースを新しく作ることもありません。
- 変更のステップは、解放のステップより前に置きます。解放の後の変更要求は失敗します。`if: failure()` のステップは post ステップより先に動くので、上の例ではジョブの終わりの解放より前に無効化されます。
- 無効化したリソースは解放後も無効のままで、どの占有要求にも渡されません (無効化した時点でキューで待っていた要求にも渡されません)。Jenkins の _Lockable Resources_ ページの Enable ボタンで有効に戻すまで、この状態が続きます。Jenkins のページには、原因が `[remote: <client-id>] <disabled-cause>` と表示されます。
- Jenkins サーバーは、RemoteUse に加えて、変更の内容に応じた権限を確かめます。無効化・有効化 (`disabled-cause`・`enable`) は **Disable**、ラベル (`set-labels`・`add-labels`・`remove-labels`) と `create-resource`・`delete-resource` は **Configure**、`set-note` は **Reserve** です。権限が足りなければ何も変更せずに失敗します。
- 変更要求にエラー応答が返ったら、ステップは失敗します (Jenkins Pipeline の `updateLock` と同じ)。応答が無いか一時的なエラー応答なら、解放要求と同じく約 60 秒まで再送します。
- 本 Action は、オプションの組み合わせや権限を確かめずに Jenkins サーバーへ送ります。判断は Jenkins サーバーが行い、Jenkins Pipeline の `updateLock` と同じメッセージを返してきます。

## 入力パラメーター

本 Action の入力パラメーターの既定値と選択肢は lockable-resources 1611.vd91dca_329d61 時点のものです。
選択肢の値は大文字・小文字を区別しません (例えば `RANDOM` / `random` / `Random` いずれでも可)。

| 入力パラメーター                | 既定値                                | 説明                                                                                                                                                                                                                                                                              |
| ------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **接続**                        |                                       |                                                                                                                                                                                                                                                                                   |
| `server-url`                    | `$LOCKABLE_RESOURCES_SERVER_URL`      | Jenkins のルート URL。コンテキストパスまで含めます (例: `https://ci.example.com/jenkins`)                                                                                                                                                                                         |
| `username`                      | `$LOCKABLE_RESOURCES_USERNAME`        | **Overall/Read** と **Lockable Resources/RemoteUse** の権限を持つ Jenkins ユーザー                                                                                                                                                                                                |
| `token`                         | (必須)                                | そのユーザーの API トークン (パスワードは不可)。secrets から渡してください。環境変数からは読みません                                                                                                                                                                              |
| **占有する対象**                |                                       | `resource`・`label`・`group` のどれかを指定します (`extra` にすべて書いても可)                                                                                                                                                                                                    |
| `resource`                      |                                       | 占有するリソースの名前。Jenkins の _Lockable Resources_ ページにある名前です。リソースが存在し、公開ラベル (expose label) が付いている必要があります。Jenkins Pipeline の `lock()` と違い、無いリソースは作られません。`label` とは併用できません                                 |
| `label`                         |                                       | 名前ではなくラベルでリソースを選びます。`gpu && linux` や `board-a \|\| board-b` のようなラベル式も使えます。対象は公開ラベルの付いたリソースだけです。いくつ占有するかは `quantity` で指定します。`resource` とは併用できません                                                  |
| `quantity`                      | `0`                                   | `label` (または `group`) に合うリソースのうち、いくつ占有するか。`0` は合うものを**すべて**占有するので、全部が空くまで待ちます。プールから空いているものを 1 つ占有するなら `1` にします                                                                                         |
| `group`                         | `common`                              | このリソースグループの中からだけ選びます (lockable-resources 1588 以降)。`resource` と `label` はグループの中で照合され、他のグループには広げません。`group` だけ (`resource` も `label` も無し) を指定するとグループ全体が対象になり、`quantity` はグループのメンバーを数えます  |
| `extra`                         |                                       | 同じ占有要求でまとめて占有する追加のリソース。全部占有できるか、何も占有しないかのどちらかです。YAML (または JSON) のリストで、各要素に `resource` か `label` と、必要なら `quantity`・`group` を書きます (`group` の無い要素はメインの `group` を使います)。下の例を参照         |
| `resource-select-strategy`      | `SEQUENTIAL`                          | 必要な数より多く合うとき、空いているリソースのどれを占有するか。`SEQUENTIAL`: Jenkins のリソース一覧の順。`RANDOM`: ランダムな順                                                                                                                                                  |
| **キューでの待ち方**            |                                       |                                                                                                                                                                                                                                                                                   |
| `priority`                      | `0`                                   | 同じリソースを待つ要求の間の順番。数の大きいものから先に渡し、同じ数なら来た順です。負の数は既定の `0` より後になります。`inverse-precedence` とは併用できません                                                                                                                  |
| `inverse-precedence`            | `false`                               | `true`: 列に割り込みます。`true` の占有要求は他の要求より先に渡され、`true` 同士では新しいものが先です。`priority` とは併用できません                                                                                                                                             |
| `skip-if-locked`                | `false`                               | `true`: 待ちません。すぐに占有できなければ何も占有せず、出力パラメーター `acquired` を `false` にしてステップは成功します。後続のステップで確かめてください: `if: steps.<id>.outputs.acquired == 'true'`                                                                          |
| `timeout-for-allocate-resource` | `0`                                   | この時間 (単位は `timeout-unit`) 待っても占有できなければ諦め、ステップは `LOCK_WAIT_TIMEOUT` で失敗します。`0` は無期限に待ちます                                                                                                                                                |
| `timeout-unit`                  | `MINUTES`                             | `timeout-for-allocate-resource` の単位: `SECONDS`、`MINUTES`、`HOURS`。Java の `TimeUnit` の他の名前 (`DAYS`、`MILLISECONDS` など) も使えますが、プラグインの文書にあるのはこの 3 つだけです                                                                                      |
| **占有中**                      |                                       |                                                                                                                                                                                                                                                                                   |
| `variable`                      |                                       | 後続のステップに渡す環境変数の名前。この変数には占有したリソースの名前がカンマ区切りで入り、`<variable>0`、`<variable>1`、… にはそれぞれの名前とプロパティが入ります ([出力パラメーターと環境変数](#出力パラメーターと環境変数))。`GITHUB_` や `RUNNER_` で始まる名前は使えません |
| `reason`                        | `<workflow> #<run> (<job>) <run URL>` | 占有中、Jenkins の _Lockable Resources_ ページに表示されます。リソースがなぜ使用中か、他の人に分かるようにするためのものです                                                                                                                                                      |
| `client-id`                     | `github-actions:<owner>/<repo>`       | Jenkins のページで占有中のリソースの横に表示され、どのクライアントが占有しているかを示します                                                                                                                                                                                      |

※ Jenkins Pipeline の `lock()` の引数のうち、上記以外のもの (`serverId`、`shareId`、1611 で増えた `candidates`・`onReleaseDelay`・`onCancelDelay`、1641 で増えた `access`) には非対応です。

解放のステップ (`/release`) の入力パラメーターは `lock-id` と、同じ `server-url`・`username`・`token` です。

変更のステップ (`/update`) の入力パラメーターは次のとおりです。括弧内は Jenkins Pipeline の `updateLock` の引数です。

| 入力パラメーター                  | 既定値  | 説明                                                                                             |
| --------------------------------- | ------- | ------------------------------------------------------------------------------------------------ |
| `lock-id`                         | (必須)  | 占有要求のステップの出力パラメーター `lock-id`                                                   |
| `resource`                        | (必須)  | 変更するリソースの名前 (`resource`)。その lock ID で占有中のリソースです                         |
| `disabled-cause`                  |         | この原因でリソースを無効化します (`disabledCause`)。空は「変更しない」です                       |
| `enable`                          | `false` | `true`: リソースを有効化します (`disabledCause: null`)。`disabled-cause` とは併用できません      |
| `set-note`                        |         | 注記を置き換えます (`setNote`)                                                                   |
| `set-labels`                      |         | ラベルを置き換えます (`setLabels`、空白区切り)。`add-labels`・`remove-labels` とは併用できません |
| `add-labels`                      |         | ラベルを追加します (`addLabels`、空白区切り)                                                     |
| `remove-labels`                   |         | ラベルを取り除きます (`removeLabels`、空白区切り)                                                |
| `create-resource`                 | `false` | `createResource`。占有中のリソースはすでに存在するので、何も変わりません                         |
| `delete-resource`                 | `false` | `deleteResource`。占有中のリソースは削除できないので、Jenkins サーバーが拒否します               |
| `server-url`・`username`・`token` |         | 占有要求のステップと同じ                                                                         |

※ `updateLock` との違いが 1 つあります。`updateLock` では `disabledCause: ''` も有効化ですが、本 Action の `disabled-cause` の空は「変更しない」です。GitHub Actions では、入力パラメーターを省略したときも空になるためです。有効化には `enable: true` を使います。`updateLock` の `serverId` に当たるものはありません (接続先は `server-url` です)。

本 Action での入力パラメーターチェック対象は、型と書式だけです。組み合わせが妥当か (`resource` と `label` の併用、`priority` と `inverse-precedence` の併用、もしくは無効な入力パラメーター指定など) は Jenkins サーバー側で判断し、Jenkins Pipeline の `lock()` と同じメッセージを含むレスポンスを返してきます。

`extra` で `resource` と `label` を組み合わせた占有要求の例: `resource4` と、ラベル `gpu` のリソース 2 つを占有します。

```yaml
extra: |
  - resource: resource4
  - label: gpu
    quantity: 2
```

## 出力パラメーターと環境変数

| 出力パラメーター | 内容                                   |
| ---------------- | -------------------------------------- |
| `lock-id`        | サーバーが占有要求に発行した lock ID   |
| `state`          | `ACQUIRED` または `SKIPPED`            |
| `acquired`       | `true` / `false`                       |
| `resources`      | 占有したリソース名の JSON 配列         |
| `env-vars`       | サーバーが返した `lockEnvVars` の JSON |

`variable: PLC` とすると、後続ステップでは Jenkins Pipeline の `lock()` ブロックと同じく、`PLC`、`PLC0`、`PLC0_<プロパティ名>`、`PLC_<プロパティ名>` (1 つ目のリソースのプロパティ)... を環境変数として受け取ります。

本 Action はプロパティの値を表示しません。ただしランナーは、`GITHUB_ENV` で設定された変数を後続の各ステップのログの見出しに、値ごと一覧表示します。マスクはされないので、secrets をリソースのプロパティに入れないでください。

## 制限

- リソースの占有状態はジョブ (`jobs:` の下の 1 項目) 単位で有効です。
  - 遅くともジョブの終わりでリソースは解放されます (ジョブの成功・失敗・キャンセルにかかわらず)。
  - 占有したリソースを続けて使うステップは 1 つのジョブにまとめ、リソースを必要としない処理はなるべく入れないでください
    ([占有 (リソースを占有してから解放するまでの区間・期間) は短くする](#占有-リソースを占有してから解放するまでの区間期間-は短くする))。
- 先述の通り、本 Action の入力パラメーターは Jenkins Pipeline の `lock()` の引数の一部に非対応です。

## うまくいかないとき

| 失敗                                          | よくある原因                                                                                                                                                      |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP 401                                      | ユーザー名か token を間違えている、もしくは API トークンではなくパスワードを使っている                                                                            |
| HTTP 403                                      | ユーザーに Overall/Read か Lockable Resources/RemoteUse 権限が無い、または remote API が無効                                                                      |
| HTTP 404 `UNKNOWN_RESOURCE` / `UNKNOWN_LABEL` | リソースやラベルが存在しない、または expose label が付いていない                                                                                                  |
| エラーコードの無い HTTP 404                   | `server-url` の誤り (`/jenkins` などのコンテキストパスを確かめる)、またはプラグインが古い                                                                         |
| "The server redirected"                       | `server-url` が最終的な URL ではない (例: `http://` が `https://` に転送されている)                                                                               |
| `LOCK_WAIT_TIMEOUT`                           | リソースが空く前に `timeout-for-allocate-resource` が切れた                                                                                                       |
| "not accepting new acquire requests" (503)    | サーバーが保守のため占有要求の受付を止めている。再開か期限まで本 Action は待つ                                                                                    |
| 警告 "answered LOCK_STALE to a heartbeat"     | heartbeat が 60 秒以上サーバーに届かなかった (一時的なネットワーク不調など)。その後の解放要求が届けばリソースは正常に解放される                                   |
| 警告 "Could not release lock ..."             | 解放要求に応答が無かった、またはエラー応答が返った。解放されていなければリソースは「**状態不明** (`STALE`)」のまま残り、管理者が確かめて解放する必要がある (上記) |
| `token` が空                                  | fork からのプルリクエストには secrets が渡されない                                                                                                                |
| `/update` で HTTP 403 `MISSING_PERMISSION`    | ユーザーに、変更に応じた権限 (無効化なら Disable など) が無い。足りない権限はメッセージに出る                                                                     |
| `/update` で HTTP 404 `RESOURCE_NOT_HELD`     | その lock ID で占有していないリソースを指定した                                                                                                                   |
| `/update` で HTTP 410                         | 解放の後に変更要求を送った (変更のステップは解放のステップより前に置く)                                                                                           |
| "The server does not support updates"         | Jenkins サーバーの lockable-resources が古い (変更要求を知らない)                                                                                                 |

## セキュリティ

- token はログでマスクされ、ディスクには書かれず、heartbeat プロセスにはコマンドライン引数ではなく環境変数で渡されます
- `http://` の URL でも動作しますが、Basic 認証で token が平文で流れるため警告が出ます
- リダイレクトには従いません。認証情報が別の URL に送られることはありません
- 自己署名証明書には `NODE_EXTRA_CA_CERTS` を設定してください。証明書の検証を切るオプションはありません
- サンプルでは `@v1` を指定していますが、GitHub はサードパーティの Action をコミット SHA で固定することを推奨しています (例: `@<commit-sha> # v1.0.0`)。Dependabot はこの形式でも更新できます

## 仕組み

占有要求のステップは占有要求を Jenkins のキューに積み、占有できるまで 3 秒ごとにポーリングします。
占有できたら、heartbeat バックグラウンドプロセス (10 秒ごとに heartbeat) を起動し、環境変数を書き出して終わります。
解放のステップは解放要求を送り (応答が無いか一時的なエラー応答なら、heartbeat を続けたまま約 60 秒まで再送)、heartbeat プロセスを止めます。
ジョブの終わりに post ステップは、まだ占有しているリソースがあれば (ジョブの成否にかかわらず) 暗黙的に解放します。
post ステップは、キューに積まれたままでまだ占有できていない占有要求も取り下げます。

本 Action が Jenkins に送る要求と REST API の対応は次のとおりです (パスは `<server-url>/lockable-resources/remote/v1` 以下)。

| 本 Action の用語 | REST API                                                                         |
| ---------------- | -------------------------------------------------------------------------------- |
| 占有要求         | `POST /acquire/` (占有できるまで `GET /acquire/{lock-id}/` で状態を問い合わせる) |
| heartbeat        | `POST /lease/{lock-id}/heartbeat`                                                |
| 解放要求         | `POST /lease/{lock-id}/release` (キューで待っている占有要求の取り下げも同じ)     |
| 変更要求         | `POST /lease/{lock-id}/update`                                                   |

- [docs/design.ja.md](docs/design.ja.md): 設計とその理由
- [docs/testing.ja.md](docs/testing.ja.md): 単体・結合・ランナー挙動・E2E のテストと結果
- [CHANGELOG.md](CHANGELOG.md) (英語)

## 開発

```sh
npm ci
npm run lint && npm run typecheck
npm test                 # 単体テスト
npm run package          # dist/ をバンドル (コミットする)
npm run test:integration # 偽サーバーを相手に main -> デーモン -> update / release -> post
```

E2E テストには専用の Jenkins が要ります。[e2e/server/README.ja.md](e2e/server/README.ja.md) を参照ください。

## ライセンス

[MIT](LICENSE)。`dist/` のバンドルには他者のパッケージ (すべて MIT License) が含まれ、その著作権表示とライセンス文は [dist/licenses.txt](dist/licenses.txt) にあります。
このファイルは `npm run package` が作り直します。
許可した寛容なライセンス (MIT、ISC、BSD、Apache-2.0) 以外のパッケージが混ざると、ビルドが失敗します。
