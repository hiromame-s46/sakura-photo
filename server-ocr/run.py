#!/usr/bin/env python3
"""uvicorn 起動ラッパ: python3 run.py （127.0.0.1:8731）"""
import uvicorn

if __name__ == "__main__":
    uvicorn.run("app:app", host="127.0.0.1", port=8731, workers=1)
