"""设置：API Key、模型、转写服务、自动跟进参数。

在页面右上角「设置」里填写，保存到项目根目录的 settings.local.json（已加入 .gitignore）。
API Key 留空时，SDK 会回退到环境变量（ANTHROPIC_API_KEY / OPENAI_API_KEY）。
"""
import json
import os
from pathlib import Path

PATH = Path(__file__).resolve().parent.parent / "settings.local.json"

DEFAULTS = {
    # 大模型
    "llm_provider": "anthropic",      # anthropic | openai（OpenAI 兼容：DeepSeek / 通义千问 / Kimi / 智谱 …）
    "llm_api_key": "",
    "llm_base_url": "",               # 留空 = 官方地址
    "llm_model": "claude-opus-5-5",
    "llm_effort": "medium",           # 仅 Anthropic：low | medium | high | xhigh | max，留空不传
    "llm_max_tokens": "",             # 留空 = 自动（Anthropic 64000，OpenAI 兼容 16384）
    # 语音转写
    "asr_provider": "browser",        # browser（浏览器内置识别）| api（OpenAI 兼容的 /audio/transcriptions）
    "asr_api_key": "",
    "asr_base_url": "https://api.siliconflow.cn/v1",
    "asr_model": "FunAudioLLM/SenseVoiceSmall",
    "asr_language": "",               # 如 zh；留空自动识别
    # 自动跟进（方案里的两个起始值）
    "auto_enabled": True,
    "auto_interval": 180,             # 秒
    "auto_min_chars": 300,            # 转录新增超过多少字才跟进
}
SECRETS = ("llm_api_key", "asr_api_key")

settings: dict = dict(DEFAULTS)


def load() -> None:
    if PATH.exists():
        try:
            saved = json.loads(PATH.read_text("utf-8"))
            settings.update({k: v for k, v in saved.items() if k in DEFAULTS})
        except (OSError, json.JSONDecodeError):
            pass


def save(patch: dict) -> None:
    for k, v in patch.items():
        if k not in DEFAULTS or v is None:
            continue
        default = DEFAULTS[k]
        if isinstance(default, bool):
            v = bool(v)
        elif isinstance(default, int):
            try:
                v = max(1, int(v))
            except (TypeError, ValueError):
                continue
        else:
            v = str(v).strip()
        settings[k] = v
    PATH.write_text(json.dumps(settings, ensure_ascii=False, indent=2), "utf-8")
    try:
        os.chmod(PATH, 0o600)
    except OSError:
        pass


def _mask(key: str) -> str:
    if not key:
        return ""
    return key[:3] + "…" + key[-4:] if len(key) > 10 else "已填写"


def public() -> dict:
    """给前端看的设置：Key 只返回掩码，不回传明文。"""
    out = {k: v for k, v in settings.items() if k not in SECRETS}
    for k in SECRETS:
        out[k + "_hint"] = _mask(settings[k])
    out["llm_env_key"] = bool(os.environ.get("ANTHROPIC_API_KEY" if settings["llm_provider"] == "anthropic" else "OPENAI_API_KEY"))
    return out


load()
