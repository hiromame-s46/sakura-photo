#!/usr/bin/env python3
"""
PP-OCRv6 専用 OCR サーバー（読み取り系統）

- POST /ocr (multipart: image) → {"text": "...", "lines": [{"text": "...", "score": 0.98}]}
- 画像はメモリ内でのみ処理し、保存しない（読み取りと保存の分離）。
- 認証: 環境変数 OCR_SERVER_TOKEN を設定すると X-OCR-Token ヘッダ必須になる。

起動:
  pip install -r requirements.txt
  OCR_SERVER_TOKEN=xxxx python3 app.py   # http://127.0.0.1:8731/ocr

E2E 暗号化チャネル:
  GET  /pubkey   → このプロセスの ECDH P-256 公開鍵 (JWK)
  POST /ocr-e2e  → {epk(JWK), iv, ct} を復号して OCR し、結果を同じ鍵で暗号化して返す
  鍵はプロセス起動時に生成（再起動で変わる）。画像と結果は暗号文で届き、
  平文はこのプロセスのメモリ内にしか現れない。
"""
import base64
import io
import json
import os

from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import FastAPI, File, Header, HTTPException, Request, UploadFile
from PIL import Image

TOKEN = os.environ.get("OCR_SERVER_TOKEN", "")
_engine = None

# E2E 用の鍵ペア（プロセス内のみ。再起動で再生成される）
_priv = ec.generate_private_key(ec.SECP256R1())


def _b64url_decode(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _b64url_encode(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _check_token(x_ocr_token: str):
    if TOKEN and x_ocr_token != TOKEN:
        raise HTTPException(status_code=401, detail="bad token")


def _ocr_image_bytes(data: bytes) -> dict:
    """画像バイト列を OCR して {text, lines} を返す（メモリ内処理のみ）。"""
    pil = Image.open(io.BytesIO(data)).convert("RGB")
    import numpy as np

    result = get_engine().predict(np.array(pil))
    lines = []
    for page in result or []:
        texts = page.get("rec_texts", []) if isinstance(page, dict) else getattr(page, "rec_texts", [])
        scores = page.get("rec_scores", []) if isinstance(page, dict) else getattr(page, "rec_scores", [])
        for i, t in enumerate(texts or []):
            s = float(scores[i]) if scores and i < len(scores) else None
            lines.append({"text": t, "score": s})
    return {"text": "\n".join(l["text"] for l in lines), "lines": lines}


def get_engine():
    """PaddleOCR (PP-OCRv6) を遅延初期化する。"""
    global _engine
    if _engine is None:
        from paddleocr import PaddleOCR

        # PP-OCRv6 (medium) 日本語。軽量に倒す場合は PP-OCRv6_small 系に変更。
        _engine = PaddleOCR(
            text_detection_model_name="PP-OCRv6_medium_det",
            text_recognition_model_name="PP-OCRv6_medium_rec",
            use_doc_orientation_classify=False,
            use_doc_unwarping=False,
            use_textline_orientation=False,
        )
    return _engine


app = FastAPI(title="photo-vault-ocr")


@app.get("/health")
def health():
    return {"ok": True, "engine": "PP-OCRv6"}


@app.post("/ocr")
async def ocr(image: UploadFile = File(...), x_ocr_token: str = Header(default="")):
    _check_token(x_ocr_token)
    data = await image.read()
    return _ocr_image_bytes(data)


@app.get("/pubkey")
def pubkey(x_ocr_token: str = Header(default="")):
    _check_token(x_ocr_token)
    nums = _priv.public_key().public_numbers()
    return {
        "kty": "EC",
        "crv": "P-256",
        "x": _b64url_encode(nums.x.to_bytes(32, "big")),
        "y": _b64url_encode(nums.y.to_bytes(32, "big")),
    }


@app.post("/ocr-e2e")
async def ocr_e2e(request: Request, x_ocr_token: str = Header(default="")):
    _check_token(x_ocr_token)
    body = json.loads(await request.body())
    epk = body["epk"]
    peer = ec.EllipticCurvePublicNumbers(
        int.from_bytes(_b64url_decode(epk["x"]), "big"),
        int.from_bytes(_b64url_decode(epk["y"]), "big"),
        ec.SECP256R1(),
    ).public_key()
    # WebCrypto の ECDH deriveKey(AES-GCM) と同じ共有秘密を鍵として使う
    key = _priv.exchange(ec.ECDH(), peer)
    aes = AESGCM(key)
    image = aes.decrypt(base64.b64decode(body["iv"]), base64.b64decode(body["ct"]), None)
    result = _ocr_image_bytes(image)
    iv = os.urandom(12)
    ct = aes.encrypt(iv, json.dumps(result).encode(), None)
    return {"iv": base64.b64encode(iv).decode(), "ct": base64.b64encode(ct).decode()}
