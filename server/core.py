"""主循环：对应方案里「主循环代码」那一节。

状态只有 3 个变量（transcript / versions / selected），动作只有三个：
出三版、自动跟进、按反馈改。比方案原文多出来的只是进度推送和错误提示。
"""
import asyncio
import json
import re
import time

from .asr import transcribe
from .config import settings
from .llm import chat
from .prompts import BUILD, DIRECTIONS, UPDATE, fill
from .ws import push_to_ui

transcript = ""    # 全部转录，按时间追加；反馈以 [反馈] 开头写入
versions = []      # 3 个方向：[{"name", "bet", "html"}]
selected = None    # 当前选中的版本序号，未选时为 None

last_len = 0                  # 上次跟进时的转录长度
lock = asyncio.Lock()         # 防止自动跟进、反馈、出三版同时改同一份原型
next_check_at = 0.0           # 下次自动跟进检查的时间（给前端倒计时用）


def snapshot() -> dict:
    return {"transcript": transcript, "versions": versions, "selected": selected,
            "busy": lock.locked(), "auto": auto_state()}


def progress(key: str, state: str, msg: str = "", chars: int = 0) -> None:
    push_to_ui("progress", {"key": key, "state": state, "msg": msg, "chars": chars})


def clean(out: str) -> str:
    """模型偶尔会包代码块、带 <think>、在 HTML 前后多说两句，剥掉。"""
    out = re.sub(r"<think>.*?</think>", "", out, flags=re.S).strip()
    if out.startswith("```"):
        out = out.split("\n", 1)[-1].rsplit("```", 1)[0].strip()
    low = out.lower()
    start = low.find("<!doctype html")
    if start < 0:
        start = low.find("<html")
    if start >= 0:
        end = low.rfind("</html>")
        out = out[start:end + 7] if end > start else out[start:]
    return out.strip()


def append(text: str) -> None:
    global transcript
    text = text.strip()
    if text:
        transcript += text + "\n"
        push_to_ui("transcript", text)


# 听：前端每 15 秒左右发一段音频（在停顿处切）
async def on_audio_chunk(audio: bytes) -> str:
    text = await transcribe(audio)
    append(text)
    return text


# 出三版
async def make_three() -> None:
    global versions, selected, last_len
    if not transcript.strip():
        raise ValueError("转录还是空的，先录一段，或点「载入示例讨论」")
    async with lock:
        push_to_ui("busy", True)
        try:
            snap = transcript
            last_len = len(snap)
            progress("directions", "running", "正在读讨论、定 3 个方向…")
            raw = clean(await chat(fill(DIRECTIONS, transcript=snap)))
            dirs = parse_directions(raw)
            progress("directions", "done")
            push_to_ui("directions", dirs)
            selected = None
            push_to_ui("selected", None)

            async def build(i, d):
                progress(f"build-{i}", "running", "生成中…")
                html = clean(await chat(fill(BUILD, transcript=snap, name=d["name"], bet=d["bet"]),
                                        lambda n: progress(f"build-{i}", "running", "生成中…", n)))
                progress(f"build-{i}", "done")
                return html

            results = await asyncio.gather(*[build(i, d) for i, d in enumerate(dirs)], return_exceptions=True)
            versions = []
            for i, (d, h) in enumerate(zip(dirs, results)):
                if isinstance(h, Exception):
                    progress(f"build-{i}", "error", str(h))
                    h = error_page(d["name"], str(h))
                versions.append({**d, "html": h})
            push_to_ui("versions", versions)
        finally:
            push_to_ui("busy", False)


def parse_directions(raw: str) -> list:
    m = re.search(r"\[.*\]", raw, flags=re.S)
    try:
        dirs = json.loads(m.group(0) if m else raw)
        dirs = [{"name": str(d["name"]), "bet": str(d["bet"])} for d in dirs][:3]
    except (ValueError, KeyError, TypeError):
        raise ValueError(f"模型没按 JSON 格式返回 3 个方向，原文开头：{raw[:200]}")
    if not dirs:
        raise ValueError("模型没有给出方向")
    return dirs


def error_page(name: str, err: str) -> str:
    return (f"<!DOCTYPE html><html><body style='font-family:sans-serif;padding:40px;color:#b91c1c'>"
            f"<h2>「{name}」生成失败</h2><p>{err}</p><p>可以点「出三版」重试。</p></body></html>")


# 前端点选某一版
def on_select(i):
    global selected
    if i is not None and not (0 <= i < len(versions)):
        raise ValueError("没有这一版")
    selected = i
    push_to_ui("selected", i)


# 按反馈改（打字或语音转写后的文字）
async def on_feedback(text: str) -> None:
    global transcript
    text = text.strip()
    if not text:
        return
    transcript += f"[反馈] {text}\n"
    push_to_ui("transcript", f"[反馈] {text}")
    await update_selected(feedback=text)


# 自动跟进：每 auto_interval 秒检查一次，且转录新增超过 auto_min_chars 字，且已选中某版
def reschedule() -> None:
    """改了设置里的间隔后，从现在重新计时。"""
    global next_check_at
    next_check_at = time.time() + settings["auto_interval"]


def auto_state() -> dict:
    return {"enabled": settings["auto_enabled"], "new_chars": len(transcript) - last_len,
            "min_chars": settings["auto_min_chars"], "interval": settings["auto_interval"],
            "next_in": max(0, int(next_check_at - time.time())), "selected": selected}


async def auto_loop() -> None:
    global next_check_at
    reschedule()
    while True:
        await asyncio.sleep(2)
        push_to_ui("auto", auto_state())
        if time.time() < next_check_at:
            continue
        next_check_at = time.time() + settings["auto_interval"]
        if (settings["auto_enabled"] and selected is not None and not lock.locked()
                and len(transcript) - last_len > settings["auto_min_chars"]):
            try:
                await update_selected(auto=True)
            except Exception as e:  # noqa: BLE001 - 自动跟进出错只提示，不中断循环
                push_to_ui("error", f"自动跟进失败：{e}")


async def update_selected(feedback=None, auto=False) -> None:
    global last_len
    if selected is None:
        if feedback:
            push_to_ui("notice", "还没选定哪一版，这条反馈已记进转录，选定后会一起考虑")
        return
    async with lock:
        i = selected
        if i is None or i >= len(versions):     # 排队等锁期间重新出了三版
            if feedback:
                push_to_ui("notice", "刚重新出了三版，这条反馈已记进转录，选定一版后会一起考虑")
            return
        push_to_ui("busy", True)
        v = versions[i]
        key = f"update-{i}"
        label = "自动跟进中…" if auto else ("按反馈修改中…" if feedback else "跟进中…")
        try:
            progress(key, "running", label)
            line = f"用户刚刚说：{feedback}，请优先处理。" if feedback else ""
            snap = transcript
            out = clean(await chat(fill(UPDATE, transcript=snap, html=v["html"], feedback_line=line),
                                   lambda n: progress(key, "running", label, n)))
            last_len = len(snap)
            if "NO_CHANGE" in out[:200] and not out.lower().startswith("<"):
                progress(key, "done", "讨论里没有值得改的，保持原样")
            elif not out.lower().startswith("<"):
                raise ValueError(f"模型没有返回 HTML，原文开头：{out[:120]}")
            else:
                v["html"] = out
                push_to_ui("version", {"index": i, "html": out})
                progress(key, "done", "已更新")
        except Exception:
            progress(key, "done")               # 旧版本保持不动，错误由调用方提示
            raise
        finally:
            push_to_ui("busy", False)


def reset() -> None:
    global transcript, versions, selected, last_len
    transcript, versions, selected, last_len = "", [], None, 0
    push_to_ui("snapshot", snapshot())
