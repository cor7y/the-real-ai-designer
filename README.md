# 实时录音原型画布 · POC

按《实时录音原型画布 · 最简架构方案》做的可运行原型：开会时录音，转写出来的全文直接喂给大模型，
模型出 3 个不同方向的可交互原型；选定一版后，随着讨论继续，它会自动跟进，也可以打字或按住说话直接提意见。

代码只负责录音、拼接、调用和渲染，不做任何理解。状态 3 个变量，提示词 3 段，动作 3 个，与方案一致。

## 跑起来

需要 Python 3.10+。

```bash
python3 -m venv .venv
```

```bash
source .venv/bin/activate
```

```bash
pip install -r requirements.txt
```

```bash
python run.py
```

然后用浏览器打开 <http://localhost:8000>。

> **录音必须用 `http://localhost` 或 https 打开。** 浏览器只在这两种页面上开放麦克风。
> 如果服务跑在另一台机器上，用 `http://192.168.x.x:8000` 打开时只能看、不能录；
> 要么在跑服务的电脑上开页面，要么给服务配 https。
> 想让局域网其他设备访问：`HOST=0.0.0.0 python run.py`。

## API Key 填在哪

页面右上角 **⚙ 设置**：

| 分组 | 填什么 |
| --- | --- |
| 大模型 | 服务商、API Key、接口地址（可选）、模型名。点「测试连接」会先保存再发一句话试试 |
| 语音转写 | 默认「浏览器内置识别」，不用 Key。要换成转写 API，就选「转写 API」并填 Key |
| 自动跟进 | 方案里的两个数：检查间隔 180 秒、新增 300 字 |

- 保存在项目根目录的 `settings.local.json`，已加入 `.gitignore`；页面上只显示 Key 的掩码。
- Key 留空时会读环境变量：Claude 读 `ANTHROPIC_API_KEY`，其他读 `OPENAI_API_KEY`。

**大模型**可选：

- **Anthropic Claude**：用官方 SDK，默认 `claude-opus-5-5`，思考强度 medium。用官方地址时会开启服务端拒答回退（`fallbacks`）。
- **OpenAI 兼容接口**：已预置 DeepSeek、通义千问、Kimi、智谱 GLM、OpenAI 的接口地址，也可以填中转、OpenRouter 或本地 vLLM。模型名以各家控制台为准。DeepSeek 单次最多输出 8K，预设里已把最大输出设为 8192。

方案里建议「同一段转录多试两三家」：在设置里切换服务商，再点一次「重新出三版」就能对比。

**语音转写**可选：

- **浏览器内置识别**：零配置。Chrome 的识别服务要能访问 Google；连不上时改用转写 API（也可以试试 Edge 或 Safari）。
- **转写 API**：任何 OpenAI 兼容的 `/audio/transcriptions` 接口都行。已预置硅基流动 SenseVoice（国内可用）、OpenAI Whisper、Groq Whisper。
  要换阿里云、讯飞或本地 FunASR，只改 `server/asr.py` 里 `transcribe()` 的函数体。

## 怎么用

1. **开始录音**，或者没有麦克风时点左下角 **载入示例讨论**（一段关于社区咖啡店熟客工具的讨论，故意留了分歧）。
2. 点 **出三版**：先 1 次调用定 3 个方向，再 3 次并行生成。tab 上会显示生成了多少字符。
3. 看完后点 **选定这一版**。之后：
   - **自动跟进**：每隔一段时间检查一次，转录新增超过设定字数就更新选定的那一版，没有值得改的就保持原样（NO_CHANGE）。
   - **按反馈改**：底部输入框打字回车，或 **按住说话**。反馈以 `[反馈]` 开头写进转录，然后立刻改选定的那一版。没选定时，发反馈会自动选定当前在看的那一版。
4. 想马上看到示例的自动跟进效果：在设置里把间隔改成 30 秒、字数改成 100，再点 **播放后续讨论**（每 1.5 秒一句，里面否掉了积分商城、新增了「一键再来一杯」等），或者直接点 **立即跟进**。

## 代码结构

```
run.py               启动入口
server/
  core.py            主循环：3 个变量 + 出三版 / 自动跟进 / 按反馈改（对应方案的「主循环代码」）
  prompts.py         DIRECTIONS / BUILD / UPDATE 三段提示词，与方案原文一致
  llm.py             chat(prompt) -> str：Claude 官方 SDK 或 OpenAI 兼容接口，流式
  asr.py             transcribe(audio) -> str：OpenAI 兼容转写接口
  ws.py              push_to_ui(kind, data)：WebSocket 推给所有页面
  config.py          设置读写（API Key 等）
  app.py             HTTP 接口，每个按钮对应一个
web/
  index.html / style.css / app.js   单页：左栏转录，中间 3 个 tab（iframe srcdoc），底部按钮
  audio.js           录音切段、按住说话、浏览器内置识别
  demo/              示例讨论
```

换模型只改 `llm.py`，换转写只改 `asr.py`，换推送只改 `ws.py`，与方案一致。

## 和方案原文不一样的地方

| 地方 | 方案 | POC | 原因 |
| --- | --- | --- | --- |
| 录音格式 | MediaRecorder，15 秒一段 | Web Audio 直接录 16kHz 单声道 WAV，满 15 秒后在说话停顿处切，最长 25 秒；整段静音不上传 | 阿里云、讯飞、FunASR、Whisper、SenseVoice 都收 WAV，MediaRecorder 的 webm 很多服务不收；在停顿处切能少切断半句话 |
| 转写 | 只有转写服务 | 另加「浏览器内置识别」 | 不填转写 Key 也能先跑起来 |
| 填提示词 | `DIRECTIONS.format(...)` | `fill()` 一次性替换 | DIRECTIONS 里的 JSON 示例自带大括号，`str.format` 会直接报 KeyError |
| 锁 | 只锁 update | 出三版也拿同一把锁，并清空选中 | 避免旧版本的更新写到新出的版本上 |
| 调模型 | 一次性返回 | 流式，并把已生成字数推给页面 | HTML 很长，流式不容易超时，等的时候也能看到进度 |
| 额外按钮 | 无 | 立即跟进、载入示例讨论、手动补一句、新窗口打开 | 方便演示和调试，不改变三个动作 |

方案里「刻意不做的事」（意图识别、需求提炼、增量 diff、说话人分离、版本历史）这里也都没做。

## 已知限制

- 状态在内存里，重启服务就清空；同一时间只支持一场会议。
- 生成的原型放在不带 `allow-same-origin` 的沙箱 iframe 里，原型内用 `localStorage` 会报错，但碰不到外层页面。
- 原型里用的 Tailwind CDN 需要能联网。
- 每次更新都重新生成整页，按模型速度大约几十秒到一两分钟。
