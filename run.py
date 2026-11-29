"""启动：python run.py，然后用浏览器打开 http://localhost:8000"""
import os

import uvicorn

if __name__ == "__main__":
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8000"))
    print(f"\n  实时录音原型画布 POC → http://localhost:{port}\n")
    uvicorn.run("server.app:app", host=host, port=port)
