/* 英文單字點讀機 — 手機專用 PWA
 * 目標：
 * 1. 加到主畫面即可離線使用（manifest + service worker）
 * 2. 鎖屏／熄屏仍持續播放（無聲音軌 + Media Session + 語音看門狗）
 * 3. 圖卡匯入：上傳圖片 → OCR 抓英文 → 比對字庫自動配中文 → 存成新主題
 */
"use strict";

/* ========== 資料整理 ========== */
const LEVEL_NAMES = ["國小/國中基礎", "國中進階/高中基礎", "高中常用"];

function pairsOf(flat) {
  const out = [];
  for (let i = 0; i + 1 < flat.length; i += 2) out.push({ en: flat[i], zh: flat[i + 1] });
  return out;
}

function loadCustomThemes() {
  try { return JSON.parse(localStorage.getItem("vocab_custom") || "[]"); }
  catch (e) { return []; }
}
function saveCustomThemes(list) {
  localStorage.setItem("vocab_custom", JSON.stringify(list));
}

function normalizeThemes() {
  const themes = [];
  (window.VOCAB || []).forEach(t => {
    themes.push({
      id: t.id, name: t.name, emoji: t.emoji, group: t.group, custom: false, image: null,
      levels: [
        { name: LEVEL_NAMES[0], words: pairsOf(t.l1 || []) },
        { name: LEVEL_NAMES[1], words: pairsOf(t.l2 || []) },
        { name: LEVEL_NAMES[2], words: pairsOf(t.l3 || []) },
      ].filter(l => l.words.length > 0),
    });
  });
  loadCustomThemes().forEach(t => {
    themes.push({
      id: t.id, name: t.name, emoji: "🖼️", group: "custom", custom: true, image: t.image || null,
      levels: [{ name: "圖卡單字", words: t.words || [] }],
    });
  });
  return themes;
}

let THEMES = normalizeThemes();

// 全字庫字典：給圖卡 OCR 自動配中文用
const DICT = {};
function rebuildDict() {
  THEMES.forEach(t => t.levels.forEach(l => l.words.forEach(w => {
    const k = w.en.toLowerCase();
    if (!DICT[k]) DICT[k] = w.zh;
  })));
}
rebuildDict();

/* ========== 設定 ========== */
const DEFAULT_SETTINGS = { rate: 0.9, gap1: 0.8, gap2: 1.2, loop: false, speakZh: true, wakeLock: false };
let settings = Object.assign({}, DEFAULT_SETTINGS);
try { Object.assign(settings, JSON.parse(localStorage.getItem("vocab_settings") || "{}")); } catch (e) {}
function saveSettings() { localStorage.setItem("vocab_settings", JSON.stringify(settings)); }

/* ========== 語音引擎 ========== */
const synth = window.speechSynthesis;
let voices = [];
let enVoice = null, zhVoice = null;

function pickVoices() {
  voices = synth.getVoices();
  enVoice = voices.find(v => /^en[-_](US|GB)/i.test(v.lang)) || voices.find(v => /^en/i.test(v.lang)) || null;
  zhVoice = voices.find(v => /^zh[-_](TW|HK)/i.test(v.lang)) || voices.find(v => /^zh/i.test(v.lang)) || null;
}
pickVoices();
if (synth.onvoiceschanged !== undefined) synth.onvoiceschanged = pickVoices;

// 重要：utterance 必須保留全域參照，否則 Chrome 會把它回收導致 onend 永遠不觸發
let currentUtterance = null;
let speakGuardTimer = null;

function speak(text, lang, onDone) {
  clearTimeout(speakGuardTimer);
  const u = new SpeechSynthesisUtterance(text);
  u.lang = lang;
  u.rate = settings.rate;
  if (lang.startsWith("en") && enVoice) u.voice = enVoice;
  if (lang.startsWith("zh") && zhVoice) u.voice = zhVoice;

  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(speakGuardTimer);
    onDone && onDone();
  };
  u.onend = finish;
  u.onerror = finish;
  currentUtterance = u;

  // 看門狗：背景時 Android 偶爾吃掉 onend，估一個上限時間強制往下走
  const estMs = Math.max(2000, (text.length * 320) / settings.rate) + 3000;
  speakGuardTimer = setTimeout(() => {
    try { synth.cancel(); } catch (e) {}
    finish();
  }, estMs);

  try { synth.speak(u); } catch (e) { finish(); }
}

/* ========== 播放器（狀態機） ========== */
const player = {
  queue: [],      // [{en, zh}]
  title: "",
  idx: 0,
  playing: false,
  paused: false,
  token: 0,       // 換 token 讓舊的播放鏈立即失效，確保不亂跳
  stepTimer: null,
};

function playerAlive(token) { return player.playing && !player.paused && token === player.token; }

function schedule(token, ms, fn) {
  clearTimeout(player.stepTimer);
  player.stepTimer = setTimeout(() => { if (playerAlive(token)) fn(); }, ms);
}

function startQueue(words, title, startIdx) {
  if (!words.length) return;
  player.queue = words;
  player.title = title;
  player.idx = startIdx || 0;
  player.playing = true;
  player.paused = false;
  player.token++;
  startKeepAlive();
  updatePlayerBar();
  step(player.token);
}

function step(token) {
  if (!playerAlive(token)) return;
  if (player.idx >= player.queue.length) {
    if (settings.loop) { player.idx = 0; }
    else { stopPlayback(); return; }
  }
  const w = player.queue[player.idx];
  updatePlayerBar();
  updateMediaSession(w);
  highlightWord(w);

  speak(w.en, "en-US", () => {
    if (!playerAlive(token)) return;
    if (settings.speakZh && w.zh) {
      schedule(token, settings.gap1 * 1000, () => {
        speak(w.zh, "zh-TW", () => {
          if (!playerAlive(token)) return;
          schedule(token, settings.gap2 * 1000, () => { player.idx++; step(token); });
        });
      });
    } else {
      schedule(token, settings.gap2 * 1000, () => { player.idx++; step(token); });
    }
  });
}

function stopPlayback() {
  player.playing = false;
  player.paused = false;
  player.token++;
  clearTimeout(player.stepTimer);
  clearTimeout(speakGuardTimer);
  try { synth.cancel(); } catch (e) {}
  stopKeepAlive();
  highlightWord(null);
  updatePlayerBar();
}

function pausePlayback() {
  if (!player.playing || player.paused) return;
  player.paused = true;
  player.token++;
  clearTimeout(player.stepTimer);
  clearTimeout(speakGuardTimer);
  try { synth.cancel(); } catch (e) {}
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
  updatePlayerBar();
}

function resumePlayback() {
  if (!player.playing || !player.paused) return;
  player.paused = false;
  player.token++;
  startKeepAlive();
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
  updatePlayerBar();
  step(player.token);
}

function skip(delta) {
  if (!player.playing) return;
  player.idx = Math.min(Math.max(0, player.idx + delta), player.queue.length - 1);
  player.paused = false;
  player.token++;
  clearTimeout(player.stepTimer);
  try { synth.cancel(); } catch (e) {}
  step(player.token);
}

/* ========== 背景播放維持（核心） ==========
 * Android 鎖屏後會凍結分頁計時器並收回 TTS。對策：
 * 1. 播一條「無聲循環音軌」→ 分頁被視為正在播放媒體，計時器不被強力節流
 * 2. 註冊 Media Session → 鎖屏出現媒體通知，Android 當成音樂 App 對待
 * 3. 心跳 resume() → Chrome 的 speechSynthesis 在背景會被 pause，定時喚醒
 */
const silentAudio = document.getElementById("silentAudio");
let heartbeatTimer = null;
let wakeLockObj = null;

function makeSilentWavURI(seconds) {
  const sampleRate = 8000;
  const numSamples = sampleRate * seconds;
  const buf = new ArrayBuffer(44 + numSamples * 2);
  const v = new DataView(buf);
  const wStr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  wStr(0, "RIFF"); v.setUint32(4, 36 + numSamples * 2, true); wStr(8, "WAVE");
  wStr(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  wStr(36, "data"); v.setUint32(40, numSamples * 2, true);
  // 樣本全 0 = 無聲
  let bin = "";
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 4096) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 4096));
  return "data:audio/wav;base64," + btoa(bin);
}
silentAudio.src = makeSilentWavURI(10);
silentAudio.volume = 0.01;

function startKeepAlive() {
  silentAudio.play().catch(() => {});
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
  requestWakeLockIfEnabled();
  clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => {
    if (!player.playing || player.paused) return;
    // Chrome 背景會把 TTS 置於 paused 狀態，戳一下讓它繼續
    try { if (synth.paused) synth.resume(); } catch (e) {}
    if (silentAudio.paused) silentAudio.play().catch(() => {});
  }, 5000);
}

function stopKeepAlive() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  silentAudio.pause();
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "none";
  releaseWakeLock();
}

function updateMediaSession(w) {
  if (!("mediaSession" in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: w ? w.en : "英文單字點讀機",
      artist: w ? w.zh : "",
      album: player.title || "英文單字點讀機",
    });
    navigator.mediaSession.playbackState = "playing";
  } catch (e) {}
}

function setupMediaSessionHandlers() {
  if (!("mediaSession" in navigator)) return;
  const ms = navigator.mediaSession;
  try {
    ms.setActionHandler("play", resumePlayback);
    ms.setActionHandler("pause", pausePlayback);
    ms.setActionHandler("nexttrack", () => skip(1));
    ms.setActionHandler("previoustrack", () => skip(-1));
    ms.setActionHandler("stop", stopPlayback);
  } catch (e) {}
}
setupMediaSessionHandlers();

async function requestWakeLockIfEnabled() {
  if (!settings.wakeLock || !("wakeLock" in navigator)) return;
  try { wakeLockObj = await navigator.wakeLock.request("screen"); } catch (e) {}
}
function releaseWakeLock() {
  if (wakeLockObj) { wakeLockObj.release().catch(() => {}); wakeLockObj = null; }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && player.playing && !player.paused) {
    requestWakeLockIfEnabled();
    try { if (synth.paused) synth.resume(); } catch (e) {}
  }
});

/* ========== UI：畫面切換 ========== */
const $ = id => document.getElementById(id);
const views = { home: $("homeView"), theme: $("themeView"), import: $("importView") };
let currentTheme = null;
let currentLevel = 0;

function showView(name) {
  Object.entries(views).forEach(([k, el]) => el.classList.toggle("hidden", k !== name));
  window.scrollTo(0, 0);
}

/* ========== UI：首頁 ========== */
function themeWordCount(t) { return t.levels.reduce((s, l) => s + l.words.length, 0); }

function renderHome() {
  THEMES = normalizeThemes();
  rebuildDict();
  const core = THEMES.filter(t => t.group === "core");
  const pics = THEMES.filter(t => t.group === "pic");
  const custom = THEMES.filter(t => t.custom);
  const total = THEMES.reduce((s, t) => s + themeWordCount(t), 0);
  $("statsBar").textContent = `共 ${THEMES.length} 個主題、${total} 個單字`;

  const card = t => {
    const div = document.createElement("div");
    div.className = "theme-card";
    div.innerHTML = `<span class="emoji">${t.emoji}</span><span class="name">${t.name}</span><span class="count">${themeWordCount(t)} 個單字</span>`;
    div.onclick = () => openTheme(t.id);
    return div;
  };
  const fill = (el, list) => { el.innerHTML = ""; list.forEach(t => el.appendChild(card(t))); };
  fill($("coreThemeGrid"), core);
  fill($("picThemeGrid"), pics);
  fill($("customThemeGrid"), custom);
  $("customTitle").classList.toggle("hidden", custom.length === 0);
}

/* ========== UI：主題內頁 ========== */
function openTheme(id) {
  currentTheme = THEMES.find(t => t.id === id);
  if (!currentTheme) return;
  currentLevel = 0;
  $("themeTitle").textContent = `${currentTheme.emoji} ${currentTheme.name}`;
  $("btnThemeDelete").classList.toggle("hidden", !currentTheme.custom);
  const imgWrap = $("themeImageWrap");
  if (currentTheme.image) { $("themeImage").src = currentTheme.image; imgWrap.classList.remove("hidden"); }
  else imgWrap.classList.add("hidden");
  renderLevelTabs();
  renderWordList();
  showView("theme");
}

function renderLevelTabs() {
  const tabs = $("levelTabs");
  tabs.innerHTML = "";
  currentTheme.levels.forEach((l, i) => {
    const b = document.createElement("button");
    b.className = "level-tab" + (i === currentLevel ? " active" : "");
    b.textContent = `${l.name}（${l.words.length}）`;
    b.onclick = () => { currentLevel = i; renderLevelTabs(); renderWordList(); };
    tabs.appendChild(b);
  });
}

function renderWordList() {
  const list = $("wordList");
  list.innerHTML = "";
  currentTheme.levels[currentLevel].words.forEach((w, i) => {
    const div = document.createElement("div");
    div.className = "word-item";
    div.dataset.en = w.en;
    div.innerHTML = `<span class="w-idx">${i + 1}</span><span class="w-en">${w.en}</span><span class="w-zh">${w.zh}</span>`;
    div.onclick = () => startQueue([w], currentTheme.name, 0); // 點單字：唸這個字（英→中）
    list.appendChild(div);
  });
}

function highlightWord(w) {
  document.querySelectorAll(".word-item.playing").forEach(el => el.classList.remove("playing"));
  if (!w) return;
  const el = document.querySelector(`.word-item[data-en="${CSS.escape(w.en)}"]`);
  if (el) { el.classList.add("playing"); el.scrollIntoView({ block: "center", behavior: "smooth" }); }
}

/* ========== UI：播放列 ========== */
function updatePlayerBar() {
  const bar = $("playerBar");
  if (!player.playing) { bar.classList.add("hidden"); return; }
  bar.classList.remove("hidden");
  const w = player.queue[Math.min(player.idx, player.queue.length - 1)];
  $("playerEn").textContent = w ? w.en : "—";
  $("playerZh").textContent = w ? w.zh : "";
  $("playerProgress").textContent = `${Math.min(player.idx + 1, player.queue.length)}/${player.queue.length}`;
  $("btnPauseResume").textContent = player.paused ? "▶" : "⏸";
}

/* ========== 圖卡匯入（OCR） ========== */
const TESSERACT_CDN = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
let importImageDataURL = null;
let importRows = []; // {en, zh, auto}

function resetImportView() {
  importImageDataURL = null;
  importRows = [];
  $("importPreview").classList.add("hidden");
  $("uploadHint").classList.remove("hidden");
  $("btnRunOCR").classList.add("hidden");
  $("ocrStatus").classList.add("hidden");
  $("importWordRows").innerHTML = "";
  $("importThemeName").value = "";
  $("bulkInput").value = "";
  $("fileInput").value = "";
}

function loadScript(src) {
  return new Promise((res, rej) => {
    if (window.Tesseract) return res();
    const s = document.createElement("script");
    s.src = src; s.onload = res; s.onerror = () => rej(new Error("載入 OCR 引擎失敗"));
    document.head.appendChild(s);
  });
}

function fileToResizedDataURL(file, maxSide) {
  return new Promise((res, rej) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      res(c.toDataURL("image/jpeg", 0.82));
    };
    img.onerror = rej;
    img.src = url;
  });
}

async function runOCR() {
  const status = $("ocrStatus");
  status.classList.remove("hidden");
  status.textContent = "⏳ 載入辨識引擎…（第一次需要網路，之後會離線快取）";
  try {
    await loadScript(TESSERACT_CDN);
    status.textContent = "🔍 辨識中，請稍候…";
    const worker = await window.Tesseract.createWorker("eng", 1, {
      logger: m => {
        if (m.status === "recognizing text") status.textContent = `🔍 辨識中… ${Math.round(m.progress * 100)}%`;
      },
    });
    const { data } = await worker.recognize(importImageDataURL);
    await worker.terminate();

    const seen = new Set();
    const words = [];
    (data.text.match(/[A-Za-z][A-Za-z''-]{1,}/g) || []).forEach(raw => {
      const w = raw.toLowerCase().replace(/^[-']+|[-']+$/g, "");
      if (w.length < 2 || seen.has(w)) return;
      seen.add(w);
      words.push(w);
    });
    if (!words.length) {
      status.textContent = "😥 沒有辨識到英文單字，可以換張更清晰的照片，或直接在下方手動輸入。";
    } else {
      status.textContent = `✅ 辨識到 ${words.length} 個英文單字！綠色＝已從字庫自動配好中文，空白的請自行補上。`;
    }
    importRows = words.map(w => ({ en: w, zh: DICT[w] || "", auto: !!DICT[w] }));
    renderImportRows();
  } catch (e) {
    status.textContent = "❌ 辨識失敗：" + e.message + "。仍可在下方手動輸入單字。";
  }
}

function renderImportRows() {
  const box = $("importWordRows");
  box.innerHTML = "";
  importRows.forEach((r, i) => {
    const row = document.createElement("div");
    row.className = "import-row";
    row.innerHTML = `
      <input class="in-en" value="${r.en.replace(/"/g, "&quot;")}" placeholder="英文">
      <input class="in-zh ${r.auto ? "auto" : ""}" value="${(r.zh || "").replace(/"/g, "&quot;")}" placeholder="中文">
      <button class="del-row">✕</button>`;
    row.querySelector(".in-en").oninput = e => { r.en = e.target.value.trim(); };
    row.querySelector(".in-zh").oninput = e => { r.zh = e.target.value.trim(); r.auto = false; e.target.classList.remove("auto"); };
    row.querySelector(".del-row").onclick = () => { importRows.splice(i, 1); renderImportRows(); };
    box.appendChild(row);
  });
}

function saveImportedTheme() {
  const name = $("importThemeName").value.trim();
  const words = importRows.filter(r => r.en).map(r => ({ en: r.en, zh: r.zh || "" }));
  if (!name) { alert("請先幫這個主題取個名字！"); return; }
  if (!words.length) { alert("清單是空的，請至少加入一個單字。"); return; }
  const list = loadCustomThemes();
  list.push({ id: "custom_" + Date.now(), name, image: importImageDataURL, words });
  try {
    saveCustomThemes(list);
  } catch (e) {
    // localStorage 滿了：改成不存圖片再試一次
    list[list.length - 1].image = null;
    try { saveCustomThemes(list); alert("空間不足，圖片沒有存下來，但單字已儲存。"); }
    catch (e2) { alert("儲存失敗：空間不足。請先刪除一些舊的圖卡主題。"); return; }
  }
  renderHome();
  resetImportView();
  showView("home");
}

/* ========== 設定面板 ========== */
function syncSettingsUI() {
  $("setRate").value = settings.rate;
  $("rateVal").textContent = "×" + settings.rate;
  $("setGap1").value = settings.gap1;
  $("gap1Val").textContent = settings.gap1;
  $("setGap2").value = settings.gap2;
  $("gap2Val").textContent = settings.gap2;
  $("setLoop").checked = settings.loop;
  $("setSpeakZh").checked = settings.speakZh;
  $("setWakeLock").checked = settings.wakeLock;
}

function bindSettings() {
  $("setRate").oninput = e => { settings.rate = parseFloat(e.target.value); $("rateVal").textContent = "×" + settings.rate; saveSettings(); };
  $("setGap1").oninput = e => { settings.gap1 = parseFloat(e.target.value); $("gap1Val").textContent = settings.gap1; saveSettings(); };
  $("setGap2").oninput = e => { settings.gap2 = parseFloat(e.target.value); $("gap2Val").textContent = settings.gap2; saveSettings(); };
  $("setLoop").onchange = e => { settings.loop = e.target.checked; saveSettings(); };
  $("setSpeakZh").onchange = e => { settings.speakZh = e.target.checked; saveSettings(); };
  $("setWakeLock").onchange = e => {
    settings.wakeLock = e.target.checked; saveSettings();
    if (settings.wakeLock && player.playing) requestWakeLockIfEnabled(); else releaseWakeLock();
  };
}

/* ========== PWA：安裝 + Service Worker ========== */
let deferredInstallPrompt = null;
window.addEventListener("beforeinstallprompt", e => {
  e.preventDefault();
  deferredInstallPrompt = e;
  $("installBanner").classList.remove("hidden");
});
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
}

/* ========== 事件綁定 ========== */
function bindEvents() {
  $("btnBack").onclick = () => showView("home");
  $("btnImport").onclick = () => { resetImportView(); showView("import"); };
  $("btnImportBack").onclick = () => showView("home");
  $("btnSettings").onclick = () => { syncSettingsUI(); $("settingsModal").classList.remove("hidden"); };
  $("btnGuide").onclick = () => $("guideModal").classList.remove("hidden");
  document.querySelectorAll("[data-close]").forEach(b => b.onclick = () => $(b.dataset.close).classList.add("hidden"));
  document.querySelectorAll(".modal").forEach(m => m.onclick = e => { if (e.target === m) m.classList.add("hidden"); });

  $("btnPlayLevel").onclick = () => startQueue(currentTheme.levels[currentLevel].words.slice(), `${currentTheme.name}・${currentTheme.levels[currentLevel].name}`, 0);
  $("btnPlayTheme").onclick = () => {
    const all = currentTheme.levels.flatMap(l => l.words);
    startQueue(all, currentTheme.name, 0);
  };
  $("btnThemeDelete").onclick = () => {
    if (!currentTheme.custom) return;
    if (!confirm(`確定要刪除「${currentTheme.name}」這個主題嗎？`)) return;
    saveCustomThemes(loadCustomThemes().filter(t => t.id !== currentTheme.id));
    renderHome();
    showView("home");
  };

  $("btnPauseResume").onclick = () => player.paused ? resumePlayback() : pausePlayback();
  $("btnStop").onclick = stopPlayback;
  $("btnPrev").onclick = () => skip(-1);
  $("btnNext").onclick = () => skip(1);

  $("btnInstall").onclick = async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    $("installBanner").classList.add("hidden");
  };
  $("btnInstallClose").onclick = () => $("installBanner").classList.add("hidden");

  $("fileInput").onchange = async e => {
    const file = e.target.files[0];
    if (!file) return;
    importImageDataURL = await fileToResizedDataURL(file, 1280);
    const prev = $("importPreview");
    prev.src = importImageDataURL;
    prev.classList.remove("hidden");
    $("uploadHint").classList.add("hidden");
    $("btnRunOCR").classList.remove("hidden");
  };
  $("uploadBox").onclick = e => { if (e.target.id !== "fileInput") { e.preventDefault(); $("fileInput").click(); } };
  $("btnRunOCR").onclick = runOCR;
  $("btnAddRow").onclick = () => { importRows.push({ en: "", zh: "", auto: false }); renderImportRows(); };
  $("btnBulkAdd").onclick = () => {
    $("bulkInput").value.split(/\n+/).forEach(line => {
      const m = line.split(/[,，\t]/);
      const en = (m[0] || "").trim();
      if (!en) return;
      importRows.push({ en, zh: (m[1] || "").trim() || DICT[en.toLowerCase()] || "", auto: false });
    });
    $("bulkInput").value = "";
    renderImportRows();
  };
  $("btnSaveTheme").onclick = saveImportedTheme;
}

/* ========== 啟動 ========== */
bindEvents();
bindSettings();
renderHome();
showView("home");
