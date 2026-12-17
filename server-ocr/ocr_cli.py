#!/usr/bin/env python3
"""
RapidOCR CLI（共用サーバー向け・リクエスト毎起動版）

常駐プロセスが安定しない共用サーバーでは、PHP から都度この CLI を
起動する方式にする。モデル読み込み込みで 1 回あたり数秒。

使い方:
  ocr_cli.py pubkey    → E2E 用のサーバー公開鍵 (JWK) を JSON で出力
  ocr_cli.py ocr-e2e   → stdin から {epk, iv, ct} を読み、復号→OCR→
                         結果を暗号化した {iv, ct} を stdout に出力
  ocr_cli.py ocr       → stdin の画像バイト列を OCR し {text, lines} を出力
                         （デバッグ用）

E2E 鍵は OCR_SERVER_HOME/e2e_priv.pem に永続化する（初回に生成、0600）。
OCR はメモリ内処理のみ。画像は保存しない。

環境変数:
  OCR_SERVER_HOME  このスクリプトの配置ディレクトリ（デフォルト: スクリプトの場所）
"""
import base64
import json
import os
import sys

HOME = os.environ.get("OCR_SERVER_HOME", os.path.dirname(os.path.abspath(__file__)))
KEY_PATH = os.path.join(HOME, "e2e_priv.pem")
MODELS = os.path.join(HOME, "models")

_engine = None


def get_engine():
    global _engine
    if _engine is None:
        from rapidocr_onnxruntime import RapidOCR

        # intra_op_num_threads を絞るのが重要: 共用サーバーでは既定の
        # 全コア数スレッドだとスレッド競合で検出だけで数十秒かかる。
        # 4 スレッドで検出 ~1 秒に収まる（実測）。
        _engine = RapidOCR(
            det_model_path=os.path.join(MODELS, "det.onnx"),
            rec_model_path=os.path.join(MODELS, "rec_japan.onnx"),
            rec_keys_path=os.path.join(MODELS, "japan_dict.txt"),
            use_angle_cls=False,
            intra_op_num_threads=4,
            inter_op_num_threads=1,
            # 既定の det リサイズは短辺基準で拡大され、メモリも時間も膨らむ。
            # 長辺 960 までに抑える（帯画像の読み取りには十分）。
            det_limit_side_len=960,
            det_limit_type="max",
        )
    return _engine


def ocr_image_bytes(data: bytes) -> dict:
    import cv2
    import numpy as np

    # Web 経由の実行ではスレッド生成数に厳しい上限があり、cv2 の
    # 並列バックエンドが全コア分（256）のスレッドを作ろうとして失敗する。
    cv2.setNumThreads(4)
    img = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        return {"text": "", "lines": []}
    result, _ = get_engine()(img)
    lines = []
    for _box, text, score in result or []:
        lines.append({"text": text, "score": float(score)})
    return {"text": "\n".join(l["text"] for l in lines), "lines": lines}


def _b64url_decode(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _b64url_encode(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def load_priv():
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    if os.path.exists(KEY_PATH):
        with open(KEY_PATH, "rb") as f:
            return serialization.load_pem_private_key(f.read(), password=None)
    priv = ec.generate_private_key(ec.SECP256R1())
    pem = priv.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    fd = os.open(KEY_PATH, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(pem)
    return priv


def cmd_pubkey() -> int:
    priv = load_priv()
    nums = priv.public_key().public_numbers()
    print(json.dumps({
        "kty": "EC",
        "crv": "P-256",
        "x": _b64url_encode(nums.x.to_bytes(32, "big")),
        "y": _b64url_encode(nums.y.to_bytes(32, "big")),
    }))
    return 0


def cmd_ocr_e2e() -> int:
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    body = json.loads(sys.stdin.buffer.read())
    epk = body["epk"]
    peer = ec.EllipticCurvePublicNumbers(
        int.from_bytes(_b64url_decode(epk["x"]), "big"),
        int.from_bytes(_b64url_decode(epk["y"]), "big"),
        ec.SECP256R1(),
    ).public_key()
    key = load_priv().exchange(ec.ECDH(), peer)
    aes = AESGCM(key)
    image = aes.decrypt(base64.b64decode(body["iv"]), base64.b64decode(body["ct"]), None)
    result = ocr_image_bytes(image)
    iv = os.urandom(12)
    ct = aes.encrypt(iv, json.dumps(result).encode(), None)
    print(json.dumps({
        "iv": base64.b64encode(iv).decode(),
        "ct": base64.b64encode(ct).decode(),
    }))
    return 0


def cmd_ocr() -> int:
    data = sys.stdin.buffer.read()
    print(json.dumps(ocr_image_bytes(data)))
    return 0


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: ocr_cli.py [pubkey|ocr-e2e|ocr]", file=sys.stderr)
        return 2
    cmd = sys.argv[1]
    if cmd == "pubkey":
        return cmd_pubkey()
    if cmd == "ocr-e2e":
        return cmd_ocr_e2e()
    if cmd == "ocr":
        return cmd_ocr()
    print(f"unknown command: {cmd}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
