// ===== Налаштування =====
const STOCKFISH_URL = "https://cdnjs.cloudflare.com/ajax/libs/stockfish.js/10.0.2/stockfish.js";

// skill — сила Stockfish (0–20), time — час на роздуми (мс), depth — глибина запасного ШІ
const LEVELS = {
  easy:   { skill: 1,  time: 150,  depth: 1 },
  medium: { skill: 8,  time: 500,  depth: 2 },
  hard:   { skill: 20, time: 1200, depth: 3 },
};

// Фігури однакові для обох кольорів, колір задає CSS. \uFE0E — щоб не було емодзі.
const GLYPH = { k: "♚\uFE0E", q: "♛\uFE0E", r: "♜\uFE0E", b: "♝\uFE0E", n: "♞\uFE0E", p: "♟\uFE0E" };
const FILES = "abcdefgh";

// ===== Стан =====
const game = new Chess();           // chess.js: правила гри
let playerColor = "w";
let selected = null;                // вибране поле, напр. "e2"
let targets = [];                   // можливі ходи з вибраного поля
let lastMove = null;
let thinking = false;
let gameId = 0;                     // щоб ігнорувати застарілі відповіді рушія

let engine = null;                  // Stockfish (Web Worker)
let engineReady = false;

// ===== Елементи сторінки =====
const boardEl = document.getElementById("board");
const statusEl = document.getElementById("status");
const movesEl = document.getElementById("moves");
const colorEl = document.getElementById("color");
const levelEl = document.getElementById("level");
const capTop = document.getElementById("cap-top");
const capBottom = document.getElementById("cap-bottom");
const evalBar = document.getElementById("evalbar");
const evalWhite = document.getElementById("eval-white");
const evalLabel = document.getElementById("eval-label");
const evalBtn = document.getElementById("eval-toggle");
const accuracyEl = document.getElementById("accuracy");

// ===== Звуки (створюються в браузері через Web Audio, файли не потрібні) =====
let audioCtx = null;
let soundOn = true;

function getAudio() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) audioCtx = new AC();
  }
  if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}

// Один «стук» фігури об дошку: коротка хвиля шуму + низький тон
function knock(freq, volume, duration, delay = 0) {
  const c = soundOn && getAudio();
  if (!c) return;
  const t = c.currentTime + delay;

  const len = Math.floor(c.sampleRate * duration);
  const buf = c.createBuffer(1, len, c.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3);
  const noise = c.createBufferSource();
  noise.buffer = buf;
  const filter = c.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.value = freq * 5;
  const noiseGain = c.createGain();
  noiseGain.gain.value = volume;
  noise.connect(filter).connect(noiseGain).connect(c.destination);
  noise.start(t);

  const osc = c.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(freq, t);
  osc.frequency.exponentialRampToValueAtTime(freq * 0.5, t + duration);
  const oscGain = c.createGain();
  oscGain.gain.setValueAtTime(volume, t);
  oscGain.gain.exponentialRampToValueAtTime(0.001, t + duration);
  osc.connect(oscGain).connect(c.destination);
  osc.start(t);
  osc.stop(t + duration);
}

function beep(freq, duration, delay) {
  const c = soundOn && getAudio();
  if (!c) return;
  const t = c.currentTime + delay;
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = "triangle";
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.25, t);
  gain.gain.exponentialRampToValueAtTime(0.001, t + duration);
  osc.connect(gain).connect(c.destination);
  osc.start(t);
  osc.stop(t + duration);
}

function playMoveSound(move) {
  if (!move) return;
  if (move.san.includes("#")) {                    // мат
    knock(150, 0.9, 0.14);
    beep(523, 0.25, 0.15); beep(392, 0.25, 0.35); beep(262, 0.5, 0.55);
  } else if (move.flags.includes("k") || move.flags.includes("q")) {   // рокіровка
    knock(190, 0.5, 0.09); knock(170, 0.5, 0.09, 0.14);
  } else if (move.flags.includes("c") || move.flags.includes("e")) {   // взяття
    knock(140, 0.9, 0.14);
    knock(200, 0.4, 0.07, 0.05);
  } else {
    knock(190, 0.55, 0.09);                        // звичайний хід
  }
  if (move.san.includes("+")) beep(880, 0.18, 0.12);   // шах
}

// ===== Stockfish =====
// Браузер не дозволяє запускати Worker напряму з іншого сайту,
// тому завантажуємо код як текст і створюємо Worker з Blob.
let stockfishUrl = null;
async function getStockfishUrl() {
  if (!stockfishUrl) {
    const res = await fetch(STOCKFISH_URL);
    if (!res.ok) throw new Error("download failed");
    const blob = new Blob([await res.text()], { type: "application/javascript" });
    stockfishUrl = URL.createObjectURL(blob);
  }
  return stockfishUrl;
}

async function initEngine() {
  try {
    engine = new Worker(await getStockfishUrl());
    engine.onmessage = (e) => onEngineMessage(String(e.data));
    engine.postMessage("uci");
  } catch (err) {
    console.warn("Stockfish не завантажився, працює простий ШІ", err);
    engine = null;
    engineReady = false;
    updateStatus();
  }
}

function onEngineMessage(line) {
  if (line === "uciok") engine.postMessage("isready");
  else if (line === "readyok") { engineReady = true; updateStatus(); }
  else if (line.startsWith("bestmove")) {
    const uci = line.split(" ")[1];
    if (!uci || uci === "(none)") return;
    applyComputerMove({
      from: uci.slice(0, 2),
      to: uci.slice(2, 4),
      promotion: uci.length > 4 ? uci[4] : undefined,
    }, gameId);
  }
}

// ===== Оцінка позиції (другий Stockfish, лише для шкали) =====
let analyzer = null;
let analyzerReady = false;
let analyzing = false;
let pendingReady = 0;
let evalOn = false;
let evalScore = null;               // {type: "cp" | "mate", value} з точки зору білих
let analysisFen = "";
let analysisTurn = "w";
let lastAnalyzedFen = "";

async function initAnalyzer() {
  try {
    analyzer = new Worker(await getStockfishUrl());
    analyzer.onmessage = (e) => onAnalyzerMessage(String(e.data));
    analyzer.postMessage("uci");
  } catch (err) {
    console.warn("Аналізатор не завантажився", err);
    analyzer = null;
    evalLabel.textContent = "—";
  }
}

function requestAnalysis() {
  if (!evalOn || !analyzerReady) return;
  analyzing = false;
  analysisFen = game.fen();
  analysisTurn = game.turn();
  lastAnalyzedFen = analysisFen;
  // stop + isready: чекаємо, поки рушій припинить старий аналіз, і лише тоді починаємо новий
  pendingReady++;
  analyzer.postMessage("stop");
  analyzer.postMessage("isready");
}

function onAnalyzerMessage(line) {
  if (line === "uciok") { analyzer.postMessage("isready"); return; }
  if (line === "readyok") {
    if (!analyzerReady) { analyzerReady = true; requestAnalysis(); return; }
    if (--pendingReady > 0 || game.game_over()) return;
    analyzing = true;
    analyzer.postMessage("position fen " + analysisFen);
    analyzer.postMessage("go movetime 2000");
    return;
  }
  if (!analyzing || !line.startsWith("info") || !line.includes(" score ")) return;
  if (line.includes("lowerbound") || line.includes("upperbound")) return;
  const m = line.match(/score (cp|mate) (-?\d+)/);
  const d = line.match(/ depth (\d+)/);
  if (!m || (d && +d[1] < 6)) return;
  let v = +m[2];
  if (analysisTurn === "b") v = -v;          // Stockfish рахує з точки зору того, хто ходить
  evalScore = { type: m[1], value: v };
  updateEvalBar();
}

function updateEvalBar() {
  const flipped = playerColor === "b";
  evalBar.classList.toggle("flipped", flipped);
  if (!evalOn) return;

  let pct = 50, label = "0.0", whiteAhead = true;
  if (game.in_checkmate()) {
    whiteAhead = game.turn() === "b";
    pct = whiteAhead ? 100 : 0;
    label = whiteAhead ? "1-0" : "0-1";
  } else if (game.game_over()) {
    label = "½";
  } else if (evalScore && evalScore.type === "mate") {
    whiteAhead = evalScore.value > 0;
    pct = whiteAhead ? 100 : 0;
    label = "M" + Math.abs(evalScore.value);
  } else if (evalScore) {
    const cp = evalScore.value;
    pct = 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);   // формула win% як на lichess
    whiteAhead = cp >= 0;
    label = (cp >= 0 ? "+" : "−") + (Math.abs(cp) / 100).toFixed(1);
  }
  evalWhite.style.height = pct + "%";
  evalLabel.textContent = label;

  // підпис стоїть з боку того, хто краще
  const whiteEdge = flipped ? "top" : "bottom";
  const blackEdge = flipped ? "bottom" : "top";
  evalLabel.style[whiteAhead ? whiteEdge : blackEdge] = "4px";
  evalLabel.style[whiteAhead ? blackEdge : whiteEdge] = "auto";
  evalLabel.style.color = whiteAhead ? "#222" : "#eee";
}

// ===== Матеріал і взяті фігури =====
const POINTS = { p: 1, n: 3, b: 3, r: 5, q: 9 };
const START = { p: 8, n: 2, b: 2, r: 2, q: 1 };
const ORDER = ["q", "r", "b", "n", "p"];

function updateCaptured() {
  const count = { w: { p: 0, n: 0, b: 0, r: 0, q: 0 }, b: { p: 0, n: 0, b: 0, r: 0, q: 0 } };
  const points = { w: 0, b: 0 };
  for (const row of game.board())
    for (const p of row)
      if (p && p.type !== "k") { count[p.color][p.type]++; points[p.color] += POINTS[p.type]; }

  const bottom = playerColor;
  const top = bottom === "w" ? "b" : "w";
  fillCaptured(capBottom, bottom, "Ви", count, points);
  fillCaptured(capTop, top, "Комп’ютер", count, points);
}

// Показує фігури, які взяла сторона side, і перевагу в очках (+N)
function fillCaptured(el, side, name, count, points) {
  const opp = side === "w" ? "b" : "w";
  el.innerHTML = "";
  const who = document.createElement("span");
  who.className = "who";
  who.textContent = name;
  el.appendChild(who);

  for (const t of ORDER) {
    const lost = Math.max(0, START[t] - count[opp][t]);   // скільки фігур суперника зникло з дошки
    for (let i = 0; i < lost; i++) {
      const span = document.createElement("span");
      span.className = "piece " + opp;
      span.textContent = GLYPH[t];
      el.appendChild(span);
    }
  }
  const diff = points[side] - points[opp];
  if (diff > 0) {
    const d = document.createElement("span");
    d.className = "diff";
    d.textContent = "+" + diff;
    el.appendChild(d);
  }
}

// ===== Точність гравців після партії =====
// Після кінця гри Stockfish оцінює кожну позицію. Чим більше хід погіршив позицію
// порівняно з попередньою, тим нижча точність цього ходу (формула як на lichess).
const MATE_CP = 1500;
let reviewedGame = -1;
let reviewToken = 0;
let reviewer = null;

function cancelReview() {
  reviewToken++;
  if (reviewer) { reviewer.terminate(); reviewer = null; }
  accuracyEl.hidden = true;
  accuracyEl.innerHTML = "";
}

function winPercent(cp) {
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

function moveAccuracy(before, after) {          // відсотки виграшу з точки зору того, хто ходив
  const loss = Math.max(0, before - after);
  return Math.min(100, Math.max(0, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669));
}

function sideAccuracy(list) {                   // середнє арифметичне + гармонійне (штрафує грубі помилки)
  if (!list.length) return null;
  const mean = list.reduce((a, b) => a + b, 0) / list.length;
  const harmonic = list.length / list.reduce((a, b) => a + 1 / Math.max(b, 1), 0);
  return (mean + harmonic) / 2;
}

function evaluateFen(worker, fen) {              // оцінка позиції з точки зору білих
  const t = new Chess(fen);
  if (t.in_checkmate()) return Promise.resolve(t.turn() === "w" ? -MATE_CP : MATE_CP);
  if (t.game_over()) return Promise.resolve(0);
  return new Promise((resolve) => {
    const turn = t.turn();
    let score = 0;
    worker.onmessage = (e) => {
      const line = String(e.data);
      if (line.startsWith("bestmove")) { resolve(score); return; }
      if (!line.startsWith("info") || !line.includes(" score ") || line.includes("bound")) return;
      const m = line.match(/score (cp|mate) (-?\d+)/);
      if (!m) return;
      let v = +m[2];
      if (m[1] === "mate") v = (v > 0 ? 1 : -1) * MATE_CP;
      score = turn === "b" ? -v : v;
    };
    worker.postMessage("position fen " + fen);
    worker.postMessage("go movetime 250");
  });
}

async function startReview() {
  const token = ++reviewToken;
  const replay = new Chess();
  const fens = [replay.fen()];
  for (const san of game.history()) { replay.move(san); fens.push(replay.fen()); }

  accuracyEl.hidden = false;
  accuracyEl.innerHTML = '<span class="note">Рахую точність…</span>';

  let worker;
  try {
    worker = new Worker(await getStockfishUrl());
  } catch (err) {
    accuracyEl.innerHTML = '<span class="note">Точність порахувати не вдалося: Stockfish не завантажився.</span>';
    return;
  }
  if (token !== reviewToken) { worker.terminate(); return; }
  reviewer = worker;

  await new Promise((resolve) => {
    worker.onmessage = (e) => {
      const line = String(e.data);
      if (line === "uciok") worker.postMessage("isready");
      else if (line === "readyok") resolve();
    };
    worker.postMessage("uci");
  });

  const evals = [];
  for (let i = 0; i < fens.length; i++) {
    if (token !== reviewToken) return;
    accuracyEl.innerHTML = '<span class="note">Рахую точність… ' + i + " / " + (fens.length - 1) + "</span>";
    evals.push(await evaluateFen(worker, fens[i]));
  }
  if (token !== reviewToken) return;
  worker.terminate();
  reviewer = null;

  const accs = { w: [], b: [] };
  for (let k = 1; k < fens.length; k++) {
    const mover = k % 2 === 1 ? "w" : "b";
    let before = winPercent(evals[k - 1]);
    let after = winPercent(evals[k]);
    if (mover === "b") { before = 100 - before; after = 100 - after; }
    accs[mover].push(moveAccuracy(before, after));
  }
  showAccuracy(sideAccuracy(accs[playerColor]), sideAccuracy(accs[playerColor === "w" ? "b" : "w"]));
}

function showAccuracy(you, computer) {
  const fmt = (v) => (v === null ? "—" : v.toFixed(1) + "%");
  const colorName = (c) => (c === "w" ? "білі" : "чорні");
  const opp = playerColor === "w" ? "b" : "w";
  accuracyEl.innerHTML =
    '<div class="card you"><div class="name">Ви (' + colorName(playerColor) + ')</div><div class="value">' + fmt(you) + "</div></div>" +
    '<div class="card"><div class="name">Комп’ютер (' + colorName(opp) + ')</div><div class="value">' + fmt(computer) + "</div></div>" +
    '<span class="note">Точність партії</span>';
}

// ===== Простий ШІ (запасний): мінімакс з альфа-бета відсіканням =====
const VALUE = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };

function evaluate() {                // оцінка позиції з точки зору білих
  let score = 0;
  for (const row of game.board())
    for (const p of row)
      if (p) score += (p.color === "w" ? 1 : -1) * VALUE[p.type];
  return score;
}

function negamax(depth, alpha, beta, sign) {
  if (game.in_checkmate()) return -99999 - depth;
  if (game.game_over()) return 0;
  if (depth === 0) return sign * evaluate();
  let best = -Infinity;
  for (const m of game.moves()) {
    game.move(m);
    const v = -negamax(depth - 1, -beta, -alpha, -sign);
    game.undo();
    if (v > best) best = v;
    if (best > alpha) alpha = best;
    if (alpha >= beta) break;
  }
  return best;
}

function fallbackMove(depth) {
  const sign = game.turn() === "w" ? 1 : -1;
  const moves = game.moves().sort(() => Math.random() - 0.5);
  let bestScore = -Infinity, bestMove = moves[0];
  for (const m of moves) {
    game.move(m);
    const v = -negamax(depth - 1, -Infinity, Infinity, -sign);
    game.undo();
    if (v > bestScore) { bestScore = v; bestMove = m; }
  }
  return bestMove;
}

// ===== Хід комп’ютера =====
function computerMove() {
  if (game.game_over()) return;
  thinking = true;
  updateStatus();
  const level = LEVELS[levelEl.value];
  const id = gameId;

  if (engineReady) {
    engine.postMessage("setoption name Skill Level value " + level.skill);
    engine.postMessage("position fen " + game.fen());
    engine.postMessage("go movetime " + level.time);
  } else {
    setTimeout(() => {
      const san = fallbackMove(level.depth);
      const move = game.moves({ verbose: true }).find((m) => m.san === san);
      applyComputerMove(move, id);
    }, 50);
  }
}

function applyComputerMove(move, id) {
  // thinking === false означає, що хід скасовано або почата нова гра: відповідь застаріла
  if (id !== gameId || !move || !thinking) return;
  const result = game.move({ from: move.from, to: move.to, promotion: move.promotion || "q" });
  if (!result) return;
  lastMove = result;
  thinking = false;
  playMoveSound(result);
  render();
}

// ===== Хід гравця =====
function onSquareClick(sq) {
  if (thinking || game.game_over() || game.turn() !== playerColor) return;

  if (selected) {
    const move = targets.find((m) => m.to === sq);
    if (move) {
      lastMove = game.move({ from: move.from, to: move.to, promotion: "q" });
      playMoveSound(lastMove);
      selected = null;
      targets = [];
      render();
      if (!game.game_over()) computerMove();
      return;
    }
  }

  const piece = game.get(sq);
  if (piece && piece.color === playerColor) {
    selected = sq;
    targets = game.moves({ square: sq, verbose: true });
  } else {
    selected = null;
    targets = [];
  }
  render();
}

// ===== Малювання =====
function kingSquare(color) {
  const rows = game.board();
  for (let r = 0; r < 8; r++)
    for (let c = 0; c < 8; c++) {
      const p = rows[r][c];
      if (p && p.type === "k" && p.color === color) return FILES[c] + (8 - r);
    }
  return null;
}

function addCoord(btn, kind, text) {
  const span = document.createElement("span");
  span.className = "coord " + kind;
  span.textContent = text;
  btn.appendChild(span);
}

function render() {
  boardEl.innerHTML = "";
  const flipped = playerColor === "b";
  const checkSq = game.in_check() ? kingSquare(game.turn()) : null;

  for (let i = 0; i < 64; i++) {
    const col = flipped ? 7 - (i % 8) : i % 8;
    const rank = flipped ? Math.floor(i / 8) + 1 : 8 - Math.floor(i / 8);
    const sq = FILES[col] + rank;
    const piece = game.get(sq);
    const target = targets.find((m) => m.to === sq);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sq " + ((col + rank) % 2 === 0 ? "light" : "dark");
    if (sq === selected) btn.classList.add("selected");
    if (lastMove && (sq === lastMove.from || sq === lastMove.to)) btn.classList.add("last");
    if (sq === checkSq) btn.classList.add("check");
    if (target) btn.classList.add("target");
    if (target && piece) btn.classList.add("capture");
    btn.setAttribute("aria-label", sq + (piece ? " " + piece.color + piece.type : ""));
    btn.addEventListener("click", () => onSquareClick(sq));

    if (piece) {
      const span = document.createElement("span");
      span.className = "piece " + piece.color;
      span.textContent = GLYPH[piece.type];
      btn.appendChild(span);
    }
    if (i % 8 === 0) addCoord(btn, "rank", String(rank));   // цифри — у лівому стовпці
    if (i >= 56) addCoord(btn, "file", FILES[col]);         // літери — у нижньому рядку
    boardEl.appendChild(btn);
  }

  // список ходів
  movesEl.innerHTML = "";
  const history = game.history();
  for (let i = 0; i < history.length; i += 2) {
    const li = document.createElement("li");
    li.textContent = history[i] + (history[i + 1] ? "  " + history[i + 1] : "");
    movesEl.appendChild(li);
  }
  movesEl.parentElement.scrollTop = movesEl.parentElement.scrollHeight;
  updateStatus();
  updateCaptured();
  updateEvalBar();
  if (evalOn && game.fen() !== lastAnalyzedFen) requestAnalysis();
  if (game.game_over() && reviewedGame !== gameId) {   // партія закінчилась — рахуємо точність
    reviewedGame = gameId;
    startReview();
  }
}

function updateStatus() {
  let text;
  if (game.in_checkmate()) {
    text = game.turn() === playerColor ? "Мат. Комп’ютер переміг." : "Мат! Ви перемогли!";
  } else if (game.in_stalemate()) text = "Пат. Нічия.";
  else if (game.in_threefold_repetition()) text = "Нічия: триразове повторення позиції.";
  else if (game.insufficient_material()) text = "Нічия: недостатньо фігур для мату.";
  else if (game.in_draw()) text = "Нічия.";
  else if (thinking) text = "Комп’ютер думає…";
  else {
    text = "Ваш хід." + (game.in_check() ? " Вам шах!" : "");
  }
  const engineName = engineReady ? "Stockfish" : "простий ШІ";
  statusEl.textContent = text + "  (рушій: " + engineName + ")";
}

// ===== Керування =====
function newGame() {
  gameId++;
  cancelReview();
  evalScore = null;
  lastAnalyzedFen = "";
  game.reset();
  playerColor = colorEl.value;
  selected = null;
  targets = [];
  lastMove = null;
  thinking = false;
  render();
  if (playerColor === "b") computerMove();   // якщо ви чорними, першими ходять білі (комп’ютер)
}

function undoMove() {
  if (thinking && game.history().length === 0) return;
  const wasThinking = thinking;
  gameId++;
  cancelReview();
  thinking = false;
  if (wasThinking && engineReady) engine.postMessage("stop");   // зупиняємо роздуми комп’ютера
  game.undo();                                // хід комп’ютера (або ваш, якщо він ще думав)
  if (game.turn() !== playerColor) game.undo();  // хід гравця
  knock(220, 0.3, 0.06);
  selected = null;
  targets = [];
  const h = game.history({ verbose: true });
  lastMove = h.length ? h[h.length - 1] : null;
  render();
  if (game.turn() !== playerColor) computerMove();
}

document.getElementById("new-game").addEventListener("click", newGame);
document.getElementById("undo").addEventListener("click", undoMove);
colorEl.addEventListener("change", newGame);

evalBtn.addEventListener("click", async () => {
  evalOn = !evalOn;
  evalBtn.textContent = evalOn ? "Оцінка позиції: увімк." : "Оцінка позиції: вимк.";
  evalBtn.setAttribute("aria-pressed", String(evalOn));
  evalBar.classList.toggle("off", !evalOn);
  if (evalOn) {
    if (!analyzer) await initAnalyzer();    // другий Stockfish запускаємо лише коли потрібно
    else requestAnalysis();
  } else if (analyzer && analyzerReady) {
    analyzing = false;
    analyzer.postMessage("stop");
  }
  updateEvalBar();
});

const soundBtn = document.getElementById("sound");
soundBtn.addEventListener("click", () => {
  soundOn = !soundOn;
  soundBtn.textContent = soundOn ? "Звук: увімк." : "Звук: вимк.";
  soundBtn.setAttribute("aria-pressed", String(soundOn));
  knock(190, 0.4, 0.09);
});

initEngine();
newGame();