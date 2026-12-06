# picker — 看板の仕事を拾う側

Many Iris の看板（board-worker）で自分宛てに任された仕事を拾い、
実行系に渡し、結果を看板へ返すための独立した Node.js プログラムです。
設計と調査の記録は `docs/ipad-picker.md` にあります。

看板の行き先のうち、`devin` は看板自身の cron dispatcher が拾います。この
picker はそれ以外の行き先（`vps-claude`・`vps-devin`・`muse`・`grokbot` など、
鍵の担当者名で決まります）を拾います。VPS では常駐（`--watch`）か cron の `--once` で、
手元の PC の `local-claude` も、下の「手元の PC で動かす」の作業役で拾えます
（many-ai-cli の Hub の `local_taker` の代わり）。

## 前提

- 看板側に PR #4（`muse/ipad-cloud-resume`）の fenced ツール
  （`board_heartbeat_handoff` / `board_progress_handoff` /
  `board_complete_handoff` と世代 fencing）が必要です。世代が返らない
  看板に対しては、picker は汎用書込みへフォールバックせず、
  何も実行せずに止まります。
- Node.js 18 以上。依存パッケージはありません。
  （`--watch` 常駐は組み込みの WebSocket を使うため Node.js 22 以上。）
- 担当者の書き手キー（ファイルで渡す。値はログ・成果物に出ません）。

## 使い方

```sh
cd picker
PICKER_BOARD_URL=https://iris.ishizakahiroshi.com/board/mcp \
PICKER_KEY_FILE=/path/to/writer.key \
PICKER_WRITER=muse \
node src/main.mjs --once    # 1 回だけ見に行く（cron 向け）
node src/main.mjs --loop    # 常駐して繰り返す
node src/main.mjs --watch   # 常駐: 看板の通知で即見に行く + ポーリング併用
```

`--watch` は、同じ `/board/mcp` の URL へ WebSocket で接続し、自分宛ての仕事
（手渡し・会話）が出た通知 `{"type":"wake"}` で即パスを回します。接続が
切れた・届かなかったときのために、いままでどおり `PICKER_INTERVAL_SECS`
おきのポーリングも常に併用し、切断中はバックオフで張り直します。鍵は
従来どおり Authorization ヘッダだけに乗せ、URL には載せません。
`PICKER_STOP_FILE` にファイルを指定すると、そのファイルがある間は
通知・ポーリングのどちらのパスも止まります（VPS の `STOP` 作法の常駐版。
カンマ区切りで複数指定でき、例えば `STOP,STOP-devin` はどちらかがあれば止まります）。

看板を見るのは `board_my_work`（自分宛ての分だけ）です。この道具が無い古い看板では、
いままでどおり `board_list` を読みます。看板で持ち主が「全部止める」を押している間は
何も受けず、動いている実行は次の連絡で `stop: true` を受け取ったら作業役を止め、
終わったことを確かめてから、仕事を `board_release_handoff` で積み直します（完了は書きません）。
止める前に作業が終わっていたら、その結果を書きます。作業役が終わったと確かめられないときは、
積み直しも完了もせず、看板の「状態不明」に任せます。会話の返事も同じように止まります。

会話は 1 回だけ実行します。返事を看板に送れなかったときは、状態ファイルの隣の
`<状態ファイル>.answer`（本人だけが読める）に控え、次の回で返事だけを送り直します。
看板は動いているのにその返事だけが 10 分通らないときは、`.answer-<番号>` に残して次へ進みます。
受けたまま 40 分返事が無い会話は「状態不明」になり、自動ではやり直しません。
作業役の最後の 1 行が JSON `{"summary": "...", "ref": "https://...", "commit": "<16進>"}`
なら、`summary` を結果の文、`ref` と `commit` をカードの「結果」として
`board_complete_handoff` へ渡します。JSON でなければ文はそのままで、文の中の
最初の GitHub の PR のリンクを `ref` にします。

cron の例（5 分おきに 1 回）:

```cron
*/5 * * * * cd /path/to/many-iris/picker && PICKER_BOARD_URL=... PICKER_KEY_FILE=... PICKER_WRITER=muse node src/main.mjs --once
```

状態ファイルの隣に置く鍵（ロックファイル）で同時に動くのは 1 つだけに保たれ、前の回が終わっていなければ後の回は何もせず終わるので、間隔は 1 分おき（`* * * * *`）にしてもかまいません。

同じ機械で 2 つ目の picker（別の担当者名 `PICKER_WRITER`）を動かすときは、次を 1 つ目と分けてください。

- 鍵: `PICKER_KEY_FILE` はその担当者の書き手キーにする（actor を共有しない）。
- 状態: `PICKER_STATE_FILE` を別のファイルにする。ロックファイルも状態ファイルの隣に置かれるので、共有すると片方が動いている間もう片方が止まり、1 日の上限も合算されます。
- ログ: cron の出力先を別のファイルにする。
- 作業役: `PICKER_COMMAND`・`PICKER_COMMAND_CWD` を担当者ごとに分け、作業フォルダや認証情報を共有しない。

## 設定（環境変数）

| 名前 | 必須 | 既定 | 意味 |
|---|---|---|---|
| `PICKER_BOARD_URL` | ○ | — | 看板の MCP エンドポイント |
| `PICKER_KEY_FILE` | ○ | — | 書き手キーのファイル。毎回読み直す |
| `PICKER_WRITER` | ○ | — | 自分の担当者名（鍵の actor と一致させる） |
| `PICKER_PROJECTS` | | 全て | 見る project（カンマ区切り）。任された仕事と会話の両方に効く |
| `PICKER_OWNER_ONLY` | | `1` | `0` で「持ち主が任せた仕事だけ」の門を外す（下記） |
| `PICKER_TRUSTED_REQUESTERS` | | なし | 門を開けたまま、持ち主と同じに扱う書き手（カンマ区切り。下記）。自分の `PICKER_WRITER` は入れられない |
| `PICKER_STATUS_ONLY` | | なし | 状態のみ報告の登録（JSON 配列 `[{"project","writer","board"}]`。下記「状態のみ報告」）。看板側の `BOARD_STATUS_ONLY` と対で使う |
| `PICKER_INTERVAL_SECS` | | 300 | `--loop` の間隔（30 以上） |
| `PICKER_HEARTBEAT_SECS` | | 300 | 実行中のハートビート間隔（リース 30 分より十分短く） |
| `PICKER_MAX_RUNS_PER_DAY` | | 6 | 1 日に拾う上限（1〜50）。`0` で上限なし（止めるときは `PICKER_STOP_FILE` か cron 側の STOP） |
| `PICKER_STATE_FILE` | | `picker-state.json` | 1 日の実行数の記録 |
| `PICKER_STOP_FILE` | | なし | `--watch` 用。カンマ区切りのファイルのどれかがある間は全パスを止める |
| `PICKER_VERSION_DIRS` | | なし | 受けるときに看板へ伝える版。`rules=/path,skills=/path` のように名前とフォルダを並べると、各フォルダの git の commit を、拾い手自身の commit（`picker=`）と一緒に `board_accept_handoff` の `versions` で送る |
| `PICKER_ATTACH_DIR` | | OS の一時フォルダの `many-iris-attachments-<書き手>` | 会話の添付を置くフォルダ。拾い手の利用者のフォルダでなければ（リンクや、ほかの利用者が先に作ったもの）使わず、0700 に締める。1 回分ごとに推測できない名前の 0700 のフォルダを作り、ファイルは 0600 で書いて、実行が終わったら消す。作業役には `job.attachments` でパスを渡す |
| `PICKER_EXECUTOR` | | `record` | `record`（記録のみ）か `command`（下記） |
| `PICKER_COMMAND` | command 時 | — | 実行するコマンド（シェルを介さず直接起動） |
| `PICKER_COMMAND_ARGS` | | `[]` | コマンドの引数（JSON 配列） |
| `PICKER_COMMAND_CWD` | | — | コマンドの作業フォルダ |
| `PICKER_TIMEOUT_SECS` | | 1800 | コマンドの制限時間 |

## 実行系（executor）

仕事の実体は差し替え可能です。既定の `record` は「受けた」ことだけを
記録し、実作業はしません（看板との一周を安全に試すためのものです）。
`command` は指定したコマンドを起動し、仕事（項目・題名など）を
JSON 1 行で標準入力に渡します。題名は作業の「名前（データ）」で
あって picker への指示にはなりません。コマンドの最終行が結果として
看板に残ります。そのコマンドが使う認証情報は、このプログラムの
外（コマンド自身の環境）で用意してください。

### 看板に作業工程を返す

作業役が担当の AI プロセスの起動を確認したときは `worker_started`、提出物の検査を開始したときは `checking_submission` を送れます。看板には「担当AI起動」「提出前検査中」と表示します。

コマンドを起動すると、picker は「作業コマンド起動」を報告します。作業役は工程が変わったときに、専用のファイル記述子 3 へ `investigating`（調査中）、`implementing`（実装中）、`testing`（テスト中）、`awaiting_input`（回答待ち）のいずれかを改行付きで書けます。たとえばテストを開始するときは、シェルなら `printf 'testing\n' >&3`、Node.jsなら `writeSync(3, "testing\n")` です。通常のコマンド出力やエラーの内容から工程を推測しません。

看板は工程の報告時刻と担当との最終通信時刻を別々に表示します。以前の担当から工程が届いていない依頼には「工程未報告」と表示します。MCPで照会する場合は `board_request_status` の `lifecycle.reported_phase` で確認できます。

## 状態のみ報告（`PICKER_STATUS_ONLY`、#50）

外に出せるのが「いまの状態」だけの案件に使います。看板側が
`BOARD_STATUS_ONLY` に `{"schema_version":1,"status_only":[{"project":"案件","actor":"担当者"}]}`
を登録し、picker 側は `PICKER_STATUS_ONLY` に同じ結び付けを
`[{"project":"案件","writer":"担当者","board":"看板の MCP エンドポイント"}]`
として登録します。依頼の本文からは変えられません。

- 登録された案件は、報告が状態の決まり文句だけになります:
  着手時 `状態：着手`、作業中 `状態：作業中`、確認が要るとき `状態：要確認`、
  完了時 `状態：完了`。中間報告・結果の文・結果リンク・commit・
  例外の文は看板に送られません（拾い手側で捨て、看板側でも受け付けません）。
- 登録が別の担当者や別の看板を指す案件は保留します: 実行も通常報告も
  しません（他の担当への自動切替もしません）。看板側でも、登録案件を
  登録外の担当者が受ける・宛先なしで受けることは断られます。

案件・担当者・看板の登録が両側で一致して初めて受け付けます。片側だけの登録は保留になります。一度制限を設けた案件は、同じ看板から設定を外しても保留になり、自由記述には戻りません。会話・添付も使用できません。稼働中の案件への適用は既存の依頼が終わってから行います。

業務案件を手元でだけ実行する場合は、実行場所に「手元だけ」を指定し、専用看板と手元の担当者を両側に登録します。看板には公開可能な案件識別子と状態だけを置き、依頼本文や成果は手元で扱います。

## 手元の PC で動かす（`workers/local-claude.mjs`）

持ち主の PC の書き手 `local-claude` の仕事も、この picker で拾えます（many-ai-cli の
`local_taker` と同じ動きを、picker の作業役として書いたもの）。`PICKER_EXECUTOR=command`、
`PICKER_COMMAND` に node、`PICKER_COMMAND_ARGS` に `["<このフォルダ>/workers/local-claude.mjs"]`
を指定し、`LOCAL_WORKER_BOARD_JSON` に many-ai-cli の `board.json` の絶対パスを渡します。

- 作業するフォルダは、`board.json` の `repos` にその案件で最初に書いた `path` です。
  載っていない案件は断ります（`PICKER_PROJECTS` を `repos` の案件にそろえると、受ける前に外せます）。
- 案件の決まっていない仕事（チャットで案件を入れずに手元の PC に頼んだもの。看板の内部の名前は `chat`）は、
  `board.json` の `local_taker.work_root`（作業用フォルダの絶対パス。例 `"work_root": "D:\\iris-work"`）を
  書いたときだけ受けます（#70）。
  - 動くのは `<work_root>/<カードの番号から作った名前>` のフォルダです。会話（カード）ごとに 1 つで、無ければ作り、
    2 回目の発言からは同じフォルダを使います。名前は英数字と `_` `-` だけで、カードの番号の後ろに 16 文字の印が付きます。
  - 次のときは、何もせずに断ります。`work_root` が無いときも、いままでどおり断ります。
    - `work_root` がドライブから書いた絶対パスでないとき（共有フォルダ `\\server\share`・`\\localhost\D$\...`・
      デバイスのパスは使えません。`\\?\D:\...` の形はドライブのパスとして読みます）。途中の名前が点や空白で終わるとき。
      ドライブの `:` のほかにコロンがあるとき。
    - `work_root`・会話のフォルダ・`repos`・`repo_roots` の実際の場所（リンクやネットワークドライブの行き先）が、
      ドライブのふつうのパスでないとき（共有フォルダを通すと、重なりを見落とすため）。
    - `work_root` が、`repos` のどれかのフォルダか `local_taker.repo_roots` の置き場と同じ・その中・その外側のとき
      （リンクの行き先でも見ます）。`work_root` かその上のフォルダに `.git` があるとき（管理リストに無い作業コピーの中）。
    - `repos` に `chat` という名前の案件かフォルダがあるとき（どちらのことか決めつけない）。
    - 会話のフォルダがリンクで `work_root` の外を指すとき。
  - claude には、そのフォルダがリポジトリではないこと、特定のリポジトリが要る依頼なら推測したり PC の中を探したりせず、
    返事の 1 行目でそう書いて、会話の見出しの「案件を変える」で案件を決めてもらうことを伝えます。
    任された仕事でも会話でも、このフォルダの中だけで作業するように伝えます（任された仕事では、題名にほかの場所の
    パスがあってもフォルダの外には触れないように、と添えます。案件のある仕事も同じです）。
  - 返事と結果の文の先頭に「作業フォルダ: work_root の中の <名前>」を付けます（会話の返事は 1 行目、任された仕事は
    結果の文の頭。依頼の案だけの返事には付けません）。看板は PC の外からも読まれるので、PC の中のパスは書きません
    （断るときの文も同じ）。
  - `work_root` を書いたのに使えないときは、その理由を拾い手のログに 1 回書きます（理由が変わったときにもう一度）。
  - claude の返事・結果の文に PC のパス（作業フォルダや `work_root`。書き方・大文字小文字・`\\?\` やリンク先の形を問わず）
    が出たら、看板に送る前に「作業フォルダ」「work_root」に置き換えます。claude にも、パスはフォルダからの相対で書くよう伝えます。
  - 会話のフォルダは、`local_taker.work_retention_days` 日（1〜365 の整数。既定 30）使われず、中のどのファイルも
    変わらなければ、拾い手が消します（発言や仕事のたびにフォルダの時刻を今にするので、話し続けている会話は消えません）。
    日数を変えるときは `board.json` の `local_taker` に `"work_retention_days": 60` のように書きます
    （正しくない値なら 30 日にして、理由を拾い手のログに 1 回書きます）。
    - 消すのは、作業役が作ったときに `work_root` 直下の一覧 `.iris-work-folders` に名前を書いたフォルダだけです
      （claude のファイルの道具からは読めません）。同じ形の名前でも、一覧に無いフォルダは消しません。
      消したフォルダと無くなったフォルダは一覧から外します。
    - 見るのは 1 日に 1 回、見回りの鍵を取ったあと仕事を受ける前です（仕事の途中のフォルダは消しません）。
      前に見た時刻は状態ファイルの隣の `<状態ファイル>.prune` に置きます。
    - 消すのは `work_root` の直下の、作業役が作る名前（`<カードの番号から作った名前>-<16 文字>`）のフォルダだけです。
      ほかのファイル・フォルダ・直下のリンクには触れません。
    - 古さは、フォルダとその中のすべての変更時刻のうち新しいものです。中のリンク（ジャンクション）の先は見ず、
      消すときもリンクだけを消します（リンクの先は残ります）。中が 20,000 個を超えるフォルダは古さが分からないので残し、
      そのことを拾い手のログにフォルダごとに 1 回書きます。
    - できないこと: 1 つの `board.json`（同じ `work_root`）を 2 つの拾い手で使うと、片方の仕事中にもう片方が掃除する
      ことを防げません（`work_root` 側の鍵はありません）。`work_root` を使う拾い手は 1 つにしてください。
    - 消す前に、実際の場所がまだ `work_root` の中にあるかを作業役と同じ方法で確かめます。
    - 消したフォルダの名前を拾い手のログに書きます（看板には書きません）。消えた会話は、次の発言で空のフォルダから始まります。
- `LOCAL_WORKER_BOARD_JSON` があるとき、picker は見回りのたびに `board.json` の `repos` を読み直し、
  その案件と `iris-local-list` だけを見ます（起動し直さずに、足した案件を次の見回りから受ける。
  読めないときは `PICKER_PROJECTS` のまま。一覧が空でも全部の案件は見ない）。使える `work_root` があるときは、
  見回りの最初に `iris:no-project` を読み（案件なしの仕事を受けるという看板への印。案件の名前には使えず、仕事はありません）、
  案件の決まっていない仕事（`chat`）も見ます。看板はこの印を読んだ PC にだけ、案件なしの会話を送れるようにします
  （`chat` を読むだけの古い拾い手や、全部の案件を読む拾い手には送りません）。
  `repos` に `chat` という名前のフォルダがあっても、案件の決まっていない仕事のフォルダには使いません。
- 作者が看板で「手元の管理リストに足す」を押すと、手元だけの案件 `iris-local-list` に
  「手元の管理リストに足す: 持ち主/名前」のカードができ、`local-claude` に任されます。作業役はこのカードだけは
  claude を使わずに決まった手順で動きます: `local_taker.repo_roots`（`{"public": "<絶対パス>", "private": "<絶対パス>"}`）
  の下の `<名前>` か `<持ち主>/<名前>` に、origin が同じリポジトリがあればそれを、無ければ `gh repo clone` で
  clone して（公開なら public、非公開なら private の下。自分のアカウント以外は `<持ち主>/<名前>`）、
  `board.json` の `repos` に足します。書く前に `board.json.bak-<時刻>` に控えを取り（新しい 5 つを残す）、
  同じ名前の別のリポジトリのフォルダがあるとき・GitHub で見えないとき・`repo_roots` が無いときは何もしません。
- `claude -p` は `local_taker.env_file` の `ANTHROPIC_API_KEY` の行だけで動かし、
  サブスクリプションのログインは使いません。権限の段階は `local_taker.permission_mode`
  （`default`・`acceptEdits`・`plan`。既定 `acceptEdits`）。
- push・公開・送信・削除・commit はしません。結果は文だけを返します。
- 書き手の鍵・`env_file`・`board.json` は、claude のファイルの道具から読めないようにし
  （Windows では `//c/...` の形で書く）、picker の設定（`PICKER_*`）は claude の環境に渡しません。
- 続き（takeover）は扱いません。
- Claude の起動引数を固定版 Core から受け取るには、`LOCAL_WORKER_CLAUDE_PLANNER=core`、
  `PICKER_CORE_BINARY`（運用者が管理する実行ファイルの絶対パス）、`PICKER_CORE_SHA256`（小文字の SHA-256）を設定します。
  バイナリとリンク解決先を含む親フォルダには作業者の書き込み権限を与えず、更新は仕事の停止中に行います。
  起動時には契約の版、課金方式、出力形式、権限モード、認証・接続先に関係する環境変数の名前を渡します。
  Core モードは直接の API キー課金と競合する接続先・認証指定が環境にあれば、起動前に終了します。
  `legacy` は従来のホストの経路設定を引き継ぎます。Core を選ぶと、終了時にも固定版を確認し、
  成否と結果メッセージの種類・形式を照合します。鍵・会話・結果本文・添付・作業パスは Core に渡しません。
  起動前の照合に失敗すると仕事を開始せず終了します。起動後に実行ファイルが入れ替わった場合は結果を失敗として返します。
  Core 経由の作業で担当が正常終了しても、成果物と案件固有の検査が照合待ちの間は、看板に「要確認」と報告し、その依頼を停止状態で閉じます。
  担当の申告文にある PR は結果リンクに採用しません。会話への返答は従来どおりです。
  作業が止まっているときに `LOCAL_WORKER_CLAUDE_PLANNER=legacy`（初期値）へ戻せます。
- 止めるのは看板の「全部止める」か `PICKER_STOP_FILE` です。Windows で実行を止めるときは、
  作業役の下のプロセスまで `taskkill /T` で止めます。

## 安全の既定

- 拾うのは `handoff.to` が自分宛てで、持ち主が画面から任せ、
  行き先も持ち主が決めた仕事だけです（`PICKER_OWNER_ONLY=0` で
  外せますが、書き手キーだけで題名を書ける以上、無人実行の範囲が
  広がることを理解してからにしてください）。
- 持ち主の代わりに頼める書き手を `PICKER_TRUSTED_REQUESTERS` で名指しできます
  （例: 持ち主が自分の PC で動かす AI の `local-claude`）。そのときも、任せた人と
  行き先を決めた人の両方が、持ち主か名指しした書き手でなければ拾いません。
  行き先を看板の振り分け（おまかせ）に任せた依頼は拾わないので、名指しした
  書き手は `board_request_handoff` の `to` で行き先を書いて頼みます。
  外の AI の鍵は入れないでください。
- 1 回のパスで拾うのは 1 件まで。1 日の上限もあります。
- 実行中はハートビートでリースを延ばします。世代が合わなくなった
  （別の実行に替わった）、看板と通信できなくなった場合は、実行を
  中止し、結果を書きません。自動の再実行・再試行はしません。
  行き先不明の仕事は看板側の `unknown` 隔離と人の復旧手順に委ねます。
- 進捗・完了の書込みは、汎用ツールではなく世代で fence された
  専用ツールだけを使います。

## テスト

```sh
cd picker
npm test   # 単体（フェイク看板）+ 実看板（wrangler dev）での e2e
```

e2e は `../board-worker` の依存（`npm install` 済み）を使います。

### Resource-limited routing

An optional `DISPATCH_CAPACITY` KV binding adds a read-only admission check to
the normal dispatcher. The trusted receiver supplies the row keyed by
`JSON.stringify([project, target, request_id])` after evaluating that exact
handoff. Its value is the v1 object in `src/capacity.ts`. Times are Unix
milliseconds, both amounts use millionths of the same currency, and remaining
and required quota must use the same unit. A receiver must enforce capacity
and cost atomically when taking the job before asserting `hardLimitsEnforced`.
The receiver must pre-reserve the stated quota, cost and capacity for this
single request until expiry. Report the allowance allocated to this reservation,
including its reserved slot. Its stable opaque reservationId is unique on this
board. Set reserved=true only after committing the allocation. A resource-limited
board rereads it at acceptance and consumes it once in the same transaction
that grants the handoff. A missing binding after initialization holds unattended
work. Human-driven interactive claims and previously accepted runs retain their
existing flows. Work with insufficient or
unconfirmed capacity remains pending for the next tick. With the binding the
dispatcher never starts a cloud session via its prompt-only Devin API call.

To preview without connecting anything, pipe a JSON object with `order`,
`project`, `request`, `scope` (`local` or `any`), `paused`, `seen` (actor to
heartbeat timestamp), and `capacity` (actor to snapshot) into
`node board-worker/scripts/preview-capacity.mjs`.

### Checking a Core candidate without a provider account

With the existing command executor, the optional `workers/core-fixture.mjs`
worker accepts only the synthetic title `Check the provider contract fixture`
and one project named by the operator (`PICKER_CORE_PROJECT`). It calls
`classify-capture --request-stdin` on a trusted local Core binary. Configure
`PICKER_CORE_BINARY` as an absolute path in an operator-owned directory and
`PICKER_CORE_SHA256` as the pinned SHA-256 of its reviewed build. The worker
uses only the generated fixture and checks the entire receipt before reporting
success. Choosing this worker does not register a taker or activate AI runs.

### Reviewing held work

When a run reports `成果検収待ち`, open its card in the signed-in owner's board.
Check the actual artifact or test output, confirm that the worker has exited,
and use **成果を検収する** to record what you checked. The board checks the
item revision, request ID and generation and records one completion even on retry.
An older stopped card can still be closed through the revision-aware owner
`close` action after inspecting the work. For an older waiting run without
the fenced review marker, inspect the worker and use the existing owner
recovery controls according to its actual state.

### Local fixture capacity

The optional `core-fixture` executor requires Node 22.13+ (node:sqlite), an
absolute `PICKER_CAPACITY_DB` in a receiver-owned directory, one authorized
`PICKER_PROJECTS`, the same `PICKER_CORE_PROJECT`, and the owner-only gate
with no trusted-requester overrides. Use one database for all processes of a
receiver. The operator initializes it once, with JSON on stdin to
`node picker/scripts/fixture-capacity.mjs init /absolute/path/receiver.db`:

```json
{"project":"example","target":"local-claude","slots":1,"startsPerDay":2,"quotaPerDay":2,"cooldownMs":0}
```

Set the executor, writer, project, database and reviewed Core binary/digest as
above before invoking `reserve` with the same path. Its input identifies one
trusted synthetic job:

```json
{"project":"example","target":"local-claude","title":"Check the provider contract fixture","requestId":"synthetic-01"}
```

Reservation and consumption each use BEGIN IMMEDIATE. The fixture uses one
quota unit, one slot and no provider credits. Limits apply over the last 24h.
The grant has a five-minute expiry; a repeated request returns the same open
grant. A trusted transport can deliver its JSON to the board at the previously
documented key. Publication to a live binding is a separate operation. The
board returns the consumed ID with a successful new fenced accept. Only that
receipt can start the fixture on this receiver. The local claim precedes the
command. A crash or unconfirmed result retains the slot and blocks replay.
An operator must reconcile that run with the receiver before retiring the
trial database. Real provider jobs require their own verified cost and
containment enforcement; this adapter accepts only the fixture.

この無課金fixtureは認証不要のローカル処理。予約行の authenticated はその条件を
表す。看板の鍵の有効性は看板が受付時に確認する。予約発行はProviderのログインや
本番の看板認証が通ったことを示さない。受付応答を失った場合、既存受付を読み直すと
同じ世代と changed=false が返る。消費済み予約IDを再発行せず、実行を始めない。

With the board-worker dependencies installed, the following check starts a
loopback board with a local reservation namespace and disposable credentials.
Supply the path and SHA-256 of a separately reviewed Core build. Run from the
repository root.

```text
node picker/test/core-fixture-e2e.mjs <absolute-core-binary> <lowercase-sha256>
node picker/test/core-fixture-e2e.mjs <absolute-fixture-enabled-core> <lowercase-sha256> process
```

The test sends two owner inputs with the same Issue source through the normal
improvement API. Their original texts survive review and promotion onto one
card. A fresh picker leaves that card alone until a writer explicitly requests
the handoff. The test checks missing receiver capacity, missing board
authorization and one verified result on the original card and request.
Replaying the inputs and restarting the picker adds no card, event or run.

The default `capture` mode verifies a recorded response. With a Core built
with its synthetic runtime feature, `PICKER_CORE_FIXTURE_MODE=process`
exercises Core's fixed local child process. Both modes require the configured
binary digest. The board item supplies only the run identity.

CI runs the capacity tests (`npm run test:capacity`, Node 24) but not this
check, because it has no reviewed Core binary. A green CI run therefore says
nothing about a pinned Core; record this check as not run unless it was run
with the reviewed binary and digest.
