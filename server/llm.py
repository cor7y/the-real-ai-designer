"""chat(prompt) -> str：对模型 SDK 的薄封装。换模型只改这里。

两种接法：
- anthropic：Anthropic 官方 SDK（Claude）
- openai：任何 OpenAI 兼容接口（DeepSeek、通义千问、Kimi、智谱、OpenRouter …）

一律用流式请求：原型 HTML 很长，流式不容易超时，还能把已生成的字数推给前端。
"""
import time
from typing import Callable, Optional

import anthropic
import openai

from .config import settings

# 这些 Claude 模型支持服务端拒答回退（fallbacks="default"）：被安全策略拦下时由 API 自动换模型重跑
FALLBACK_MODELS = {"claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-fable-5-1"}

Progress = Optional[Callable[[int], None]]


class LLMError(Exception):
    pass


NO_KEY = "还没填大模型的 API Key，请在「设置」里填写"


def _throttled(cb: Progress) -> Callable[[int], None]:
    last = [0.0]

    def tick(n: int) -> None:
        now = time.monotonic()
        if cb and now - last[0] > 0.4:
            last[0] = now
            cb(n)
    return tick


async def chat(prompt: str, on_progress: Progress = None) -> str:
    s = settings
    if not s["llm_model"]:
        raise LLMError("还没填模型名，请在「设置」里填写")
    try:
        if s["llm_provider"] == "openai":
            return await _chat_openai(prompt, _throttled(on_progress))
        return await _chat_anthropic(prompt, _throttled(on_progress))
    except (anthropic.AuthenticationError, openai.AuthenticationError):
        raise LLMError("API Key 无效或未填写，请在「设置」里检查")
    except (anthropic.NotFoundError, openai.NotFoundError) as e:
        raise LLMError(f"模型名或接口地址不对：{getattr(e, 'message', e)}")
    except (anthropic.RateLimitError, openai.RateLimitError):
        raise LLMError("触发限流，请稍后再试")
    except (anthropic.APIStatusError, openai.APIStatusError) as e:
        raise LLMError(f"接口返回错误 {e.status_code}：{getattr(e, 'message', e)}")
    except (anthropic.APIConnectionError, openai.APIConnectionError):
        raise LLMError("连不上模型接口，请检查网络或接口地址")
    except anthropic.AnthropicError as e:
        raise LLMError(f"Anthropic 客户端错误：{e}")
    except openai.OpenAIError as e:
        if "credentials" in str(e) or "api_key" in str(e):
            raise LLMError(NO_KEY)
        raise LLMError(f"OpenAI 兼容客户端错误：{e}")
    except TypeError as e:                  # Anthropic SDK 找不到任何凭据时抛的是 TypeError
        if "authentication" in str(e):
            raise LLMError(NO_KEY)
        raise


async def _chat_anthropic(prompt: str, tick: Callable[[int], None]) -> str:
    s = settings
    client = anthropic.AsyncAnthropic(
        api_key=s["llm_api_key"] or None,           # 留空则读 ANTHROPIC_API_KEY
        base_url=s["llm_base_url"] or None,
    )
    kwargs = dict(
        model=s["llm_model"],
        max_tokens=int(s["llm_max_tokens"] or 64000),
        messages=[{"role": "user", "content": prompt}],
    )
    if s["llm_effort"]:
        kwargs["output_config"] = {"effort": s["llm_effort"]}

    # 官方接口 + 支持的模型：开启服务端拒答回退；自建代理/中转地址不一定认这个参数，就不传
    if not s["llm_base_url"] and s["llm_model"] in FALLBACK_MODELS:
        stream_ctx = client.beta.messages.stream(
            betas=["server-side-fallback-2026-07-01"], fallbacks="default", **kwargs)
    else:
        stream_ctx = client.messages.stream(**kwargs)

    n = 0
    async with stream_ctx as stream:
        async for text in stream.text_stream:
            n += len(text)
            tick(n)
        msg = await stream.get_final_message()

    if msg.stop_reason == "refusal":
        raise LLMError("模型拒绝了这次请求（refusal），可以换个说法或换个模型再试")
    if msg.stop_reason == "max_tokens":
        raise LLMError("输出被截断（达到 max_tokens），请在「设置」里调大最大输出")
    return "".join(b.text for b in msg.content if b.type == "text")


async def _chat_openai(prompt: str, tick: Callable[[int], None]) -> str:
    s = settings
    base = s["llm_base_url"] or None
    client = openai.AsyncOpenAI(api_key=s["llm_api_key"] or None, base_url=base)   # 留空则读 OPENAI_API_KEY
    # OpenAI 官方新模型只认 max_completion_tokens，其他兼容接口大多只认 max_tokens
    limit_key = "max_completion_tokens" if (base is None or "api.openai.com" in base) else "max_tokens"
    stream = await client.chat.completions.create(
        model=s["llm_model"],
        messages=[{"role": "user", "content": prompt}],
        stream=True,
        **{limit_key: int(s["llm_max_tokens"] or 16384)},
    )
    parts, n, finish = [], 0, None
    async for chunk in stream:
        if not chunk.choices:
            continue
        choice = chunk.choices[0]
        if choice.delta and choice.delta.content:
            parts.append(choice.delta.content)
            n += len(choice.delta.content)
            tick(n)
        finish = choice.finish_reason or finish
    if finish == "length":
        raise LLMError("输出被截断（达到 max_tokens），请在「设置」里调大最大输出")
    return "".join(parts)
