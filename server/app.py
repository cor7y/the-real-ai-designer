"""HTTP / WebSocket 入口。前端的每个按钮对应这里一个接口。"""
import asyncio
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, UploadFile, WebSocket
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import config, core, ws
from .asr import ASRError, transcribe
from .llm import LLMError, chat

WEB = Path(__file__).resolve().parent.parent / "web"
_tasks: set[asyncio.Task] = set()


@asynccontextmanager
async def lifespan(_app):
    t = asyncio.create_task(core.auto_loop())
    yield
    t.cancel()


app = FastAPI(title="实时录音原型画布 POC", lifespan=lifespan)


def run_bg(coro, what: str) -> None:
    """耗时的模型调用放到后台跑，结果和进度都走 WebSocket 推回页面。"""
    async def wrapper():
        try:
            await coro
        except (LLMError, ASRError, ValueError) as e:
            ws.push_to_ui("error", f"{what}失败：{e}")
        except Exception as e:  # noqa: BLE001
            ws.push_to_ui("error", f"{what}失败：{type(e).__name__}: {e}")
    t = asyncio.create_task(wrapper())
    _tasks.add(t)
    t.add_done_callback(_tasks.discard)


class Text(BaseModel):
    text: str


class Select(BaseModel):
    index: int | None


# ---------- 页面与推送 ----------

@app.get("/")
async def index():
    return FileResponse(WEB / "index.html")


@app.websocket("/ws")
async def websocket(sock: WebSocket):
    await ws.serve(sock, {**core.snapshot(), "settings": config.public()})


# ---------- 听 ----------

@app.post("/api/audio")
async def audio(file: UploadFile = File(...)):
    """一段会议录音（16kHz WAV）→ 转写 → 追加进转录。"""
    try:
        return {"text": await core.on_audio_chunk(await file.read())}
    except ASRError as e:
        raise HTTPException(400, str(e))


@app.post("/api/text")
async def text(body: Text):
    """直接追加一段文字：浏览器内置识别的结果、手动补充、示例讨论。"""
    core.append(body.text)
    return {"ok": True}


# ---------- 三个动作 ----------

@app.post("/api/make_three")
async def make_three():
    if core.lock.locked():
        raise HTTPException(409, "模型正在处理上一个请求，请稍候")
    if not core.transcript.strip():
        raise HTTPException(400, "转录还是空的，先录一段，或点「载入示例讨论」")
    run_bg(core.make_three(), "出三版")
    return {"ok": True}


@app.post("/api/select")
async def select(body: Select):
    try:
        core.on_select(body.index)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"ok": True}


@app.post("/api/feedback")
async def feedback(body: Text):
    run_bg(core.on_feedback(body.text), "按反馈修改")
    return {"ok": True, "queued": core.lock.locked()}


@app.post("/api/feedback_audio")
async def feedback_audio(file: UploadFile = File(...)):
    """按住说话：录音 → 转写 → 当作反馈。"""
    try:
        said = await transcribe(await file.read())
    except ASRError as e:
        raise HTTPException(400, str(e))
    if not said:
        raise HTTPException(400, "没听清，请再说一次")
    run_bg(core.on_feedback(said), "按反馈修改")
    return {"text": said}


@app.post("/api/update_now")
async def update_now():
    """不等定时器，立刻做一次「自动跟进」。"""
    if core.selected is None:
        raise HTTPException(400, "先选定一版")
    run_bg(core.update_selected(), "跟进")
    return {"ok": True}


@app.post("/api/reset")
async def reset():
    if core.lock.locked():
        raise HTTPException(409, "模型正在处理中，等它结束再清空")
    core.reset()
    return {"ok": True}


# ---------- 设置（API Key 在这里填） ----------

@app.get("/api/settings")
async def get_settings():
    return config.public()


@app.post("/api/settings")
async def save_settings(patch: dict):
    config.save(patch)
    core.reschedule()
    pub = config.public()
    ws.push_to_ui("settings", pub)
    ws.push_to_ui("auto", core.auto_state())
    return pub


@app.post("/api/settings/test")
async def test_llm():
    try:
        reply = await chat("这是一次连通性测试，请只回复两个字母：OK")
    except LLMError as e:
        raise HTTPException(400, str(e))
    return {"reply": reply.strip()[:200]}


app.mount("/", StaticFiles(directory=WEB), name="web")
