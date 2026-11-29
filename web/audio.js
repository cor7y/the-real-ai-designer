// 录音与识别。
// 方式一「转写 API」：Web Audio 采集麦克风 → 16kHz 单声道 WAV，每满 15 秒在说话停顿处切一段（最长 25 秒）上传。
//   方案里写的是 MediaRecorder；这里改用 WAV，因为阿里云 / 讯飞 / FunASR / Whisper / SenseVoice 都认 WAV，
//   而 MediaRecorder 产出的 webm 很多转写服务不收。
// 方式二「浏览器内置识别」：Web Speech API，零配置，浏览器直接给文字。

const TARGET_RATE = 16000;
const CHUNK_SEC = 15;        // 方案里的 15 秒一段
const MAX_CHUNK_SEC = 25;    // 一直没停顿也最多 25 秒切一次
const QUIET_RMS = 0.012;     // 低于这个音量算停顿
const SILENT_PEAK = 0.006;   // 整段最大音量都低于这个，当作没人说话，不上传

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  process(inputs) { const ch = inputs[0] && inputs[0][0]; if (ch) this.port.postMessage(ch.slice(0)); return true; }
}
registerProcessor('tap', Tap);`;

export class Mic {
  constructor() { this.ctx = null; this.stream = null; this.sinks = new Set(); this.level = 0; }

  get rate() { return this.ctx ? this.ctx.sampleRate : 48000; }

  async open() {
    if (this.ctx) return;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('浏览器只允许在 http://localhost 或 https 页面上录音。请在运行服务的电脑上用 http://localhost:8000 打开，或给服务配 https。');
    }
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const ctx = new AudioContext();
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const src = ctx.createMediaStreamSource(this.stream);
    const tap = new AudioWorkletNode(ctx, 'tap');
    const mute = ctx.createGain();
    mute.gain.value = 0;                       // 接到输出端才会持续处理，但不出声
    src.connect(tap).connect(mute).connect(ctx.destination);
    tap.port.onmessage = (e) => {
      const buf = e.data;
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      this.level = this.level * 0.8 + rms * 0.2;
      for (const sink of this.sinks) sink(buf, rms);
    };
    this.ctx = ctx;
  }

  close() {
    if (this.sinks.size) return;               // 还有人在用（会议录音或按住说话）
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close();
    this.ctx = null; this.stream = null; this.level = 0;
  }
}

// 把麦克风流切成一段段 WAV
export class Chunker {
  constructor(mic, onChunk) {
    this.mic = mic; this.onChunk = onChunk; this.paused = false;
    this.sink = (buf, rms) => this.push(buf, rms);
    this.reset();
  }
  reset() { this.bufs = []; this.len = 0; this.peak = 0; this.quiet = 0; }
  start() { this.reset(); this.mic.sinks.add(this.sink); }
  stop() { this.mic.sinks.delete(this.sink); this.flush(); }
  pause() { this.flush(); this.paused = true; }
  resume() { this.paused = false; }

  push(buf, rms) {
    if (this.paused) return;
    this.bufs.push(buf); this.len += buf.length;
    this.peak = Math.max(this.peak, rms);
    this.quiet = rms < QUIET_RMS ? this.quiet + buf.length : 0;
    const sec = this.len / this.mic.rate;
    if ((sec >= CHUNK_SEC && this.quiet > this.mic.rate * 0.3) || sec >= MAX_CHUNK_SEC) this.flush();
  }

  flush() {
    if (!this.len) return;
    const samples = concat(this.bufs, this.len);
    const voiced = this.peak >= SILENT_PEAK && this.len / this.mic.rate >= 1;   // 不到 1 秒的碎片不传
    this.reset();
    if (voiced) this.onChunk(encodeWav(samples, this.mic.rate));
  }
}

// 按住说话：按下开始收音，松开得到一段 WAV
export class Clip {
  constructor(mic) { this.mic = mic; this.bufs = []; this.len = 0; this.sink = (b) => { this.bufs.push(b); this.len += b.length; }; }
  start() { this.bufs = []; this.len = 0; this.mic.sinks.add(this.sink); }
  stop() {
    this.mic.sinks.delete(this.sink);
    return this.len / this.mic.rate < 0.4 ? null : encodeWav(concat(this.bufs, this.len), this.mic.rate);
  }
}

function concat(bufs, len) {
  const out = new Float32Array(len);
  let o = 0;
  for (const b of bufs) { out.set(b, o); o += b.length; }
  return out;
}

function encodeWav(samples, rate) {
  let data = samples, outRate = rate;
  if (rate > TARGET_RATE) {                      // 简单平均降采样到 16kHz
    const ratio = rate / TARGET_RATE;
    data = new Float32Array(Math.floor(samples.length / ratio));
    for (let i = 0; i < data.length; i++) {
      const s = Math.floor(i * ratio), e = Math.min(samples.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      for (let j = s; j < e; j++) sum += samples[j];
      data[i] = sum / Math.max(1, e - s);
    }
    outRate = TARGET_RATE;
  }
  const buf = new ArrayBuffer(44 + data.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + data.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, outRate, true); v.setUint32(28, outRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, data.length * 2, true);
  for (let i = 0; i < data.length; i++) {
    const x = Math.max(-1, Math.min(1, data[i]));
    v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

// ---------- 浏览器内置识别 ----------

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

export class BrowserASR {
  static supported() { return !!SR; }

  // continuous=true：会议录音，断了自动重连；false：按住说话，一次一句
  constructor({ onFinal, onInterim, onError, onEnd, continuous = true }) {
    Object.assign(this, { onFinal, onInterim, onError, onEnd, continuous });
    this.want = false; this.r = null;
  }

  start() { this.want = true; if (!this.r) this.run(); }

  stop() { this.want = false; this.r?.stop(); }

  // 停下并等它真正结束（同一时间浏览器只允许一个识别在跑）
  stopAndWait() {
    return new Promise((resolve) => {
      if (!this.r) { this.want = false; resolve(); return; }
      this.ended = resolve;
      this.stop();
    });
  }

  run() {
    const r = new SR();
    r.lang = 'zh-CN'; r.continuous = true; r.interimResults = true;
    r.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) this.onFinal?.(res[0].transcript);
        else interim += res[0].transcript;
      }
      this.onInterim?.(interim);
    };
    r.onerror = (e) => {
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      if (['not-allowed', 'service-not-allowed', 'network', 'audio-capture', 'language-not-supported'].includes(e.error)) this.want = false;
      this.onError?.(e.error);
    };
    r.onend = () => {
      this.r = null;
      this.onInterim?.('');
      if (this.ended) { const done = this.ended; this.ended = null; done(); }
      if (this.want && this.continuous) setTimeout(() => this.want && !this.r && this.run(), 250);
      else this.onEnd?.();
    };
    r.start();
    this.r = r;
  }
}

export function browserAsrErrorText(code) {
  return {
    'not-allowed': '没有麦克风权限，请在地址栏允许麦克风',
    'service-not-allowed': '浏览器不允许使用语音识别服务',
    network: '浏览器的语音识别服务连不上（Chrome 需要能访问 Google）。可以换 Edge / Safari，或在「设置」里改用转写 API',
    'audio-capture': '找不到麦克风',
    'language-not-supported': '浏览器不支持中文识别',
  }[code] || `浏览器识别出错：${code}`;
}
