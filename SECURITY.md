# セキュリティポリシー / Security Policy

## 対象と報告先

まず `main` の最新コードでの状況を確認します。旧版や独自の設置環境で見つけた場合も、分かる範囲でコミット ID と変更点を添えてください。再現のために本番環境を操作する必要はありません。

[GitHub で非公開報告を作成](https://github.com/hiromame-s46/sakura-photo/security/advisories/new)してください。利用できない場合は、公開 Issue には「非公開の連絡先を希望」とだけ記載し、詳細は非公開の経路が用意されるまでお待ちください。募集や取引相手についての通報はアプリ内の通報機能を使います。

### 報告に含める情報

- 影響する画面・API、バージョン、OS、ブラウザ、PHP、DB の種類
- 必要な権限と公開範囲、架空データで再現する最小限の手順
- 期待した結果、実際の結果、影響を受ける利用者とデータ
- 分かれば回避策。修正コードの提出は任意です。

Cookie、OAuth トークン、秘密鍵、共有 URL、交換コード、実際の写真や会話は送らないでください。添付する画像やログからも除いてください。

### 検証と開示

自分で管理する隔離環境とテストアカウントだけを使用してください。本番への試験、第三者の情報の取得、負荷試験は禁止します。意図せず他人の情報が見えた場合はそこで操作を止め、内容を複製せず発生条件だけを報告してください。

受領後、影響範囲と再現性を確認し、必要に応じて追加情報を伺います。修正や回避策の準備ができるまで詳細の公開を控え、開示時期と報告者名の掲載可否を相談させてください。

## 保護の範囲と限界

- **認証**　共通アカウントの実装は同梱していません。プロキシ経由のアクセスがループバックに見える環境では特に、開発サーバーを外部公開せず、開発用認証と管理者設定を無効にします。
- **共有**　限定リンクや交換コードは転送・撮影される可能性があります。公開停止後も相手が保存した内容は回収できません。
- **メッセージ**　[ブラウザ](assets/chat-crypto.js)で本文を暗号化し、[サーバー](api/trade-threads.php)で利用者の秘密鍵を暗号化して保管します。DB とサーバーの復号鍵が両方漏れた場合や、配信スクリプトが改ざんされた場合の機密性は保証できません。通信相手や日時も機密情報として扱ってください。
- **画像**　OCR では画像がサーバーに渡ります。Drive の権限設定だけでは OCR 送信先のデータ保持を制御できません。

## 設置者向けチェックリスト

- [ ] HTTPS を使い、別のテスト利用者から非公開の所持情報・会話を閲覧できないことを確認する。
- [ ] 秘密値を置く前に、空の確認用ファイルで `.data/`、`.private/`、`.git/`、`tools/`、`tests/`、`server-ocr/` とルートの Markdown が 403 または 404 になることを確認する。Apache 以外では同等の拒否設定を用意する。
- [ ] DB と `CHAT_KEY_SECRET`（自動生成時は `.data/chat-key.secret`）を分離して保管し、隔離環境で復元を試す。鍵を上書きすると過去の会話を読めなくなる可能性がある。
- [ ] 通報の受信と送信失敗時の再送をテスト用メール環境で確認する。
- [ ] 漏えいが疑われたら公開経路を遮断し、ログを保全する。該当する認証情報を失効させ、暗号化鍵は既存データの移行方法を確認してから更新する。

## Reporting a vulnerability

Use [GitHub private reporting](https://github.com/hiromame-s46/sakura-photo/security/advisories/new). If unavailable, request a private channel without posting details. Include the affected revision, environment, permissions, minimal steps with fictional data, expected behavior and impact. We assess reports against current main.

Test only on your own isolated installation. Stop if you encounter someone else's data. Never include real photos, conversations, tokens or share links. Please coordinate disclosure with the maintainer.

Message bodies are encrypted in the browser. The server holds wrapped private keys and the wrapping secret. Compromise of both, or of the JavaScript served to users, can expose messages. OCR may send image data to a separate service.
