<img src="assets/icons/icon-192.png" width="88" alt="櫻フォト">

# 櫻フォト

**v0.1.0（ベータ版）** · [更新履歴](CHANGELOG.md)

開発中のため、操作方法やデータ形式が変わることがあります。更新前に所持情報を CSV に書き出しておくことをおすすめします。

[ローカルで試す](#ローカルで動かす) · [使い方](#使い方) · [設置](#サーバーに設置する) · [不具合の切り分け](#トラブルシューティング) · [脆弱性の報告](SECURITY.md) · [開発に参加する](CONTRIBUTING.md)

櫻坂46の生写真を、撮って読み取って管理し、ファン同士でトレードするための Web アプリです。

> 櫻フォトは非公式のファン制作ツールです。櫻坂46、Seed & Flower LLC、その他の権利者とは関係ありません。

## できること

- **写真から登録**：複数の生写真をまとめて撮影・選択すると、写真ごとに自動で切り抜き、下の帯の文字を読み取ってカタログと照合します。ポーズは顔の位置と大きさから推定します。
- **コレクション管理**：メンバー・衣装ごとの所持表、コンプリートの進み具合、欲しい写真のリスト、CSV の書き出しと復元。
- **画像の保存**：写真の画像は利用者自身の Google Drive に保存し、サーバーにはファイル ID だけを記録します（権限は `drive.file` のみ）。所持枚数はサーバーに先に保存し、画像の保存に失敗しても枚数は失われません。
- **トレード**：譲・求の募集、条件が合う相手の表示、QR コードや 8 桁コードでの交換、交換予定の共有。
- **メッセージ**：募集への相談や交換の連絡を、暗号化したメッセージで行えます。Web Push の通知にも対応しています。
- **オフライン**：PWA として動き、電波の弱い会場でも前回の一覧を表示できます。

## 構成

- フロントエンド：フレームワークなしの JavaScript（`index.html` と `assets/`）、Astryx のデザイントークン、OpenCV.js
- バックエンド：PHP 8.0 以上（`api/`）
- データベース：SQLite（既定）または MySQL
- OCR：Tesseract、RapidOCR の CLI、または `server-ocr/` の HTTP サーバーから選択

```
├─ index.html            画面（LP とアプリ）
├─ assets/               画面ごとのスクリプト、CSS、同梱ライブラリ
├─ api/                  PHP の API
├─ server-ocr/           OCR サーバー（任意）
├─ tools/                セットアップと定期実行のスクリプト（CLI 専用）
├─ tests/                テスト
└─ .data/                設定・DB・暗号化した接続情報（Git の対象外。Web から遮断）
```

## ローカルで動かす

必要なもの：PHP 8.0 以上（pdo_sqlite、openssl、curl）、Node.js（テストのみ）

```bash
# 1. 設定ファイルを用意する
umask 077
cp -n .env.example .data/.env

# 2. データベースを作り、架空のサンプルカタログとデモ利用者を入れる
php tools/setup.php tools/sample-catalog.json

# 3. 開発サーバーを起動する
php -S 127.0.0.1:8791 -t . tools/dev-router.php
```

http://127.0.0.1:8791/ を開き、`demo` / `demo1234` でログインします。デモログインは、ループバックからアクセスした PHP 開発サーバーでだけ有効です。

### 最初の1枚を登録する

新しい SQLite データベースなら、セットアップ結果はメンバー3人、衣装2種類、写真24件です。外部サービスの鍵は不要です。

1. 「追加」→「カタログから選ぶ」を開きます。
2. 「サンプル衣装 春」「花咲 あおい」「ヨリ」の組み合わせで1枚登録します。
3. ホームで「花咲」と検索し、「所持表」でヨリの枚数を確認します。再読み込みしても残っていれば保存成功です。

## 使い方

- **まとめて読み取る**　写真同士に隙間を空け、名前の帯まで写します。「追加」で画像を選び、切り抜きと候補を確認します。反射で読めない箇所は手で選び直してください。架空のカタログでは実物との一致は確認できません。
- **重複分を譲る**　所持写真の詳細で枚数を指定して募集の下書きに追加します。トレード画面で譲・求、受け渡し方法、公開範囲を確認してから公開します。端末を変える前に下書きの状態を確認してください。
- **機種変更に備える**　所持情報を CSV に書き出し、復元前にも現在の一覧を保存します。画像、会話、連携用の鍵は所持 CSV から復元できません。

## カタログデータ

実在の生写真のカタログは、権利の関係でこのリポジトリに含めていません。`tools/sample-catalog.json` は架空のデータです。

ご自身で用意する場合は、次の形の JSON 配列を `php tools/setup.php <ファイル>` で取り込みます。

```json
[
  { "catalog_id": 1, "member_id": 1, "member_name": "名前", "generation": 1,
    "kind_id": 1, "kind_name": "衣装名", "pose_name": "ヨリ" }
]
```

ポーズは `ヨリ`・`チュウ`・`座り`・`ヒキ` を想定しています。

## サーバーに設置する

> **公開前に認証連携が必要です。** 付属のセットアップはデモ利用者も作成します。本番では作成処理を外し、既存のデモ利用者が共通アカウントと同じ ID で扱われないことを確認してください。

1. HTTPS を有効にし、Apache と PHP が動くサーバーにファイルを置きます。`.htaccess` が有効である必要があります。
2. `.data/.env` を作り、権限を 600 にします。項目は [`.env.example`](.env.example) を参照してください。
3. `.data/` に PHP から書き込めるようにします。`.data/.htaccess` と、ルートの `.htaccess` の遮断ルールが有効なことを確認してください。
4. `php tools/setup.php <カタログ JSON>` でデータベースを作ります。
5. 画像の保存を使う場合は、Google Cloud で Drive API を有効にし、OAuth クライアントのリダイレクト URI に `https://<ドメイン>/<設置先>/api/drive-callback.php` を登録します。
6. 通報メールには `FORM_ADMIN_EMAIL` と、別途 `satellite/mail-system/system/mail.php` の `todo_mail_send()` 相当の実装が必要です。移植時は [送信処理](api/trade-report.php) を接続先に合わせます。
7. 次のスクリプトを定期実行します。
   - `php tools/cleanup-trade-images.php`：期限切れの共有画像の参照を消す
   - `php tools/retry-trade-reports.php`：送れなかった通報メールを再送する

静的ファイルには `?v=` の版数を付けています。更新したファイルは版数を上げてから反映してください。

### ログインについて

公開中の櫻フォトは、ログインを共通の Buddies Account に任せています。その連携部分（`satellite/lib/`）はこのリポジトリに含まれていません。

- `../../lib/account-session.php` と `../../lib/security.php` があると、Buddies Account でログインします。
- ない場合は、ローカル開発用のデモログインだけが使えます。

ご自身のサーバーで公開する場合は、`api/photo-access.php` の `photo_identity()` が、ログイン中の利用者 ID を返すようにご自身の認証をつないでください。

## データの保存先とプライバシー

| 操作 | データの行き先 | 設置時の確認事項 |
| --- | --- | --- |
| 所持・欲しい写真の登録 | 設置先の DB | 利用者 ID とカタログ ID の対応を維持する |
| 文字の読み取り | ブラウザから PHP に画像を送り、設定に応じて OCR サーバーに転送 | 外部転送先と画像の保持方針を利用者に伝える |
| 画像の保存 | 利用者の Google Drive | 連携用の鍵と OAuth の戻り先を設定する |
| 投稿文の AI 整形 | Groq を利用する場合は外部 API | 連絡先などを入力しない |
| メッセージ | 本文はブラウザで暗号化。秘密鍵はサーバー側で暗号化して保管 | [保護の範囲と限界](SECURITY.md)を確認する |
| オフライン表示 | 端末のブラウザ | 共用端末では利用後にサイトデータの残存に注意する |

## トラブルシューティング

| 症状 | 最初に確認すること |
| --- | --- |
| `could not find driver` | `php -m` で PDO と選択した DB のドライバーを確認します。CLI と Web で PHP の設定が異なる場合があります。 |
| デモでログインできない | 開発サーバーを指定のルーター付きで起動し、同じ端末の `127.0.0.1` から開きます。 |
| 手動登録はできるが文字を読めない | カタログに対象があるか確認し、`OCR_MODE` と実行ファイル、または `OCR_SERVER_URL` の設定を確認します。 |
| 枚数だけ増えて画像がない | Drive の接続と保存状態を確認します。再登録すると枚数が重複する可能性があります。 |
| 別の設置先へ転送される | [.htaccess](.htaccess) の絶対パス `/satellite/photos/` を設置先に合わせます。 |
| 通報が届かない | 送信先とメール実装の両方を確認し、再送処理の実行ログを調べます。 |

## テスト

```bash
node --test tests/
```

一部のテストは PHP CLI、PHP CGI（`php-cgi`）、PDO SQLite を使います。

## セキュリティ

脆弱性は公開の Issue ではなく、[SECURITY.md](SECURITY.md) の方法で知らせてください。

## ライセンス

- **ソースコード**：[GNU Affero General Public License v3.0](LICENSE)（AGPL-3.0）。改変版をネットワーク越しのサービスとして提供する場合は、その利用者にソースコードを公開する必要があります。
- **ロゴ・アイコン**：[CC BY-NC-ND 4.0](LICENSE-ASSETS.md)。作者名「ひろまめ。」の表示が必要で、商用利用と改変はできません。ご自身のものに完全に置き換えれば、この条件は適用されません。
- **櫻坂46に関する権利**：写真や名称などの権利は各権利者に帰属します。営利目的での利用は法令により制限されます。本プロジェクトは違法な行為を容認しません。詳しくは [LICENSE-ASSETS.md](LICENSE-ASSETS.md) を参照してください。
- **同梱の第三者製ソフトウェア**：[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

Copyright (C) 2026 ひろまめ。


## English

Sakura Photo is an unofficial collection and trading app for Sakurazaka46 photo cards. To try it locally, follow the [PHP quick start](#ローカルで動かす). The sample uses fictional names. Production authentication and mail delivery require separate integrations. See the [security policy](SECURITY.md) and [asset terms](LICENSE-ASSETS.md) before deploying.
