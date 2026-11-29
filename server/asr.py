"""transcribe(audio_bytes) -> str：对转写服务的薄封装。换转写服务只改这里。

默认走 OpenAI 兼容的 /audio/transcriptions 接口，一套代码能接：
- 硅基流动 SenseVoice（国内可用）  https://api.siliconflow.cn/v1      FunAudioLLM/SenseVoiceSmall
- OpenAI Whisper                    https://api.openai.com/v1         whisper-1 / gpt-4o-transcribe
- Groq Whisper                      https://api.groq.com/openai/v1    whisper-large-v3
要换阿里云 / 讯飞 / 本地 FunASR，把 transcribe() 的函数体换成对应 SDK 调用即可。

前端送来的是 16kHz 单声道 WAV，几乎所有转写服务都认。
"""
import openai

from .config import settings


class ASRError(Exception):
    pass


async def transcribe(audio: bytes, filename: str = "chunk.wav", mime: str = "audio/wav") -> str:
    s = settings
    if s["asr_provider"] != "api":
        raise ASRError("当前是「浏览器内置识别」模式，服务端不做转写")
    if not s["asr_model"]:
        raise ASRError("还没填转写模型名，请在「设置」里填写")
    try:
        client = openai.AsyncOpenAI(api_key=s["asr_api_key"] or None, base_url=s["asr_base_url"] or None)
        extra = {"language": s["asr_language"]} if s["asr_language"] else {}
        r = await client.audio.transcriptions.create(
            model=s["asr_model"], file=(filename, audio, mime), **extra)
        return (r.text or "").strip()
    except openai.AuthenticationError:
        raise ASRError("转写 API Key 无效或未填写，请在「设置」里检查")
    except openai.APIStatusError as e:
        raise ASRError(f"转写接口返回错误 {e.status_code}：{getattr(e, 'message', e)}")
    except openai.APIConnectionError:
        raise ASRError("连不上转写接口，请检查网络或接口地址")
    except openai.OpenAIError as e:
        if "credentials" in str(e) or "api_key" in str(e):
            raise ASRError("还没填转写服务的 API Key，请在「设置」里填写")
        raise ASRError(f"转写客户端错误：{e}")
