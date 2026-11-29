import { Mic, Chunker, Clip, BrowserASR, browserAsrErrorText } from './audio.js';

const $ = (s) => document.querySelector(s);

const S = {
  items: [],        // 3 个方向：[{name, bet, html}]，html 为空表示还在生成
  selected: null,   // 选定的版本序号
  view: 0,          // 当前正在看的 tab
  busy: false,
  tab: {},          // 每个 tab 的进度 {state, msg, chars, kind}
  directions: null, // 「定方向」这一步的进度
  auto: null,
  settings: {},
  chars: 0,
};

// ---------- 通用 ----------

async function api(path, body) {
  const opt = { method: 'POST' };
  if (body instanceof FormData) opt.body = body;
  else if (body !== undefined) { opt.headers = { 'Content-Type': 'application/json' }; opt.body = JSON.stringify(body); }
  const r = await fetch(path, opt);
  let data = null;
  try { data = await r.json(); } catch { /* 非 JSON */ }
  if (!r.ok) throw new Error(data?.detail || `请求失败（${r.status}）`);
  return data;
}

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 9000 : 4500);
}

const hhmm = () => new Date().toTimeString().slice(0, 5);
const fmtSec = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const fmtChars = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

// ---------- WebSocket：所有状态都由后端推过来 ----------

function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => setConn(true);
  ws.onclose = () => { setConn(false); setTimeout(connect, 1500); };
  ws.onmessage = (e) => handle(JSON.parse(e.data));
}

function setConn(on) {
  const el = $('#conn');
  el.className = `conn ${on ? 'on' : 'off'}`;
  el.textContent = on ? '已连接' : '连接中…';
}

function handle({ type, data }) {
  switch (type) {
    case 'snapshot':
      S.items = data.versions.map((v) => ({ ...v }));
      S.selected = data.selected;
      S.busy = data.busy;
      S.tab = {}; S.directions = null;
      if (data.auto) S.auto = data.auto;
      if (data.settings) applySettings(data.settings);
      resetLines(data.transcript);
      if (S.view >= S.items.length) S.view = 0;
      break;
    case 'transcript':
      addLines(data, true);
      break;
    case 'directions':
      S.items = data.map((d) => ({ ...d, html: '' }));
      S.tab = {}; S.view = 0;
      break;
    case 'versions':
      S.items = data.map((v) => ({ ...v }));
      break;
    case 'version':
      if (S.items[data.index]) S.items[data.index].html = data.html;
      flashTab(data.index);
      break;
    case 'selected':
      S.selected = data;
      break;
    case 'progress':
      onProgress(data);
      break;
    case 'busy':
      S.busy = data;
      if (!data) {
        S.directions = null;
        for (const k of Object.keys(S.tab)) if (S.tab[k]?.state === 'running') delete S.tab[k];
      }
      break;
    case 'auto':
      S.auto = data;
      renderAuto();
      return;
    case 'settings':
      applySettings(data);
      break;
    case 'error':
      toast(data, 'error');
      break;
    case 'notice':
      toast(data);
      break;
  }
  render();
}

function onProgress({ key, state, msg, chars }) {
  if (key === 'directions') {
    S.directions = state === 'running' ? { msg } : null;
    return;
  }
  const [kind, idx] = key.split('-');
  const i = Number(idx);
  if (state === 'running') S.tab[i] = { state, msg, chars, kind };
  else if (state === 'error') S.tab[i] = { state, msg, kind };
  else {
    delete S.tab[i];
    if (kind === 'update' && msg) toast(`「${S.items[i]?.name || ''}」${msg}`, msg === '已更新' ? 'ok' : '');
  }
}

// ---------- 渲染 ----------

const frames = [];
const shownHtml = [];

function render() {
  renderTabs();
  renderFrames();
  renderView();
  renderAuto();
  $('#makeBtn').disabled = S.busy;
  $('#makeBtn').textContent = S.items.length ? '重新出三版' : '出三版';
}

function renderTabs() {
  const box = $('#tabs');
  box.replaceChildren();
  const n = Math.max(S.items.length, 3);
  for (let i = 0; i < n; i++) {
    const it = S.items[i];
    const b = document.createElement('button');
    b.className = 'tab' + (i === S.view ? ' active' : '');
    b.dataset.i = i;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = it ? it.name : `版本 ${i + 1}`;
    b.append(name);
    if (S.selected === i) {
      const badge = document.createElement('span');
      badge.className = 'badge'; badge.textContent = '已选定';
      b.append(badge);
    }
    const p = S.tab[i];
    if (p) {
      const st = document.createElement('span');
      st.className = 'st' + (p.state === 'error' ? ' err' : '');
      st.textContent = p.state === 'error' ? '失败' : (p.kind === 'build' ? '生成中' : '修改中') + (p.chars ? ` ${fmtChars(p.chars)}` : '');
      b.append(st);
    }
    if (!it) b.disabled = true;
    b.onclick = () => { S.view = i; render(); };
    box.append(b);
  }
}

function flashTab(i) {
  requestAnimationFrame(() => {
    const el = $(`#tabs .tab[data-i="${i}"]`);
    if (el) { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
  });
}

function renderFrames() {
  const box = $('#frames');
  S.items.forEach((it, i) => {
    if (!frames[i]) {
      const f = document.createElement('iframe');
      // 不给 allow-same-origin：生成的原型碰不到外层页面
      f.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups');
      f.title = `原型 ${i + 1}`;
      box.append(f);
      frames[i] = f;
    }
    if (shownHtml[i] !== it.html) {
      frames[i].srcdoc = it.html || '';
      shownHtml[i] = it.html;
    }
  });
  for (let i = S.items.length; i < frames.length; i++) {
    if (shownHtml[i]) { frames[i].srcdoc = ''; shownHtml[i] = ''; }
  }
}

function renderView() {
  const it = S.items[S.view];
  frames.forEach((f, i) => { f.hidden = i !== S.view || !S.items[i]?.html; });
  $('#emptyCanvas').hidden = !!(S.items.length || S.directions);

  const p = S.tab[S.view];
  const generating = S.directions || (p?.state === 'running' && !it?.html);
  $('#overlay').hidden = !generating;
  if (S.directions) {
    $('#overlayMsg').textContent = S.directions.msg || '正在定方向…';
    $('#overlaySub').textContent = '大约需要十几秒';
  } else if (generating) {
    $('#overlayMsg').textContent = `正在生成「${it?.name || ''}」`;
    $('#overlaySub').textContent = p.chars ? `已写 ${p.chars.toLocaleString()} 字符` : '模型思考中…';
  }
  const updating = p?.state === 'running' && !!it?.html;
  $('#updating').hidden = !updating;
  if (updating) $('#updatingMsg').textContent = `${p.msg}${p.chars ? ` 已写 ${p.chars.toLocaleString()} 字符` : ''}`;

  $('#bet').textContent = it ? it.bet : '按「出三版」，模型会从讨论里读出 3 种不同理解，各做一个可点的原型。';
  $('#bet').classList.toggle('muted', !it);

  const sel = $('#selectBtn');
  sel.disabled = !it?.html || S.selected === S.view;
  sel.classList.toggle('on', S.selected === S.view && !!it);
  sel.textContent = S.selected === S.view && it ? '✓ 已选定' : '选定这一版';
  $('#openBtn').disabled = !it?.html;
}

function renderAuto() {
  const a = S.auto;
  if (!a) return;
  $('#autoToggle').checked = a.enabled;
  let t;
  if (!a.enabled) t = '已关闭';
  else if (S.selected == null) t = '选定一版后开始';
  else t = `新增 ${Math.max(0, a.new_chars)}/${a.min_chars} 字 · ${fmtSec(a.next_in)} 后检查`;
  $('#autoInfo').textContent = t;
  $('#updateNow').disabled = S.selected == null || S.busy;
}

// ---------- 转录 ----------

function resetLines(text) {
  $('#lines').replaceChildren();
  S.chars = 0;
  if (text && text.trim()) addLines(text, false);
  else {
    const empty = document.createElement('div');
    empty.className = 'empty-lines';
    empty.innerHTML = '开始录音后，讨论会实时出现在这里。<br>没有麦克风也可以点下面的「载入示例讨论」试流程。';
    $('#lines').append(empty);
  }
  $('#charCount').textContent = `${S.chars} 字`;
}

function addLines(text, withTime) {
  const box = $('#lines');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.querySelector('.empty-lines')?.remove();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const div = document.createElement('div');
    div.className = 'line' + (line.startsWith('[反馈]') ? ' fb' : '');
    if (withTime) {
      const t = document.createElement('time');
      t.textContent = hhmm();
      div.append(t);
    }
    div.append(line);
    box.append(div);
    S.chars += line.length + 1;
  }
  $('#charCount').textContent = `${S.chars} 字`;
  if (nearBottom || !withTime) box.scrollTop = box.scrollHeight;
}

// ---------- 三个动作 ----------

$('#makeBtn').onclick = async () => {
  try { await api('/api/make_three'); } catch (e) { toast(e.message, 'error'); }
};

$('#selectBtn').onclick = async () => {
  try { await api('/api/select', { index: S.view }); } catch (e) { toast(e.message, 'error'); }
};

$('#openBtn').onclick = () => {
  const html = S.items[S.view]?.html;
  if (!html) return;
  window.open(URL.createObjectURL(new Blob([html], { type: 'text/html' })), '_blank');
};

async function ensureSelected() {
  if (S.selected != null) return true;
  const it = S.items[S.view];
  if (!it?.html) { toast('先「出三版」，再对其中一版提意见'); return false; }
  await api('/api/select', { index: S.view });
  S.selected = S.view;
  toast(`已选定「${it.name}」，之后的反馈和自动跟进都改这一版`);
  return true;
}

async function sendFeedback(text) {
  text = text.trim();
  if (!text) return;
  try {
    if (!(await ensureSelected())) return;
    const r = await api('/api/feedback', { text });
    if (r.queued) toast('模型正忙，这条反馈排在后面');
  } catch (e) { toast(e.message, 'error'); }
}

$('#fbSend').onclick = () => { sendFeedback($('#fbInput').value); $('#fbInput').value = ''; };
$('#fbInput').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $('#fbSend').click(); }
};

$('#autoToggle').onchange = async (e) => {
  try { await api('/api/settings', { auto_enabled: e.target.checked }); } catch (err) { toast(err.message, 'error'); }
};
$('#updateNow').onclick = async () => {
  try { await api('/api/update_now'); } catch (e) { toast(e.message, 'error'); }
};

$('#resetBtn').onclick = async () => {
  if (!confirm('清空转录和所有原型？')) return;
  try { await api('/api/reset'); } catch (e) { toast(e.message, 'error'); }
};

// ---------- 手动补充 & 示例讨论 ----------

$('#manualInput').onkeydown = async (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  const text = e.target.value.trim();
  if (!text) return;
  e.target.value = '';
  try { await api('/api/text', { text }); } catch (err) { toast(err.message, 'error'); }
};

async function demoLines(part) {
  const r = await fetch(`/demo/${part}.txt`);
  return (await r.text()).split('\n').map((s) => s.trim()).filter(Boolean);
}

$('#demo1').onclick = async () => {
  try {
    await api('/api/text', { text: (await demoLines('part1')).join('\n') });
    toast('已载入示例讨论的前半段，可以点「出三版」了');
  } catch (e) { toast(e.message, 'error'); }
};

let playing = null;
$('#demo2').onclick = async () => {
  const btn = $('#demo2');
  if (playing) { clearInterval(playing); playing = null; btn.textContent = '播放后续讨论'; return; }
  const lines = await demoLines('part2');
  let i = 0;
  btn.textContent = '停止播放';
  toast('模拟会议继续：每 1.5 秒一句。选定一版后，可以看自动跟进怎么改它');
  playing = setInterval(() => {
    if (i >= lines.length) {
      clearInterval(playing); playing = null; btn.textContent = '播放后续讨论';
      toast('后续讨论播放完了');
      return;
    }
    api('/api/text', { text: lines[i++] }).catch((e) => toast(e.message, 'error'));
  }, 1500);
};

// ---------- 录音 ----------

const mic = new Mic();
let rec = null;              // { mode: 'api', ch } | { mode: 'browser', asr, ptt }
let uploads = Promise.resolve();
let pending = 0;
let failures = 0;

$('#recBtn').onclick = async () => {
  if (rec) return stopRec();
  try { await startRec(); } catch (e) { toast(e.message || String(e), 'error'); stopRec(); }
};

async function startRec() {
  if (S.settings.asr_provider === 'api') {
    await mic.open();
    const ch = new Chunker(mic, upload);
    ch.start();
    rec = { mode: 'api', ch };
    failures = 0;
    meterLoop();
  } else {
    if (!BrowserASR.supported()) throw new Error('这个浏览器不支持内置语音识别（可用 Chrome / Edge / Safari），或在「设置」里改用转写 API');
    const asr = new BrowserASR({
      onFinal: (t) => { if (t.trim()) api('/api/text', { text: t }).catch((e) => toast(e.message, 'error')); },
      onInterim: (t) => { $('#interim').textContent = t; },
      onError: (code) => toast(browserAsrErrorText(code), 'error'),
      onEnd: () => { if (rec?.asr === asr && !rec.ptt) stopRec(); },
    });
    asr.start();
    rec = { mode: 'browser', asr, ptt: false };
  }
  renderRec();
}

function stopRec() {
  const r = rec;
  rec = null;
  if (r?.ch) { r.ch.stop(); mic.close(); }
  if (r?.asr) r.asr.stop();
  $('#interim').textContent = '';
  renderRec();
}

function upload(wav) {
  pending++; renderRec();
  uploads = uploads.then(async () => {
    const fd = new FormData();
    fd.append('file', wav, 'chunk.wav');
    try {
      await api('/api/audio', fd);
      failures = 0;
    } catch (e) {
      failures++;
      toast(`转写失败：${e.message}`, 'error');
      if (failures >= 2 && rec?.mode === 'api') { stopRec(); toast('转写连续失败，已停止录音。请在「设置」里检查转写服务', 'error'); }
    } finally { pending--; renderRec(); }
  });
}

function renderRec() {
  const btn = $('#recBtn');
  btn.classList.toggle('on', !!rec);
  btn.querySelector('.label').textContent = rec ? '停止录音' : '开始录音';
  let st = '未录音';
  if (rec?.mode === 'api') st = '录音中 · 转写 API' + (pending ? ` · 转写中 ${pending}` : '');
  else if (rec?.mode === 'browser') st = '录音中 · 浏览器识别';
  else if (pending) st = `转写中 ${pending}`;
  $('#recStatus').textContent = st;
}

function meterLoop() {
  const bar = $('#meterBar');
  const tick = () => {
    bar.style.width = `${Math.min(100, mic.level * 600)}%`;
    if (mic.ctx) requestAnimationFrame(tick); else bar.style.width = '0';
  };
  tick();
}

// ---------- 按住说话 ----------

let ptt = null;   // 当前这次按住的状态

async function pttDown(e) {
  e.preventDefault();
  if (ptt) return;
  if (!S.items.some((it) => it.html)) { toast('先「出三版」，再按住说话提意见'); return; }
  const me = { released: false };
  ptt = me;
  $('#pttBtn').classList.add('on');
  $('#pttBtn').textContent = '🎙 松开发送';
  try {
    if (S.settings.asr_provider === 'api') {
      await mic.open();
      rec?.ch?.pause();                      // 按住期间这段话不进会议转录，只当反馈
      me.clip = new Clip(mic);
      me.clip.start();
      meterLoop();
    } else {
      if (!BrowserASR.supported()) throw new Error('这个浏览器不支持内置语音识别');
      if (rec?.asr) { rec.ptt = true; await rec.asr.stopAndWait(); }
      me.finals = ''; me.interim = '';
      me.asr = new BrowserASR({
        continuous: false,
        onFinal: (t) => { me.finals += t; },
        onInterim: (t) => { if (t) me.interim = t; $('#interim').textContent = t ? `🎙 ${t}` : ''; },
        onError: (code) => toast(browserAsrErrorText(code), 'error'),
        onEnd: () => finishBrowserPtt(me),
      });
      me.asr.start();
    }
  } catch (err) {
    toast(err.message || String(err), 'error');
    resetPtt(me);
    return;
  }
  if (me.released) pttUp();                 // 准备期间就松手了
}

async function pttUp() {
  const me = ptt;
  if (!me || me.done) return;
  me.released = true;
  if (me.clip) {
    me.done = true;
    const wav = me.clip.stop();
    rec?.ch?.resume();
    if (!rec) mic.close();
    resetPtt(me);
    if (!wav) { toast('按住久一点再说'); return; }
    try {
      if (!(await ensureSelected())) return;
      const fd = new FormData();
      fd.append('file', wav, 'feedback.wav');
      const r = await api('/api/feedback_audio', fd);
      toast(`听到：${r.text}`);
    } catch (err) { toast(err.message, 'error'); }
  } else if (me.asr) {
    me.done = true;
    me.asr.stop();                           // 结束后在 onEnd 里发送
  }
}

async function finishBrowserPtt(me) {
  resetPtt(me);
  const text = (me.finals || me.interim).trim();
  if (rec?.asr && rec.ptt) { rec.ptt = false; rec.asr.start(); }
  if (!text) { toast('没听清，请再说一次'); return; }
  toast(`听到：${text}`);
  await sendFeedback(text);
}

function resetPtt(me) {
  if (ptt === me) ptt = null;
  $('#pttBtn').classList.remove('on');
  $('#pttBtn').textContent = '🎙 按住说话';
}

const pttBtn = $('#pttBtn');
pttBtn.addEventListener('pointerdown', pttDown);
pttBtn.addEventListener('pointerup', pttUp);
pttBtn.addEventListener('pointerleave', () => { if (ptt) pttUp(); });
pttBtn.addEventListener('pointercancel', () => { if (ptt) pttUp(); });
pttBtn.addEventListener('contextmenu', (e) => e.preventDefault());

// ---------- 设置（API Key 在这里填） ----------

const LLM_PRESETS = [
  { id: 'anthropic', label: 'Anthropic Claude', provider: 'anthropic', base: '', model: 'claude-opus-5-5', max: '' },
  { id: 'deepseek', label: 'DeepSeek', provider: 'openai', base: 'https://api.deepseek.com', model: 'deepseek-chat', max: '8192' },
  { id: 'qwen', label: '阿里云百炼 · 通义千问', provider: 'openai', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', max: '' },
  { id: 'kimi', label: 'Kimi（Moonshot）', provider: 'openai', base: 'https://api.moonshot.cn/v1', model: '', max: '' },
  { id: 'glm', label: '智谱 GLM', provider: 'openai', base: 'https://open.bigmodel.cn/api/paas/v4', model: '', max: '' },
  { id: 'openai', label: 'OpenAI', provider: 'openai', base: 'https://api.openai.com/v1', model: '', max: '' },
  { id: 'custom', label: '其他 OpenAI 兼容接口（中转 / OpenRouter / 本地 vLLM …）', provider: 'openai' },
];
const ASR_PRESETS = [
  { id: 'siliconflow', label: '硅基流动 · SenseVoice（国内可用）', base: 'https://api.siliconflow.cn/v1', model: 'FunAudioLLM/SenseVoiceSmall' },
  { id: 'openai', label: 'OpenAI Whisper', base: 'https://api.openai.com/v1', model: 'whisper-1' },
  { id: 'groq', label: 'Groq Whisper', base: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3' },
  { id: 'custom', label: '其他 OpenAI 兼容转写接口' },
];

const dlg = $('#settings');
const keyEdits = { llm_api_key: undefined, asr_api_key: undefined };   // undefined = 不修改

function fillSelect(sel, presets) {
  sel.replaceChildren(...presets.map((p) => new Option(p.label, p.id)));
}
fillSelect($('#llmPreset'), LLM_PRESETS);
fillSelect($('#asrPreset'), ASR_PRESETS);

function applySettings(s) {
  S.settings = s;
  $('#keyBanner').hidden = !!(s.llm_api_key_hint || s.llm_env_key);
  if (S.auto) S.auto.enabled = s.auto_enabled;
}

function detectLlmPreset(s) {
  if (s.llm_provider === 'anthropic') return 'anthropic';
  const base = (s.llm_base_url || '').replace(/\/+$/, '');
  return LLM_PRESETS.find((p) => p.provider === 'openai' && p.base && p.base === base)?.id || 'custom';
}

function detectAsrPreset(s) {
  const base = (s.asr_base_url || '').replace(/\/+$/, '');
  return ASR_PRESETS.find((p) => p.base && p.base === base)?.id || 'custom';
}

function keyHint(id, hint, envName) {
  $(`#${id}`).value = '';
  $(`#${id}`).placeholder = hint ? `已保存 ${hint}，留空不修改` : `粘贴 API Key${envName ? `（留空则读环境变量 ${envName}）` : ''}`;
}

function openSettings() {
  const s = S.settings;
  keyEdits.llm_api_key = undefined; keyEdits.asr_api_key = undefined;
  $('#llmPreset').value = detectLlmPreset(s);
  keyHint('llm_api_key', s.llm_api_key_hint, s.llm_provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY');
  $('#llmKeyHint').textContent = s.llm_env_key && !s.llm_api_key_hint ? '检测到环境变量里已有 Key，可以不填' : '';
  for (const k of ['llm_base_url', 'llm_model', 'llm_max_tokens', 'asr_base_url', 'asr_model', 'asr_language', 'auto_interval', 'auto_min_chars']) {
    $(`#${k}`).value = s[k] ?? '';
  }
  $('#llm_effort').value = s.llm_effort || '';
  $('#asrPreset').value = detectAsrPreset(s);
  keyHint('asr_api_key', s.asr_api_key_hint, '');
  $('#asrKeyHint').textContent = '';
  for (const r of document.querySelectorAll('input[name=asr_provider]')) r.checked = r.value === s.asr_provider;
  $('#testResult').textContent = '';
  syncSettingsForm();
  dlg.showModal();
}

function currentLlmProvider() {
  return LLM_PRESETS.find((p) => p.id === $('#llmPreset').value)?.provider || 'openai';
}

function syncSettingsForm() {
  const isClaude = currentLlmProvider() === 'anthropic';
  $('#effortRow').hidden = !isClaude;
  $('#llm_model').placeholder = isClaude ? 'claude-opus-5-5' : '填写服务商控制台里的模型名';
  const asr = document.querySelector('input[name=asr_provider]:checked')?.value;
  $('#asrApiFields').hidden = asr !== 'api';
  $('#asrBrowserNote').hidden = asr === 'api';
}

$('#llmPreset').onchange = () => {
  const p = LLM_PRESETS.find((x) => x.id === $('#llmPreset').value);
  if (p.base !== undefined) $('#llm_base_url').value = p.base;
  if (p.model !== undefined) $('#llm_model').value = p.model;
  if (p.max !== undefined) $('#llm_max_tokens').value = p.max;
  if (p.provider === 'anthropic' && !$('#llm_effort').value) $('#llm_effort').value = 'medium';
  syncSettingsForm();
};
$('#asrPreset').onchange = () => {
  const p = ASR_PRESETS.find((x) => x.id === $('#asrPreset').value);
  if (p.base !== undefined) $('#asr_base_url').value = p.base;
  if (p.model !== undefined) $('#asr_model').value = p.model;
};
for (const r of document.querySelectorAll('input[name=asr_provider]')) r.onchange = syncSettingsForm;

$('#llm_api_key').oninput = (e) => { keyEdits.llm_api_key = e.target.value.trim() || undefined; };
$('#asr_api_key').oninput = (e) => { keyEdits.asr_api_key = e.target.value.trim() || undefined; };
$('#llmKeyClear').onclick = () => { keyEdits.llm_api_key = ''; $('#llm_api_key').value = ''; $('#llm_api_key').placeholder = '保存后清除已保存的 Key'; };
$('#asrKeyClear').onclick = () => { keyEdits.asr_api_key = ''; $('#asr_api_key').value = ''; $('#asr_api_key').placeholder = '保存后清除已保存的 Key'; };

function collectSettings() {
  const patch = {
    llm_provider: currentLlmProvider(),
    llm_base_url: $('#llm_base_url').value.trim(),
    llm_model: $('#llm_model').value.trim(),
    llm_max_tokens: $('#llm_max_tokens').value.trim(),
    llm_effort: $('#llm_effort').value,
    asr_provider: document.querySelector('input[name=asr_provider]:checked')?.value || 'browser',
    asr_base_url: $('#asr_base_url').value.trim(),
    asr_model: $('#asr_model').value.trim(),
    asr_language: $('#asr_language').value.trim(),
    auto_interval: $('#auto_interval').value,
    auto_min_chars: $('#auto_min_chars').value,
  };
  for (const k of Object.keys(keyEdits)) if (keyEdits[k] !== undefined) patch[k] = keyEdits[k];
  return patch;
}

async function saveSettings() {
  const pub = await api('/api/settings', collectSettings());
  applySettings(pub);
  keyEdits.llm_api_key = undefined; keyEdits.asr_api_key = undefined;
  keyHint('llm_api_key', pub.llm_api_key_hint, '');
  keyHint('asr_api_key', pub.asr_api_key_hint, '');
  return pub;
}

$('#settingsForm').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'save') return;     // 取消：直接关
  e.preventDefault();
  try {
    if (rec && document.querySelector('input[name=asr_provider]:checked')?.value !== rec.mode) stopRec();
    await saveSettings();
    dlg.close();
    toast('设置已保存', 'ok');
  } catch (err) { toast(err.message, 'error'); }
});

$('#testBtn').onclick = async () => {
  const out = $('#testResult');
  out.textContent = '保存并测试中…';
  const t0 = performance.now();
  try {
    await saveSettings();
    const r = await api('/api/settings/test');
    out.textContent = `✓ 连通，模型回复「${r.reply}」，用时 ${((performance.now() - t0) / 1000).toFixed(1)} 秒`;
  } catch (err) { out.textContent = `✗ ${err.message}`; }
};

$('#settingsBtn').onclick = openSettings;
$('#keyBannerBtn').onclick = openSettings;

// ---------- 启动 ----------

render();
renderRec();
connect();
