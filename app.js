"use strict";
/* REPS PWA (試作 v1)
   データ保全の設計:
   - 記録は IndexedDB に保存（localStorage は使わない）
   - 起動時にデータを初期値で上書きしない。テンプレ投入は「設定が空の時だけ」
   - DB の版管理: 形式を変える時は DB_VERSION を上げ、onupgradeneeded で移行する
   - 永続化リクエスト (navigator.storage.persist) を初回に送る
   - JSON 書き出し/読み込みでバックアップ可能
*/

const DB_NAME = "reps-pwa";
const DB_VERSION = 1;

/* 現在の A/B メニュー（2026-12-23 時点の最新版。kind: main=メイン種目, acc=補助種目）
   平日短縮版は main 2セット / acc 1セットに自動で減らす */
const DEFAULT_TEMPLATES = {
  A: {
    label: "Aメニュー",
    exercises: [
      { name: "スミスマシンベンチプレス", weight: 40, reps: 8, sets: 3, kind: "main", note: "" },
      { name: "スクワット", weight: 40, reps: 8, sets: 3, kind: "main", note: "" },
      { name: "ラットプルダウン", weight: 42, reps: 12, sets: 3, kind: "main", note: "" },
      { name: "シーテッドロー", weight: 46, reps: 12, sets: 2, kind: "acc", note: "" },
      { name: "ダンベルヒップスラスト", weight: 20, reps: 10, sets: 2, kind: "acc", note: "" },
      { name: "アブドミナル", weight: 37, reps: 15, sets: 2, kind: "acc", note: "" },
      { name: "ダンベルカール", weight: 7, reps: 12, sets: 2, kind: "acc", note: "片手" }
    ]
  },
  B: {
    label: "Bメニュー",
    exercises: [
      { name: "レッグプレス", weight: 111.5, reps: 10, sets: 3, kind: "main", note: "" },
      { name: "ダンベルベンチプレス", weight: 15, reps: 10, sets: 3, kind: "main", note: "片手" },
      { name: "シーテッドロー", weight: 46, reps: 12, sets: 3, kind: "main", note: "" },
      { name: "レッグカール", weight: 36, reps: 12, sets: 2, kind: "acc", note: "" },
      { name: "ダンベルショルダープレス", weight: 9, reps: 12, sets: 2, kind: "acc", note: "片手" },
      { name: "アブドミナル", weight: 37, reps: 15, sets: 2, kind: "acc", note: "" },
      { name: "ダンベルキックバック", weight: 8, reps: 12, sets: 2, kind: "acc", note: "片手" }
    ]
  }
};
const CARDIO = { warmupMin: 15, fullMin: 30, shortMin: 20, speed: "5 km/h", incline: "6%" };

/* ---------- IndexedDB ラッパ ---------- */
let dbPromise = null;
function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      // 移行は「無いストアを作る」だけ。既存データの削除・上書きはここで絶対にしない。
      if (!db.objectStoreNames.contains("sessions")) {
        db.createObjectStore("sessions", { keyPath: "id", autoIncrement: true });
      }
      if (!db.objectStoreNames.contains("settings")) {
        db.createObjectStore("settings", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
function tx(storeNames, mode, fn) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(storeNames, mode);
    const result = fn(t);
    t.oncomplete = () => resolve(result && result.value !== undefined ? result.value : result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}
function getSetting(key) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const req = db.transaction("settings", "readonly").objectStore("settings").get(key);
    req.onsuccess = () => resolve(req.result ? req.result.value : undefined);
    req.onerror = () => reject(req.error);
  }));
}
function putSetting(key, value) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const req = db.transaction("settings", "readwrite").objectStore("settings").put({ key, value });
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  }));
}
function addSession(session) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const req = db.transaction("sessions", "readwrite").objectStore("sessions").add(session);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}
function allSessions() {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const req = db.transaction("sessions", "readonly").objectStore("sessions").getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  }));
}

/* ---------- 状態 ---------- */
let templates = null;      // {A: {...}, B: {...}}
let lastType = null;       // 最後に実施した A/B
let currentWorkout = null; // 実施中のワークアウト {type, variant, date, entries:[{name,note,sets:[{weight,reps,done}]}]}
let timerId = null;
let timerRemain = 0;

/* ---------- ユーティリティ ---------- */
const $ = (sel) => document.querySelector(sel);
function todayStr() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return d.getFullYear() + "-" + m + "-" + day;
}
function fmtDate(s) {
  const d = new Date(s + "T00:00:00");
  const w = ["日", "月", "火", "水", "木", "金", "土"][d.getDay()];
  return (d.getMonth() + 1) + "/" + d.getDate() + "（" + w + "）";
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ---------- 次回の提案 ----------
   前回セッションの実績から、次回の重量・回数を提案する。
   - 全セットを目標回数まで達成 → 増量（ダンベル片手 +1kg / それ以外は 20kg未満 +1kg、20kg以上 +2.5kg）
   - 全セット実施したが回数が目標未達 → 同じ重量で全セット目標回数を狙う
   - セット自体が未完 → 同じ条件で完遂を狙う
   判定にはセッション保存時に記録した target（その日の目標）を使う。
   target の無い古い記録は先頭セットの値を目標とみなす。 */
function weightStep(weight, name, note) {
  if ((note && note.indexOf("片手") >= 0) || (name && name.indexOf("ダンベル") === 0)) return 1;
  return weight < 20 ? 1 : 2.5;
}
function computeSuggestion(lastEntry) {
  if (!lastEntry || !lastEntry.sets || !lastEntry.sets.length) return null;
  const sets = lastEntry.sets;
  const first = sets[0];
  const baseWeight = first.weight || 0;
  if (!baseWeight) return null;
  const target = lastEntry.target || null;
  const targetReps = target ? target.reps : (first.reps || 0);
  const plannedSets = target ? target.sets : sets.length;
  if (!targetReps || !plannedSets) return null;
  const doneSets = sets.filter((s) => s.done);
  const allDone = doneSets.length >= plannedSets;
  const allReps = allDone && doneSets.slice(0, plannedSets).every((s) => (s.reps || 0) >= targetReps);
  if (allReps) {
    const next = Math.round((baseWeight + weightStep(baseWeight, lastEntry.name, lastEntry.note)) * 2) / 2;
    return { kind: "up", weight: next, reps: targetReps, prevWeight: baseWeight, prevReps: targetReps, doneCount: doneSets.length, plannedSets: plannedSets };
  }
  if (allDone) {
    return { kind: "reps", weight: baseWeight, reps: targetReps, prevWeight: baseWeight, prevReps: targetReps, doneCount: doneSets.length, plannedSets: plannedSets };
  }
  return { kind: "complete", weight: baseWeight, reps: targetReps, prevWeight: baseWeight, prevReps: targetReps, doneCount: doneSets.length, plannedSets: plannedSets };
}
async function suggestionsFor(type) {
  const sessions = (await allSessions())
    .filter((s) => s.type === type)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  const latest = {};
  sessions.forEach((s) => (s.entries || []).forEach((e) => { latest[e.name] = e; }));
  const out = {};
  Object.keys(latest).forEach((name) => {
    const sug = computeSuggestion(latest[name]);
    if (sug) out[name] = sug;
  });
  return out;
}
function suggestionShort(sug) {
  if (sug.kind === "up") return sug.weight + "kg に増量（前回 " + sug.prevWeight + "kg 全セット達成）";
  if (sug.kind === "reps") return "同じ " + sug.weight + "kg で全セット " + sug.reps + "回（前回は回数未達あり）";
  return "同じ " + sug.weight + "kg × " + sug.reps + "回を完遂目標（前回 " + sug.doneCount + "/" + sug.plannedSets + " セット）";
}
function suggestionLine(sug) {
  if (sug.kind === "up") return "提案: 前回 " + sug.prevWeight + "kg × " + sug.prevReps + "回を全セット達成 → 今回は " + sug.weight + "kg に増量";
  if (sug.kind === "reps") return "提案: 前回は回数が目標未達 → 今回は同じ " + sug.weight + "kg で全セット " + sug.reps + "回を目標";
  return "提案: 前回 " + sug.doneCount + "/" + sug.plannedSets + " セット → 今回は同じ " + sug.weight + "kg × " + sug.reps + "回で完遂を目標";
}

/* ---------- ワークアウト ---------- */
function buildWorkout(type, variant, sugs) {
  const tpl = templates[type];
  const entries = tpl.exercises.map((ex) => {
    const sug = sugs ? sugs[ex.name] : null;
    const baseWeight = sug ? sug.weight : ex.weight;
    const baseReps = sug ? sug.reps : ex.reps;
    let sets = ex.sets;
    if (variant === "short") sets = ex.kind === "main" ? Math.min(2, sets) : 1;
    const arr = [];
    for (let i = 0; i < sets; i++) arr.push({ weight: baseWeight, reps: baseReps, done: false });
    return {
      name: ex.name, note: ex.note, kind: ex.kind, sets: arr,
      target: { weight: baseWeight, reps: baseReps, sets: arr.length },
      suggestion: sug || null
    };
  });
  return {
    type, variant, date: todayStr(), entries,
    cardio: { warmupMin: CARDIO.warmupMin, mainMin: variant === "short" ? CARDIO.shortMin : CARDIO.fullMin, done: false }
  };
}
function renderHome() {
  const next = lastType === "A" ? "B" : "A";
  $("#next-label").textContent = "次は " + next + "メニュー";
  const sel = $("#type-select");
  if (sel) sel.value = next;
  $("#home-note").textContent = lastType
    ? "前回は " + lastType + "メニューでした"
    : "まだ記録がありません。Aメニューから始めましょう";
  refreshSuggestions();
}
async function refreshSuggestions() {
  const card = $("#suggest-card");
  const box = $("#suggest-list");
  if (!card || !box) return;
  const sel = $("#type-select");
  const type = sel ? sel.value : (lastType === "A" ? "B" : "A");
  const sugs = await suggestionsFor(type);
  const names = Object.keys(sugs);
  if (!names.length) { card.hidden = true; box.innerHTML = ""; return; }
  box.innerHTML = names.map((name) =>
    "<div class='hist-line'>" + esc(name) + "：" + esc(suggestionShort(sugs[name])) + "</div>"
  ).join("");
  card.hidden = false;
}
function renderWorkout() {
  const w = currentWorkout;
  $("#workout-title").textContent = w.type + "メニュー（" + (w.variant === "short" ? "平日短縮版" : "通常版") + "） " + fmtDate(w.date);
  const box = $("#exercise-list");
  box.innerHTML = "";
  w.entries.forEach((entry, ei) => {
    const card = document.createElement("div");
    card.className = "card";
    const head = document.createElement("div");
    head.className = "ex-head";
    head.innerHTML = "<span class='ex-name'>" + esc(entry.name) + (entry.note ? " <small>" + esc(entry.note) + "</small>" : "") + "</span>";
    card.appendChild(head);
    if (entry.suggestion) {
      const sug = document.createElement("div");
      sug.className = "sug-line";
      sug.textContent = suggestionLine(entry.suggestion);
      card.appendChild(sug);
    }
    entry.sets.forEach((set, si) => {
      const row = document.createElement("div");
      row.className = "set-row" + (set.done ? " done" : "");
      row.innerHTML =
        "<span class='set-no'>SET " + (si + 1) + "</span>" +
        "<label><input type='number' step='0.5' min='0' class='w-in' value='" + set.weight + "'> kg</label>" +
        "<label><input type='number' step='1' min='0' class='r-in' value='" + set.reps + "'> 回</label>" +
        "<button type='button' class='done-btn'>" + (set.done ? "済" : "完了") + "</button>";
      const wIn = row.querySelector(".w-in");
      const rIn = row.querySelector(".r-in");
      wIn.addEventListener("change", () => { set.weight = parseFloat(wIn.value) || 0; });
      rIn.addEventListener("change", () => { set.reps = parseInt(rIn.value, 10) || 0; });
      row.querySelector(".done-btn").addEventListener("click", () => {
        set.done = !set.done;
        if (set.done) startTimer(90);
        renderWorkout();
      });
      card.appendChild(row);
    });
    box.appendChild(card);
  });
  $("#cardio-line").textContent =
    "有酸素: ウォームアップ " + w.cardio.warmupMin + "分 + 本編 " + w.cardio.mainMin + "分（" + CARDIO.speed + " / 傾斜" + CARDIO.incline + "）";
  $("#cardio-check").checked = !!w.cardio.done;
}
function showScreen(id) {
  document.querySelectorAll(".screen").forEach((s) => { s.hidden = s.id !== id; });
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.target === id));
}

/* ---------- タイマー（端末内だけで完結。通知には頼らない） ---------- */
function startTimer(sec) {
  stopTimer();
  timerRemain = sec;
  $("#timer-box").hidden = false;
  updateTimerLabel();
  timerId = setInterval(() => {
    timerRemain -= 1;
    updateTimerLabel();
    if (timerRemain <= 0) {
      stopTimer();
      beep();
      $("#timer-label").textContent = "休憩おわり";
    }
  }, 1000);
}
function stopTimer() {
  if (timerId) { clearInterval(timerId); timerId = null; }
}
function updateTimerLabel() {
  const m = Math.floor(timerRemain / 60);
  const s = String(timerRemain % 60).padStart(2, "0");
  $("#timer-label").textContent = "休憩 " + m + ":" + s;
}
function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain); gain.connect(ctx.destination);
    osc.frequency.value = 880; gain.gain.value = 0.15;
    osc.start();
    setTimeout(() => { osc.stop(); ctx.close(); }, 600);
  } catch (e) { /* 音が出ない環境では無音で終わる */ }
}

/* ---------- 履歴 ---------- */
async function renderHistory() {
  const list = (await allSessions()).sort((a, b) => (a.date < b.date ? 1 : -1));
  const box = $("#history-list");
  box.innerHTML = "";
  if (!list.length) { box.innerHTML = "<p class='muted'>まだ記録がありません</p>"; return; }
  list.forEach((s) => {
    const doneSets = s.entries.reduce((n, e) => n + e.sets.filter((x) => x.done).length, 0);
    const totalSets = s.entries.reduce((n, e) => n + e.sets.length, 0);
    const div = document.createElement("div");
    div.className = "card";
    div.innerHTML = "<div class='ex-head'><span class='ex-name'>" + fmtDate(s.date) + " " + s.type +
      "（" + (s.variant === "short" ? "短縮" : "通常") + "）</span><small>" + doneSets + "/" + totalSets + " セット</small></div>" +
      s.entries.map((e) => {
        const first = e.sets[0];
        return "<div class='hist-line'>" + esc(e.name) + " " + (first ? first.weight + "kg × " + first.reps : "") +
          " × " + e.sets.filter((x) => x.done).length + "セット</div>";
      }).join("");
    box.appendChild(div);
  });
}

/* ---------- バックアップ ---------- */
async function exportData() {
  const data = {
    app: "reps-pwa", version: 1, exportedAt: new Date().toISOString(),
    templates, lastType, sessions: await allSessions()
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "reps-backup-" + todayStr() + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  await putSetting("lastBackup", todayStr());
  renderStorageInfo();
}
function parseSpec(spec) {
  const mMin = /^(\d+)分$/.exec((spec || "").trim());
  if (mMin) return { minutes: parseInt(mMin[1], 10) };
  const w = /([\d.]+)\s*kg/.exec(spec || "");
  const r = /(\d+)\s*回/.exec(spec || "");
  const s = /(\d+)\s*セット/.exec(spec || "");
  return { weight: w ? parseFloat(w[1]) : 0, reps: r ? parseInt(r[1], 10) : 0, sets: s ? parseInt(s[1], 10) : 1 };
}
const CARDIO_NAMES = ["有酸素", "有酸素（前）", "有酸素（後）"];
/* REPSスペースの状態JSON（plans/logs/sessionPlans形式）をPWA形式へ変換する。
   テンプレは変換しない（スペースの予定表は種目の取り違えを含む日があるため、PWA側の現行テンプレを維持）。 */
function convertSpaceState(state) {
  const logs = state.logs || {};
  const sPlans = state.sessionPlans || {};
  const sessions = [];
  Object.keys(logs).sort().forEach((date) => {
    const log = logs[date];
    const planRows = sPlans[date] || [];
    const planNames = planRows.map((r) => r[0]);
    const isShort = planRows.some((r) => String(r[2] || "").includes("平日短縮版"));
    const entries = [];
    let warmup = 15, mainMin = 30;
    const exercises = log.exercises || null;
    const setsData = log.setsData || {};
    if (exercises) {
      exercises.forEach((row, i) => {
        if (!row) return;
        // 初期の記録は [種目名, 重量, 回数, セット数] 形式
        if (row[0] && row[0] !== "1" && isNaN(parseFloat(row[0]))) {
          const nm = row[0];
          const wm = /[\d.]+/.exec(row[1] || "");
          const w = wm ? parseFloat(wm[0]) : 0;
          const reps = parseInt(row[2], 10) || 0;
          const count = parseInt(row[3], 10) || 1;
          if (CARDIO_NAMES.includes(nm)) { if (reps) mainMin = reps; return; }
          if (!w && !reps) return;
          const sets = [];
          for (let k = 0; k < count; k++) sets.push({ weight: w, reps: reps, done: true });
          entries.push({ name: nm, note: "", kind: "main", sets: sets });
          return;
        }
        const name = i < planNames.length ? planNames[i] : "種目" + (i + 1);
        if (CARDIO_NAMES.includes(name)) {
          const spec = planRows[i] ? parseSpec(planRows[i][1]) : {};
          if (spec.minutes) { if (name === "有酸素（前）") warmup = spec.minutes; else mainMin = spec.minutes; }
          return;
        }
        const doneFlag = row[0] === "1";
        let sets = [];
        if (setsData[String(i)]) {
          sets = setsData[String(i)].map((s) => ({ weight: parseFloat(s.w) || 0, reps: parseInt(s.r, 10) || 0, done: doneFlag }));
        } else {
          const w = parseFloat(row[1]) || 0;
          const reps = parseInt(row[2], 10) || 0;
          const count = parseInt(row[3], 10) || 1;
          if (!w && !reps) return;
          for (let k = 0; k < count; k++) sets.push({ weight: w, reps: reps, done: doneFlag });
        }
        if (sets.length) entries.push({ name: name, note: "", kind: "main", sets: sets });
      });
    }
    sessions.push({
      date: date, type: log.type || "", variant: isShort ? "short" : "full",
      entries: entries, cardio: { warmupMin: warmup, mainMin: mainMin, done: !!log.done },
      note: log.note || "", savedAt: date + "T00:00:00.000Z"
    });
  });
  let lastType = null;
  Object.keys(logs).sort().forEach((d) => { if (logs[d].type === "A" || logs[d].type === "B") lastType = logs[d].type; });
  return { app: "reps-pwa", version: 1, convertedFrom: "reps-space-state", lastType: lastType, sessions: sessions };
}
async function importData(file) {
  const text = await file.text();
  let data = JSON.parse(text);
  if (data && data.logs && data.plans) data = convertSpaceState(data); // スペース形式なら変換して取り込む
  if (data.app !== "reps-pwa" || !data.sessions) throw new Error("REPSのバックアップではありません");
  // 既存データは消さず、日付+種別が同じものは重複として避けて追加する
  const existing = await allSessions();
  const keys = new Set(existing.map((s) => s.date + "|" + s.type + "|" + s.variant));
  let added = 0;
  for (const s of data.sessions) {
    const k = s.date + "|" + s.type + "|" + s.variant;
    if (!keys.has(k)) {
      const copy = { ...s }; delete copy.id;
      await addSession(copy); added++;
    }
  }
  if (data.templates && Object.keys(data.templates).length) { templates = data.templates; await putSetting("templates", templates); }
  if (data.lastType) { lastType = data.lastType; await putSetting("lastType", lastType); }
  return added;
}

/* ---------- 保存状態の表示 ---------- */
async function renderStorageInfo() {
  let persistText = "不明";
  try {
    if (navigator.storage && navigator.storage.persisted) {
      persistText = (await navigator.storage.persisted()) ? "永続化OK（OSに消されにくい）" : "ベストエフォート（永続化が未許可）";
    }
  } catch (e) { /* 表示だけなので握りつぶす */ }
  let sizeText = "";
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      sizeText = " / 使用量 約 " + Math.max(1, Math.round((est.usage || 0) / 1024)) + " KB";
    }
  } catch (e) { /* 同上 */ }
  const lastBackup = await getSetting("lastBackup");
  $("#storage-info").textContent = "保存状態: " + persistText + sizeText + " / 最終バックアップ: " + (lastBackup || "まだ");
}

/* ---------- 初期化 ---------- */
async function init() {
  await openDB();
  // テンプレは「保存済みが無い時だけ」初期値を入れる。既存データの上書きはしない。
  templates = await getSetting("templates");
  if (!templates) {
    templates = JSON.parse(JSON.stringify(DEFAULT_TEMPLATES));
    await putSetting("templates", templates);
  }
  lastType = (await getSetting("lastType")) || null;
  if (navigator.storage && navigator.storage.persist) {
    try { await navigator.storage.persist(); } catch (e) { /* 許可されなくても続行 */ }
  }
  renderHome();
  renderStorageInfo();

  document.querySelectorAll(".tab-btn").forEach((b) => {
    b.addEventListener("click", () => {
      showScreen(b.dataset.target);
      if (b.dataset.target === "screen-history") renderHistory();
      if (b.dataset.target === "screen-settings") renderStorageInfo();
    });
  });
  $("#start-full").addEventListener("click", async () => {
    const type = $("#type-select").value;
    currentWorkout = buildWorkout(type, "full", await suggestionsFor(type));
    renderWorkout(); showScreen("screen-workout");
  });
  $("#start-short").addEventListener("click", async () => {
    const type = $("#type-select").value;
    currentWorkout = buildWorkout(type, "short", await suggestionsFor(type));
    renderWorkout(); showScreen("screen-workout");
  });
  $("#type-select").addEventListener("change", refreshSuggestions);
  $("#cardio-check").addEventListener("change", (e) => { if (currentWorkout) currentWorkout.cardio.done = e.target.checked; });
  $("#timer-stop").addEventListener("click", () => { stopTimer(); $("#timer-box").hidden = true; });
  $("#finish-btn").addEventListener("click", async () => {
    if (!currentWorkout) return;
    const saveAsTemplate = $("#save-template").checked;
    const session = { ...currentWorkout, savedAt: new Date().toISOString() };
    await addSession(session);
    lastType = currentWorkout.type;
    await putSetting("lastType", lastType);
    if (saveAsTemplate) {
      // 今回の実績（重量・回数・セット数）を次回のテンプレにする
      templates[currentWorkout.type].exercises = currentWorkout.entries.map((e) => ({
        name: e.name, note: e.note, kind: e.kind,
        weight: e.sets[0] ? e.sets[0].weight : 0,
        reps: e.sets[0] ? e.sets[0].reps : 0,
        sets: e.sets.length
      }));
      await putSetting("templates", templates);
    }
    currentWorkout = null;
    renderHome();
    showScreen("screen-home");
    alert("記録しました");
  });
  $("#export-btn").addEventListener("click", exportData);
  $("#import-file").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const added = await importData(file);
      alert("読み込みました（新規 " + added + " 件）");
      renderHome(); renderStorageInfo();
    } catch (err) {
      alert("読み込みに失敗しました: " + err.message);
    }
    e.target.value = "";
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => { /* file:// 等では登録できない */ });
  }
}
document.addEventListener("DOMContentLoaded", init);
