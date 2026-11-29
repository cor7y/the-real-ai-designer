"""push_to_ui(kind, data)：推给所有打开的页面。换推送方式只改这里。

每个连接一个队列，消息按顺序发出，不会因为并发写同一个 WebSocket 出错。
"""
import asyncio
import json

from fastapi import WebSocket, WebSocketDisconnect

_queues: set[asyncio.Queue] = set()


def push_to_ui(kind: str, data=None) -> None:
    msg = json.dumps({"type": kind, "data": data}, ensure_ascii=False)
    for q in list(_queues):
        q.put_nowait(msg)


async def serve(ws: WebSocket, snapshot: dict) -> None:
    await ws.accept()
    q: asyncio.Queue = asyncio.Queue()
    _queues.add(q)
    try:
        await ws.send_text(json.dumps({"type": "snapshot", "data": snapshot}, ensure_ascii=False))

        async def sender():
            while True:
                await ws.send_text(await q.get())

        async def receiver():   # 前端不通过 WS 发指令，这里只为及时发现断开
            while True:
                await ws.receive_text()

        tasks = [asyncio.create_task(sender()), asyncio.create_task(receiver())]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)   # 断开时的异常在这里收掉
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        _queues.discard(q)
