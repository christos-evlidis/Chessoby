import { Chess } from "https://esm.sh/chess.js@1.2.0";

const root = document.querySelector("#root");
const state = { user: "", recentUsers: [], syncText: "", games: [], game: 0, positions: [], ply: 0, analysis: null, analyses: new Map(), loading: false, error: "", status: "Loading games", branches: new Map(), branchMap: new Map(), branchSeq: 0, activeBranch: null, selectedSq: null, analyzingBranch: false, moving: false, liveWatching: false, liveState: "stopped", liveMessage: "", livePopup: false };
let ws = null;
let wsSendQueue = [];
function wsSend(payload) {
  const msg = JSON.stringify(payload);
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(msg);
  else if (ws && ws.readyState === WebSocket.CONNECTING) wsSendQueue.push(msg);
}
function closeSocket() {
  wsSendQueue = [];
  if (ws) {
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    try { ws.close(); } catch {}
    ws = null;
  }
}
const esc = (v="") => String(v).replace(/[&<>'"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;","'":"&#39;",'"':"&quot;"}[c]));
const result = g => g.white.result === "win" ? "1–0" : g.black.result === "win" ? "0–1" : "½–½";
const when = t => new Date(t*1000).toLocaleDateString();

function parsePgn(pgn, timeControl = "") {
  const parsed=new Chess(); parsed.loadPgn(pgn); const moves=parsed.history({verbose:true}), replay=new Chess();
  const clks=[...pgn.matchAll(/\[%clk\s+(\d+):(\d+):(\d+(?:\.\d+)?)\]/g)].map(m=>Number(m[1])*3600+Number(m[2])*60+Number(m[3]));
  const [baseStr, incStr] = String(timeControl || "").split("+");
  const base = Number(baseStr) || (clks[0] ?? 0), inc = Number(incStr) || 0;
  const prev = { w: base, b: base };
  const out=[{fen:replay.fen(),san:"Start"}];
  moves.forEach((m, idx)=>{
    const played=replay.move({from:m.from,to:m.to,promotion:m.promotion});
    const clk = clks[idx];
    let spent = null;
    if (clk !== undefined) {
      spent = Math.max(0, prev[played.color] - clk + (idx >= 2 ? inc : 0));
      prev[played.color] = clk;
    }
    out.push({fen:replay.fen(),san:played.san, move:played, clk, spent});
  });
  return out;
}
function parseSingleInfo(line, fen) {
  if (!line || !line.startsWith("info ") || !line.includes(" pv ") || !line.includes(" score ")) return null;
  const n = r => Number(line.match(r)?.[1] || 0), white = fen.split(" ")[1] === "w", orient = x => white ? x : -x;
  const cp = line.match(/\bscore cp (-?\d+)/), mate = line.match(/\bscore mate (-?\d+)/), pv = line.split(" pv ")[1]?.trim().split(/\s+/) || [];
  const mpv = n(/\bmultipv (\d+)/) || 1;
  return { cp: cp ? orient(Number(cp[1])) : undefined, mate: mate ? orient(Number(mate[1])) : undefined, depth: n(/\bdepth (\d+)/), nodes: n(/\bnodes (\d+)/), nps: n(/\bnps (\d+)/), best: pv[0], mpv };
}
function parseInfo(line, fen) {
  if (line.includes("||")) {
    const [l1, l2] = line.split("||");
    const a1 = parseSingleInfo(l1, fen), a2 = parseSingleInfo(l2, fen);
    if (!a1) return null;
    if (a2) { a1.cp2 = a2.cp; a1.mate2 = a2.mate; a1.best2 = a2.best; }
    return a1;
  }
  return parseSingleInfo(line, fen);
}
function listHtml(){
  if(state.loading)return `<div class="message"><span class="spinner"></span>${esc(state.syncText || "Loading games…")}</div>`;
  if(state.error)return `<div class="message error">${esc(state.error)}<button id="retry">Retry</button></div>`;
  return state.games.map((g,i)=>{const id=gameId(g),prog=gameProgress.get(id),inProg=prog&&prog.total&&prog.done<prog.total,done=analyzedGames.has(id)&&!inProg,pct=inProg?Math.min(100,Math.round(prog.done/prog.total*100)):0;const white=g.white.username.toLowerCase()===state.user,me=white?g.white:g.black,op=white?g.black:g.white;const outcome=me.result==="win"?"W":op.result==="win"?"L":"D";return `<button class="game-item ${i===state.game?"selected":""} ${done?"analyzed":""}" data-game="${i}"><b class="outcome ${outcome.toLowerCase()}" aria-label="${outcome === "W" ? "Win" : outcome === "L" ? "Loss" : "Draw"}">${outcome === "W" ? `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="#fff" d="M3.2 7.5 8.1 11.1 12 4.4 15.9 11.1 20.8 7.5 19.8 16.9C17.4 18.2 14.8 18.8 12 18.8s-5.4-.6-7.8-1.9Z"/></svg>` : outcome === "L" ? `<svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true"><g transform="rotate(-14 12 12)"><rect x="5.8" y="4.5" width="2.2" height="15" rx="1.1" fill="#fff"/><path fill="#fff" d="M9.4 5.2c2.2-1 4.4-.2 6.8-.5 1-.1 1.8-.4 2.5-.8v8.4c-.7.4-1.5.7-2.5.8-2.4.3-4.6-.5-6.8.5Z"/></g></svg>` : "½"}</b><span><strong>${esc(op.username)}</strong><small>${me.rating} · ${op.rating}</small></span><span class="right"><strong>${result(g)}</strong><small>${esc(g.time_class||g.time_control||"game")} · ${when(g.end_time)}</small></span>${pct>0?`<i class="game-prog" style="width:${pct}%"></i>`:""}</button>`;}).join("");
}
const BASE = location.pathname.startsWith("/chessoby") ? "/chessoby" : "";
function piece(piece){return `${BASE}/icons/pieces/neo-angle/${piece.color}${piece.type}.png`;}
const CLASSES = [
  { key: "brilliant", label: "Brilliant", color: "#26c2a3", icon: `${BASE}/icons/ratings/brilliant.png` },
  { key: "great", label: "Great", color: "#5c8bb0", icon: `${BASE}/icons/ratings/great.png` },
  { key: "best", label: "Best", color: "#81b64c", icon: `${BASE}/icons/ratings/best.png` },
  { key: "excellent", label: "Excellent", color: "#96bc4b", icon: `${BASE}/icons/ratings/excellent.png` },
  { key: "good", label: "Good", color: "#96af8b", icon: `${BASE}/icons/ratings/good.png` },
  { key: "book", label: "Book", color: "#c49a6c", icon: `${BASE}/icons/ratings/book.png` },
  { key: "inaccuracy", label: "Inaccuracy", color: "#f7c631", icon: `${BASE}/icons/ratings/inaccuracy.png` },
  { key: "mistake", label: "Mistake", color: "#e58f2a", icon: `${BASE}/icons/ratings/mistake.png` },
  { key: "miss", label: "Miss", color: "#ff7769", icon: `${BASE}/icons/ratings/miss.png` },
  { key: "blunder", label: "Blunder", color: "#ca3431", icon: `${BASE}/icons/ratings/blunder.png` }
];
const CLASS_MAP = Object.fromEntries(CLASSES.map(c => [c.key, c]));
const BAD_CLASSES = new Set(["inaccuracy", "mistake", "miss", "blunder"]);

function winPct(a) {
  if (!a) return 50;
  if (a.mate !== undefined) return a.mate > 0 ? 100 : 0;
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * (a.cp ?? 0))) - 1);
}

function moveAccuracy(loss) {
  return Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669));
}

function currentPosition() {
  if (state.activeBranch) {
    const meta = state.branchMap.get(state.activeBranch.id);
    return meta?.branch.moves[state.activeBranch.step] || state.positions[state.ply];
  }
  return state.positions[state.ply];
}

function parentPosition() {
  if (state.activeBranch) {
    const meta = state.branchMap.get(state.activeBranch.id);
    if (!meta) return null;
    if (state.activeBranch.step > 0) return meta.branch.moves[state.activeBranch.step - 1];
    if (meta.parentId !== null) {
      return state.branchMap.get(meta.parentId)?.branch.moves[meta.parentStep] || null;
    }
    return state.positions[meta.anchor];
  }
  return state.ply > 0 ? state.positions[state.ply - 1] : null;
}

// Return the full chain of branch steps from the mainline anchor down to (branchId, step)
function branchChain(branchId, step) {
  const chain = [];
  let curId = branchId, curStep = step;
  let anchor = 0;
  while (curId !== null) {
    const meta = state.branchMap.get(curId);
    if (!meta) break;
    anchor = meta.anchor;
    for (let s = curStep; s >= 0; s--) {
      chain.push({ id: curId, step: s, move: meta.branch.moves[s].move, anchor: meta.anchor });
    }
    curId = meta.parentId;
    curStep = meta.parentStep;
  }
  chain.reverse();
  return { anchor, chain };
}

function createBranch(anchor, parentId, parentStep, firstPos) {
  const id = ++state.branchSeq;
  const branch = { id, moves: [{ ...firstPos, branches: [] }] };
  state.branchMap.set(id, { branch, anchor, parentId, parentStep });
  if (parentId !== null) {
    state.branchMap.get(parentId).branch.moves[parentStep].branches.push(branch);
  } else {
    if (!state.branches.has(anchor)) state.branches.set(anchor, []);
    state.branches.get(anchor).push(branch);
  }
  return branch;
}

const PIECE_VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
let bookSet = new Set();
fetch(`${BASE}/data/book.json`).then(r => r.ok ? r.json() : []).then(arr => {
  bookSet = new Set(arr);
  if (state.positions.length) updateAnalysis();
}).catch(() => {});

function fenKey(fen) {
  return fen ? fen.split(" ").slice(0, 4).join(" ") : "";
}

function isBookMove(ply) {
  if (ply <= 0 || ply > 24 || !bookSet.size) return false;
  for (let i = 1; i <= ply && i < state.positions.length; i++) {
    if (!bookSet.has(fenKey(state.positions[i].fen))) return false;
  }
  return true;
}

function isSacrifice(prevFen, move) {
  if (!move || move.piece === "p" || move.piece === "k") return false;
  const chess = new Chess(prevFen);
  const played = chess.move({ from: move.from, to: move.to, promotion: move.promotion });
  if (!played) return false;
  // Check if opponent can capture the moved piece for a net material gain
  const oppMoves = chess.moves({ verbose: true }).filter(m => m.to === move.to);
  if (!oppMoves.length) return false;
  const movedVal = PIECE_VAL[move.piece] || 0;
  const capturedVal = move.captured ? (PIECE_VAL[move.captured] || 0) : 0;
  const lowestAttacker = Math.min(...oppMoves.map(m => PIECE_VAL[m.piece] || 9));
  // If we moved a piece onto a square attacked by a cheaper piece, or undefended, giving up >= 2 pawns of material
  return (movedVal - capturedVal >= 2) && (lowestAttacker < movedVal || !chess.isAttacked(move.to, move.color));
}

function expectedPts(a, isWhite) {
  if (!a) return 0.5;
  const w = a.mate !== undefined ? (a.mate > 0 ? 1 : 0) : 1 / (1 + Math.exp(-0.00368208 * (a.cp ?? 0)));
  return isWhite ? w : 1 - w;
}

function secondBestPts(a, isWhite) {
  if (!a || (a.cp2 === undefined && a.mate2 === undefined)) return null;
  const w = a.mate2 !== undefined ? (a.mate2 > 0 ? 1 : 0) : 1 / (1 + Math.exp(-0.00368208 * (a.cp2 ?? 0)));
  return isWhite ? w : 1 - w;
}

function classifyPosition(prevPos, currPos, plyIdx = -1) {
  if (!prevPos || !currPos || !currPos.move) return null;
  const prev = state.analyses.get(positionKey(prevPos));
  const curr = state.analyses.get(positionKey(currPos));
  if (!prev || !curr) return null;
  const move = currPos.move;
  const isWhite = move.color === "w";
  const before = expectedPts(prev, isWhite);
  const after = expectedPts(curr, isWhite);
  const loss = Math.max(0, before - after);
  const uci = move.from + move.to + (move.promotion || "");
  const isBest = prev.best === uci;
  const secondPts = secondBestPts(prev, isWhite);

  let key;
  if (plyIdx > 0 && isBookMove(plyIdx)) {
    key = "book";
  } else if ((isBest || loss <= 0.02) && before < 0.95 && after >= 0.45 && isSacrifice(prevPos.fen, move)) {
    key = "brilliant";
  } else if (isBest && before < 0.85 && secondPts !== null && (before - secondPts) >= 0.18) {
    key = "great";
  } else if (isBest) {
    key = "best";
  } else if (loss <= 0.02) {
    key = "excellent";
  } else if (loss <= 0.05) {
    key = "good";
  } else if (loss <= 0.10) {
    key = "inaccuracy";
  } else {
    // Miss: opponent just made a mistake/blunder giving us a winning chance, and we failed to punish it
    let oppBlundered = false;
    if (plyIdx >= 2) {
      const prev2 = state.analyses.get(positionKey(state.positions[plyIdx - 2]));
      if (prev2) {
        const oppBefore = expectedPts(prev2, !isWhite);
        const oppAfter = expectedPts(prev, !isWhite);
        if (oppBefore - oppAfter >= 0.12) oppBlundered = true;
      }
    }
    if (oppBlundered && before >= 0.65 && after >= 0.42 && loss >= 0.12) {
      key = "miss";
    } else if (loss <= 0.20) {
      key = "mistake";
    } else {
      key = "blunder";
    }
  }
  return { ...CLASS_MAP[key], loss: loss * 100, acc: moveAccuracy(loss * 100), best: prev.best };
}

function classifyMove(ply) {
  if (ply <= 0) return null;
  return classifyPosition(state.positions[ply - 1], state.positions[ply], ply);
}

function computeReview() {
  const counts = { w: {}, b: {} };
  for (const c of CLASSES) { counts.w[c.key] = 0; counts.b[c.key] = 0; }
  const accs = { w: [], b: [] };
  for (let i = 1; i < state.positions.length; i++) {
    const cls = classifyMove(i);
    if (!cls) continue;
    const side = state.positions[i].move.color;
    counts[side][cls.key]++;
    accs[side].push(cls.acc);
  }
  const avg = arr => arr.length ? (arr.reduce((s, v) => s + v, 0) / arr.length).toFixed(1) : "—";
  return { counts, acc: { w: avg(accs.w), b: avg(accs.b) } };
}

function fmtSpent(s) {
  if (s === null || s === undefined) return "";
  if (s >= 60) return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
  return `${s.toFixed(1)}s`;
}

function maxAnalyzedPly() {
  let max = 0;
  for (let i = 0; i < state.positions.length; i++) {
    if (state.analyses.has(positionKey(state.positions[i]))) max = i;
    else break;
  }
  return max;
}

function movesFootHtml() {
  const a = state.analysis;
  const active = state.analyzingBranch || (state.positions.length > 0 && analyzedCount() < state.positions.length);
  const score = a?.mate !== undefined ? `${a.mate > 0 ? "+" : "−"}M${Math.abs(a.mate)}` : a?.cp !== undefined ? `${a.cp >= 0 ? "+" : ""}${(a.cp / 100).toFixed(2)}` : "—";
  const depth = a?.depth ? `D${a.depth}` : "—";
  const best = a?.best && a.best !== "(none)" ? a.best : "—";
  return `<footer class="mv-foot"><span class="sf-tag"><i class="sf-dot ${active ? "live" : ""}"></i>SF 19</span><span class="sf-stat"><small>Depth</small><b>${depth}</b></span><span class="sf-stat"><small>Eval</small><b>${score}</b></span><span class="sf-stat"><small>Best</small><b>${best}</b></span></footer>`;
}

function movesPanelHtml(size) {
  if (!state.positions.length) return "";
  const maxPly = maxAnalyzedPly();
  let maxSpent = 1;
  for (let i = 1; i < state.positions.length; i++) {
    if (state.positions[i].spent > maxSpent) maxSpent = state.positions[i].spent;
  }
  const barW = s => s === null || s === undefined ? 0 : Math.max(2, Math.min(36, Math.round((s / maxSpent) * 36)));
  let rows = "";
  const renderBranchTree = (list, startPly) => {
    if (!list?.length) return "";
    return list.map(br => {
      let brRows = "";
      let idx = 0;
      while (idx < br.moves.length) {
        const plyNum = startPly + idx + 1;
        const moveNum = Math.ceil(plyNum / 2);
        const isBlackStart = plyNum % 2 === 0;
        const wStep = isBlackStart ? -1 : idx;
        const bStep = isBlackStart ? idx : (idx + 1 < br.moves.length ? idx + 1 : -1);
        const isAct = s => state.activeBranch && state.activeBranch.id === br.id && state.activeBranch.step === s;
        const wCell = wStep >= 0
          ? `<button class="mv-cell br-cell ${isAct(wStep) ? "active" : ""}" data-branch="${br.id}:${wStep}">${esc(br.moves[wStep].san)}</button>`
          : `<span class="br-dots">…</span>`;
        const bCell = bStep >= 0
          ? `<button class="mv-cell br-cell ${isAct(bStep) ? "active" : ""}" data-branch="${br.id}:${bStep}">${esc(br.moves[bStep].san)}</button>`
          : `<span></span>`;
        brRows += `<div class="br-row"><span class="br-prefix">${moveNum}.</span>${wCell}${bCell}</div>`;
        if (wStep >= 0 && br.moves[wStep].branches?.length) {
          brRows += renderBranchTree(br.moves[wStep].branches, startPly + wStep + 1);
        }
        if (bStep >= 0 && br.moves[bStep].branches?.length) {
          brRows += renderBranchTree(br.moves[bStep].branches, startPly + bStep + 1);
        }
        idx += isBlackStart ? 1 : 2;
      }
      return `<div class="mv-branch"><span class="br-line"></span><div class="br-tree">${brRows}</div></div>`;
    }).join("");
  };
  for (let i = 1; i < state.positions.length; i += 2) {
    const w = state.positions[i], b = state.positions[i + 1];
    const num = (i + 1) / 2;
    const onMain = !state.activeBranch;
    const wCell = `<button class="mv-cell ${onMain && state.ply === i ? "active" : ""}" data-ply="${i}" ${i > maxPly ? "disabled" : ""}>${esc(w.san)}</button>`;
    const bCell = b ? `<button class="mv-cell ${onMain && state.ply === i + 1 ? "active" : ""}" data-ply="${i + 1}" ${(i + 1) > maxPly ? "disabled" : ""}>${esc(b.san)}</button>` : `<span></span>`;
    const wTime = w.spent !== null && w.spent !== undefined ? `<div class="mv-t"><i class="mv-bar w" style="width:${barW(w.spent)}px"></i><span>${fmtSpent(w.spent)}</span></div>` : "";
    const bTime = b && b.spent !== null && b.spent !== undefined ? `<div class="mv-t"><i class="mv-bar b" style="width:${barW(b.spent)}px"></i><span>${fmtSpent(b.spent)}</span></div>` : "";
    rows += `<div class="mv-row"><span class="mv-num">${num}.</span>${wCell}${bCell}<div class="mv-times">${wTime}${bTime}</div></div>`;
    rows += renderBranchTree(state.branches.get(i), i);
    if (b) rows += renderBranchTree(state.branches.get(i + 1), i + 1);
  }
  const h = size ? ` style="height:${size}px"` : "";
  return `<section class="moves-panel"${h}><div class="rev-head"><h2>Moves</h2></div><div class="mv-list">${rows}</div>${movesFootHtml()}</section>`;
}

function reviewPanelHtml(size) {
  const g = state.games[state.game], pos = state.positions[state.ply];
  if (!g || !pos) return "";
  const { counts, acc } = computeReview();
  const rows = CLASSES.map(c =>
    `<div class="rev-row" title="${c.label}"><b style="color:${c.color}">${counts.w[c.key]}</b><img class="rev-icon" src="${c.icon}" alt="${c.label}"><b style="color:${c.color}">${counts.b[c.key]}</b></div>`
  ).join("");
  const h = size ? ` style="height:${size}px"` : "";
  const dis = state.moving;
  const maxPly = maxAnalyzedPly();
  let atStart = state.ply === 0, atEnd = state.ply >= maxPly;
  let navStart = "0", navPrev = String(Math.max(0, state.ply - 1)), navNext = String(Math.min(maxPly, state.ply + 1)), navEnd = String(maxPly);
  if (state.activeBranch) {
    const { id, step } = state.activeBranch;
    const meta = state.branchMap.get(id);
    const brLen = meta?.branch.moves.length || 0;
    atStart = false;
    atEnd = step >= brLen - 1;
    navStart = `branch:${id}:-1`;
    navPrev = `branch:${id}:${step - 1}`;
    navNext = `branch:${id}:${Math.min(brLen - 1, step + 1)}`;
    navEnd = `branch:${id}:${brLen - 1}`;
  }
  const nav = `<nav class="rev-nav"><button data-nav="${navStart}" ${dis || atStart ? "disabled" : ""}>|‹</button><button data-nav="${navPrev}" ${dis || atStart ? "disabled" : ""}>‹</button><button data-nav="${navNext}" ${dis || atEnd ? "disabled" : ""}>›</button><button data-nav="${navEnd}" ${dis || atEnd ? "disabled" : ""}>›|</button></nav>`;
  return `<section class="review-panel"${h}><div class="rev-head"><h2>Review</h2></div><div class="rev-players"><div class="rev-player"><div class="rev-avatar white"><img src="${BASE}/icons/pieces/neo-angle/wp.png" alt=""></div></div><span></span><div class="rev-player"><div class="rev-avatar black"><img src="${BASE}/icons/pieces/neo-angle/bp.png" alt=""></div></div></div><div class="rev-acc"><div class="rev-pill white">${acc.w}</div><span></span><div class="rev-pill black">${acc.b}</div></div><div class="rev-list">${rows}</div>${nav}</section>`;
}

function moveBadgeHtml(cls, sq, orientation) {
  if (!cls || !sq) return "";
  const f = "abcdefgh".indexOf(sq[0]), r = Number(sq[1]);
  const col = orientation === "white" ? f : 7 - f, row = orientation === "white" ? 8 - r : r - 1;
  const left = col === 7 ? col * 12.5 + 7.6 : col * 12.5 + 9.4;
  const top = row === 0 ? row * 12.5 + 0.2 : row * 12.5 - 1.8;
  return `<img class="move-badge" src="${cls.icon}" alt="${cls.label}" title="${cls.label}" style="left:${left}%;top:${top}%">`;
}

function bestArrow(move,orientation){
  if(!move||!/^[a-h][1-8][a-h][1-8]/.test(move))return "";
  const pt=sq=>{const f="abcdefgh".indexOf(sq[0]),r=Number(sq[1]);const col=orientation==="white"?f:7-f,row=orientation==="white"?8-r:r-1;return [col*100+50,row*100+50];};
  const [x1,y1]=pt(move.slice(0,2)),[x2,y2]=pt(move.slice(2,4)),dx=x2-x1,dy=y2-y1,len=Math.hypot(dx,dy);
  if(!len)return "";
  const ux=dx/len,uy=dy/len,px=-uy,py=ux;
  const edge=50/Math.max(Math.abs(ux),Math.abs(uy));
  const sx=x1+ux*(edge-10),sy=y1+uy*(edge-10),tx=x2-ux*6,ty=y2-uy*6,bx=tx-ux*18,by=ty-uy*18;
  const p1=`${tx.toFixed(1)},${ty.toFixed(1)}`,p2=`${(bx+px*11).toFixed(1)},${(by+py*11).toFixed(1)}`,p3=`${(bx-px*11).toFixed(1)},${(by-py*11).toFixed(1)}`;
  const mask=`<defs><mask id="sq-cut"><rect width="800" height="800" fill="#fff"/><rect x="${(x1-47).toFixed(1)}" y="${(y1-47).toFixed(1)}" width="94" height="94" fill="#000"/></mask></defs>`;
  return `<svg class="best-arrow" viewBox="0 0 800 800" aria-hidden="true">${mask}<g opacity="0.78" mask="url(#sq-cut)"><line x1="${sx.toFixed(1)}" y1="${sy.toFixed(1)}" x2="${(bx+ux*3).toFixed(1)}" y2="${(by+uy*3).toFixed(1)}" stroke="#141414" stroke-width="8" stroke-linecap="butt"/><polygon points="${p1} ${p2} ${p3}" fill="#141414" stroke="#141414" stroke-width="4" stroke-linejoin="round"/></g></svg>`;
}
function board(fen,orientation){
  const chess=new Chess(fen),files=orientation==="white"?["a","b","c","d","e","f","g","h"]:["h","g","f","e","d","c","b","a"],ranks=orientation==="white"?[8,7,6,5,4,3,2,1]:[1,2,3,4,5,6,7,8];
  const currPos=currentPosition(),lastMove=currPos?.move,cls=state.analyzingBranch?null:classifyPosition(parentPosition(),currPos,state.activeBranch?-1:state.ply);
  const arrowMove=(state.analyzingBranch||state.selectedSq)?null:state.analysis?.best;
  const legalTargets=new Set(state.selectedSq?chess.moves({square:state.selectedSq,verbose:true}).map(m=>m.to):[]);
  let squares="";
  ranks.forEach((rank,row)=>files.forEach((file,col)=>{const sq=file+rank,p=chess.get(sq),dark=(row+col)%2===1,bg=dark?"#6E6D6B":"#908F8D";const hl=lastMove&&cls&&(sq===lastMove.from||sq===lastMove.to)?`<span class="sq-hl" style="background:${cls.color}"></span>`:"";const dot=legalTargets.has(sq)?`<i class="legal-dot ${p?"capture":""}"></i>`:"";squares+=`<div class="square ${state.selectedSq===sq?"sq-sel":""}" data-square="${sq}" style="position:absolute;left:${col*12.5}%;top:${row*12.5}%;width:12.5%;height:12.5%;display:grid;place-items:center;background:${bg}">${hl}${p?`<img src="${piece(p)}" alt="" draggable="false">`:""}${dot}${col===0?`<i class="rank">${rank}</i>`:""}${row===7?`<i class="file">${file}</i>`:""}</div>`;}));
  return `<div class="board" style="position:relative;width:100%;height:100%;overflow:hidden;background:#6E6D6B">${squares}${bestArrow(arrowMove,orientation)}${moveBadgeHtml(cls,lastMove?.to,orientation)}</div>`;
}
function evalBar() {
  const analysis = state.analysis;
  const whiteOnTop = state.games[state.game].black.username.toLowerCase() === state.user;
  const pos = currentPosition();
  if (pos && new Chess(pos.fen).isCheckmate()) {
    const whiteWon = pos.fen.split(" ")[1] === "b";
    const whiteShare = whiteWon ? 100 : 0;
    const label = whiteWon ? "1-0" : "0-1";
    const labelEdge = whiteWon === whiteOnTop ? "top" : "bottom";
    return `<div class="eval ${whiteOnTop ? "white-on-top" : ""}"><div class="black" style="height:${100 - whiteShare}%"></div><div class="white" style="height:${whiteShare}%"></div><b class="${labelEdge}" style="color:${whiteWon ? "#000" : "#fff"}">${label}</b></div>`;
  }
  const cp = analysis?.mate !== undefined ? Math.sign(analysis.mate) * 10000 : analysis?.cp ?? 0;
  const whiteShare = 100 / (1 + Math.exp(-cp / 220));
  const whiteLeads = cp >= 0;
  const label = analysis?.mate !== undefined ? `M${Math.abs(analysis.mate)}` : (Math.abs(cp) / 100).toFixed(1);
  const labelEdge = whiteLeads === whiteOnTop ? "top" : "bottom";
  return `<div class="eval ${whiteOnTop ? "white-on-top" : ""}"><div class="black" style="height:${100 - whiteShare}%"></div><div class="white" style="height:${whiteShare}%"></div><b class="${labelEdge}" style="color:${whiteLeads ? "#000" : "#fff"}">${label}</b></div>`;
}
function fmtClock(sec) {
  if (sec === null || sec === undefined) return "";
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), rem = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(Math.floor(rem)).padStart(2, "0")}`;
  if (s < 20) return `${m}:${rem < 10 ? "0" : ""}${rem.toFixed(1)}`;
  return `${m}:${String(Math.floor(rem)).padStart(2, "0")}`;
}

function clocksAt(ply, timeControl) {
  const base = Number(String(timeControl || "").split("+")[0]) || null;
  const clks = { white: base, black: base };
  for (let i = 1; i <= ply && i < state.positions.length; i++) {
    const pos = state.positions[i];
    if (pos.clk !== undefined && pos.move) {
      clks[pos.move.color === "w" ? "white" : "black"] = pos.clk;
    }
  }
  return clks;
}

function player(p,active,clk){const t=fmtClock(clk);return `<div class="player"><strong>${esc(p.username)}</strong><div class="clock-wrap">${t?`<time class="clock ${active?"active":""}">${t}</time>`:""}<span class="turn-sq ${active?"active":""}"></span></div></div>`;}
function mainHtml(){
  if(!state.positions.length)return `<section class="empty">${esc(state.syncText || `Loading ${state.user}'s games…`)}</section>`;
  const g=state.games[state.game],pos=currentPosition(),orientation=g.black.username.toLowerCase()===state.user?"black":"white",top=orientation==="white"?g.black:g.white,bottom=orientation==="white"?g.white:g.black,topColor=orientation==="white"?"black":"white",bottomColor=orientation,turn=pos.fen.split(" ")[1]==="w"?"white":"black",a=state.analysis;
  const score=a?.mate!==undefined?`${a.mate>0?"+":"−"}M${Math.abs(a.mate)}`:a?.cp!==undefined?`${a.cp>=0?"+":""}${(a.cp/100).toFixed(2)}`:"—";
  const clks=clocksAt(state.ply,g.time_control);
  const size = state.livePopup
    ? Math.max(320, Math.floor(Math.min(window.innerHeight - 110, window.innerWidth - 360)))
    : Math.max(420, Math.floor(window.innerHeight - 120));
  if (!state.livePopup && window.innerWidth - 370 < size + 120) {
    return `<section class="empty desktop-only-msg">Please use this website on a computer.</section>`;
  }
  const panels = state.livePopup ? movesPanelHtml(size) : `${movesPanelHtml(size)}${reviewPanelHtml(size)}`;
  return `<section class="main"><div class="stage" style="width:${size+60}px;max-width:none">${player(top,turn===topColor,clks[topColor])}<div class="board-row" style="width:${size+60}px;height:${size}px">${evalBar()}<div class="board-wrap" style="width:${size}px;height:${size}px;flex:none">${board(pos.fen,orientation)}</div></div>${player(bottom,turn===bottomColor,clks[bottomColor])}</div><div class="side-panels">${panels}</div></section>`;
}
function bindNavButtons(scope = document) {
  scope.querySelectorAll("[data-nav]").forEach(x => x.onclick = () => {
    const val = x.dataset.nav;
    if (val.startsWith("branch:")) {
      const [, id, s] = val.split(":");
      void selectBranchMove(Number(id), Number(s));
    } else {
      void selectPly(Number(val));
    }
  });
}
function bindRowScroll(el, count, cssVar) {
  if (!el) return;
  const rowH = el.clientHeight / count;
  if (rowH > 0) el.style.setProperty(cssVar, rowH + "px");
  el.addEventListener("wheel", e => {
    if (!e.deltaY) return;
    e.preventDefault();
    const h = el.clientHeight / count;
    if (h <= 0) return;
    const curRow = Math.round(el.scrollTop / h);
    el.scrollTop = Math.max(0, (curRow + (e.deltaY > 0 ? 1 : -1)) * h);
  }, { passive: false });
}
function renderHome() {
  const recent = state.recentUsers.length
    ? `<div class="home-recent"><span class="home-label">Saved players</span><div class="home-chips">${state.recentUsers.map(u => `<button class="home-chip" data-pick-user="${esc(u.username)}"><strong>${esc(u.username)}</strong><small>${u.game_count} games</small></button>`).join("")}</div></div>`
    : "";
  root.innerHTML = `<main class="home"><section class="home-card"><h1>Chessoby</h1><p>Enter a Chess.com username to download games and run local Stockfish 19 analysis.</p><form id="home-form" class="home-form"><input id="username-input" type="text" placeholder="Chess.com username" autocomplete="off" spellcheck="false" required /><button type="submit">Analyze</button></form>${state.error ? `<div class="home-error">${esc(state.error)}</div>` : ""}${recent}</section></main>`;
  const form = document.querySelector("#home-form");
  const input = document.querySelector("#username-input");
  input?.focus();
  form?.addEventListener("submit", e => {
    e.preventDefault();
    const u = input.value.trim().toLowerCase();
    if (!u) return;
    navigateToUser(u);
  });
  document.querySelectorAll("[data-pick-user]").forEach(btn => {
    btn.onclick = () => navigateToUser(btn.dataset.pickUser);
  });
}

function render(){if(!state.user){renderHome();return;}const prevWhite=root.querySelector(".eval .white")?.style.height;const prevGamesScroll=root.querySelector(".games")?.scrollTop||0;const prevMovesScroll=root.querySelector(".mv-list")?.scrollTop||0;if(state.livePopup){root.innerHTML=`<main class="workspace live-popup">${mainHtml()}</main>`;}else{root.innerHTML=`<main class="workspace"><aside><header><div class="aside-user"><h1>${esc(state.user)}</h1></div><div class="aside-meta"><span>${state.games.length?state.games.length+" Games":""}</span><button id="live-btn" class="${state.liveWatching?"active":""}" title="${state.liveWatching?"Stop checking for live board":"Check for live board"}" aria-label="Toggle live board check"><i class="live-dot"></i></button><button id="reload" title="Reload games" aria-label="Reload games">↻</button><button id="home-btn" title="Switch user" aria-label="Switch user">←</button></div></header>${state.liveMessage?`<div class="live-bar ${esc(state.liveState)}"><i class="live-dot"></i><span>${esc(state.liveMessage)}</span></div>`:""}<div class="games">${listHtml()}</div></aside>${mainHtml()}</main>`;}document.querySelector("#home-btn")?.addEventListener("click",()=>navigateHome());document.querySelector("#retry")?.addEventListener("click",()=>load(true));document.querySelector("#reload")?.addEventListener("click",()=>load(true));document.querySelector("#live-btn")?.addEventListener("click",()=>wsSend({type:"live_toggle",enabled:!state.liveWatching}));document.querySelectorAll("[data-game]").forEach(x=>x.onclick=()=>selectGame(Number(x.dataset.game)));document.querySelectorAll("[data-ply]").forEach(x=>x.onclick=()=>selectPly(Number(x.dataset.ply)));bindNavButtons();document.querySelectorAll("[data-branch]").forEach(x=>x.onclick=()=>{const [id,s]=x.dataset.branch.split(":").map(Number);void selectBranchMove(id,s);});document.querySelectorAll(".board [data-square]").forEach(x=>x.onclick=()=>onSquareClick(x.dataset.square));const gamesEl=root.querySelector(".games"),movesEl=root.querySelector(".mv-list");bindRowScroll(gamesEl,16,"--game-row-h");bindRowScroll(movesEl,30,"--mv-row-h");if(gamesEl)gamesEl.scrollTop=prevGamesScroll;if(movesEl)movesEl.scrollTop=prevMovesScroll;continueEvalBar(prevWhite);}
// Start the freshly rendered bar at the previous value, then animate to the new one.
function continueEvalBar(prevWhite){const bar=root.querySelector(".eval");if(!bar||!prevWhite)return;const w=bar.querySelector(".white"),b=bar.querySelector(".black"),tw=w.style.height,tb=b.style.height;if(tw===prevWhite)return;w.style.transition=b.style.transition="none";w.style.height=prevWhite;b.style.height=(100-parseFloat(prevWhite))+"%";void bar.offsetHeight;w.style.transition=b.style.transition="";w.style.height=tw;b.style.height=tb;}
const gameId = game => game.uuid || game.url || game.pgn;
let refreshing = false;

async function load(force = false) {
  if (!state.user) return;
  if (refreshing) return;
  refreshing = true;
  document.querySelector("#reload")?.classList.add("spinning");
  const initial = !state.positions.length;
  if (initial) {
    state.loading = true;
    state.error = "";
    state.syncText = `Connecting to ${state.user}…`;
    render();
  }
  wsSend({ type: "sync", force });
}
function selectGame(i){if(i===state.game)return;stopBranchStream();state.game=i;state.positions=parsePgn(state.games[i].pgn,state.games[i].time_control);state.ply=0;state.branches=new Map();state.branchMap=new Map();state.branchSeq=0;state.activeBranch=null;state.selectedSq=null;render();startEngine();void preloadAnalyses();}

let activeBranchJob = null; // { fen, key, gameIdx, best, lastUpdate }

function stopBranchStream() {
  if (activeBranchJob) {
    activeBranchJob = null;
    wsSend({ type: "stop_analysis" });
  }
  state.analyzingBranch = false;
}

// Build a unified animated step list from current position to target ({ branchId, step } or { ply })
function buildTransitionSteps(target) {
  const src = state.activeBranch
    ? branchChain(state.activeBranch.id, state.activeBranch.step)
    : { anchor: state.ply, chain: [] };
  const dst = target.branchId !== undefined
    ? (target.step < 0
      ? (() => {
          const meta = state.branchMap.get(target.branchId);
          return meta.parentId !== null
            ? branchChain(meta.parentId, meta.parentStep)
            : { anchor: meta.anchor, chain: [] };
        })()
      : branchChain(target.branchId, target.step))
    : { anchor: target.ply, chain: [] };

  const steps = [];
  if (src.anchor === dst.anchor) {
    // Find longest common prefix in the branch chains
    let lca = 0;
    while (lca < src.chain.length && lca < dst.chain.length &&
      src.chain[lca].id === dst.chain[lca].id && src.chain[lca].step === dst.chain[lca].step) {
      lca++;
    }
    for (let i = src.chain.length - 1; i >= lca; i--) {
      const prev = i > 0 ? { id: src.chain[i - 1].id, step: src.chain[i - 1].step } : null;
      steps.push({ ply: src.anchor, branch: prev, move: src.chain[i].move, forward: false });
    }
    for (let i = lca; i < dst.chain.length; i++) {
      steps.push({ ply: dst.anchor, branch: { id: dst.chain[i].id, step: dst.chain[i].step }, move: dst.chain[i].move, forward: true });
    }
  } else {
    // 1. Unwind src branch back to src.anchor
    for (let i = src.chain.length - 1; i >= 0; i--) {
      const prev = i > 0 ? { id: src.chain[i - 1].id, step: src.chain[i - 1].step } : null;
      steps.push({ ply: src.anchor, branch: prev, move: src.chain[i].move, forward: false });
    }
    // 2. Walk mainline from src.anchor to dst.anchor
    const dir = dst.anchor > src.anchor ? 1 : -1;
    for (let p = src.anchor; p !== dst.anchor; p += dir) {
      const next = p + dir;
      steps.push({ ply: next, branch: null, move: state.positions[Math.max(p, next)]?.move, forward: dir > 0 });
    }
    // 3. Walk forward into dst branch
    for (let i = 0; i < dst.chain.length; i++) {
      steps.push({ ply: dst.anchor, branch: { id: dst.chain[i].id, step: dst.chain[i].step }, move: dst.chain[i].move, forward: true });
    }
  }
  return steps;
}

async function runTransitionSteps(steps) {
  if (!steps.length) return;
  const run = ++plyJumpRun;
  state.moving = true;
  root.querySelectorAll(".rev-nav button").forEach(b => { b.disabled = true; });
  try {
    root.querySelector(".board .best-arrow")?.remove();
    const oldBadge = root.querySelector(".board .move-badge");
    if (oldBadge && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      await oldBadge.animate([
        { opacity: 1, transform: "scale(1)" },
        { opacity: 0, transform: "scale(0.2)" }
      ], { duration: 110, easing: "ease-in", fill: "forwards" }).finished.catch(() => {});
      if (run !== plyJumpRun) return;
    }

    const total = steps.length;
    const stepDuration = total === 1 ? 170 : Math.max(16, Math.round(Math.min(2500, total * 85) / total));

    for (let i = 0; i < total; i++) {
      if (run !== plyJumpRun) return;
      const st = steps[i];
      const isLast = i === total - 1;
      state.ply = st.ply;
      state.activeBranch = st.branch;
      const pos = currentPosition();
      const cached = state.analyses.get(positionKey(pos));
      if (cached) state.analysis = cached;
      render();
      if (!state.activeBranch) startEngine();
      else updateAnalysis();

      if (st.move) {
        playLocalSound(st.move);
        const anim = animateMove(st.move, st.forward, { duration: stepDuration, isLast, forceTrail: total > 1 });
        if (anim) await anim.finished.catch(() => {});
      }
    }
    const finalPos = currentPosition();
    if (state.activeBranch) {
      pauseMainAnalysis();
      if (!state.analyses.get(positionKey(finalPos))) analyzeBranchPosition(finalPos);
    } else {
      void analysisLoop();
    }
  } finally {
    if (run === plyJumpRun) {
      state.moving = false;
      const maxPly = maxAnalyzedPly();
  root.querySelectorAll(".moves-panel .mv-cell[data-ply]").forEach(btn => {
    btn.disabled = Number(btn.dataset.ply) > maxPly;
  });
  const foot = root.querySelector(".mv-foot");
  if (foot) {
    const t = document.createElement("template");
    t.innerHTML = movesFootHtml();
    foot.replaceWith(t.content.firstElementChild);
  }
  const panel = root.querySelector(".review-panel");
      if (panel) {
        const h = panel.style.height;
        const t = document.createElement("template");
        t.innerHTML = reviewPanelHtml();
        const next = t.content.firstElementChild;
        if (h) next.style.height = h;
        panel.replaceWith(next);
        bindNavButtons(next);
      }
    }
  }
}

async function selectBranchMove(branchId, targetStep) {
  if (state.moving) return;
  if (!state.branchMap.has(branchId)) return;
  stopBranchStream();
  state.selectedSq = null;
  await runTransitionSteps(buildTransitionSteps({ branchId, step: targetStep }));
}

async function playCustomMove(from, to, animate = true) {
  const pos = currentPosition();
  if (!pos) return false;
  const chess = new Chess(pos.fen);
  const legal = chess.moves({ square: from, verbose: true }).find(m => m.to === to);
  if (!legal) return false;
  const played = chess.move({ from, to, promotion: legal.promotion ? "q" : undefined });
  const newPos = { fen: chess.fen(), san: played.san, move: played };
  state.selectedSq = null;
  stopBranchStream();

  // Pop out existing move review icon before playing the custom move
  const oldBadge = root.querySelector(".board .move-badge");
  if (oldBadge && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    await oldBadge.animate([
      { opacity: 1, transform: "scale(1)" },
      { opacity: 0, transform: "scale(0.2)" }
    ], { duration: 110, easing: "ease-in", fill: "forwards" }).finished.catch(() => {});
  }

  // If on mainline and user played the actual next mainline move, just advance mainline
  if (!state.activeBranch && state.positions[state.ply + 1]?.san === played.san) {
    void selectPly(state.ply + 1);
    return true;
  }

  if (state.activeBranch) {
    const { id, step } = state.activeBranch;
    const meta = state.branchMap.get(id);
    const br = meta.branch;
    if (step < br.moves.length - 1) {
      if (br.moves[step + 1].san === played.san) {
        state.activeBranch = { id, step: step + 1 };
      } else {
        // Branch inside a branch without deleting the rest of the current branch!
        const kids = br.moves[step].branches;
        const existing = kids.find(b => b.moves[0]?.san === played.san);
        if (existing) {
          state.activeBranch = { id: existing.id, step: 0 };
        } else {
          const child = createBranch(meta.anchor, id, step, newPos);
          state.activeBranch = { id: child.id, step: 0 };
        }
      }
    } else {
      br.moves.push({ ...newPos, branches: [] });
      state.activeBranch = { id, step: step + 1 };
    }
  } else {
    const anchor = state.ply;
    const list = state.branches.get(anchor) || [];
    const existing = list.find(b => b.moves[0]?.san === played.san);
    if (existing) {
      state.activeBranch = { id: existing.id, step: 0 };
    } else {
      const child = createBranch(anchor, null, -1, newPos);
      state.activeBranch = { id: child.id, step: 0 };
    }
  }
  const activePos = currentPosition();
  const cached = state.analyses.get(positionKey(activePos));
  if (cached) state.analysis = cached;
  else state.analyzingBranch = true;
  render();
  playLocalSound(played);
  if (animate) animateMove(played, true, { duration: 170, isLast: true, forceTrail: false });
  if (!cached) analyzeBranchPosition(activePos);
  return true;
}

function onSquareClick(sq) {
  if (state.moving) return;
  if (!state.activeBranch && state.ply === 0) return;
  const pos = currentPosition();
  if (!pos) return;
  const chess = new Chess(pos.fen);

  if (state.selectedSq) {
    if (state.selectedSq === sq) {
      state.selectedSq = null;
      render();
      return;
    }
    if (chess.moves({ square: state.selectedSq, verbose: true }).some(m => m.to === sq)) {
      void playCustomMove(state.selectedSq, sq, true);
      return;
    }
  }

  const p = chess.get(sq);
  if (p && p.color === chess.turn()) {
    state.selectedSq = sq;
    root.querySelector(".board .best-arrow")?.remove();
    render();
  } else if (state.selectedSq) {
    state.selectedSq = null;
    render();
  }
}

function pauseMainAnalysis() {
  if (job) {
    const j = job;
    job = null;
    wsSend({ type: "stop_analysis" });
    j.resolve(false);
  }
}

function analyzeBranchPosition(pos) {
  pauseMainAnalysis();
  stopBranchStream();
  const key = positionKey(pos);
  state.analyzingBranch = true;
  activeBranchJob = { fen: pos.fen, key, gameIdx: state.game, best: null, lastUpdate: -Infinity };
  wsSend({ type: "analyze_branch", fen: pos.fen, depth: 20 });
}

function finishBranchJob(bJob) {
  if (activeBranchJob !== bJob) return;
  activeBranchJob = null;
  state.analyzingBranch = false;
  if (bJob.best) {
    state.analysis = bJob.best;
    state.analyses.set(bJob.key, bJob.best);
  }
  const g = state.games[bJob.gameIdx];
  const done = g && analyzedGames.has(gameId(g));
  updateGameProgressUi(bJob.gameIdx, done ? 1 : 0, done ? 1 : 0);
  updateAnalysis(true);
}

let plyJumpRun = 0;
async function selectPly(target) {
  if (state.moving) return;
  const maxPly = maxAnalyzedPly();
  target = Math.max(0, Math.min(target, maxPly));
  stopBranchStream();
  state.selectedSq = null;
  if (!state.activeBranch && target === state.ply) return;
  await runTransitionSteps(buildTransitionSteps({ ply: target }));
}

function playLocalSound(move) {
  const game = state.games[state.game];
  const ownColor = game.white.username.toLowerCase() === state.user ? "w" : "b";
  let cue = move.color === ownColor ? "move-self" : "move-opponent";
  if (move.captured) cue = "capture";
  if (move.flags.includes("k") || move.flags.includes("q")) cue = "castle";
  if (move.promotion) cue = "promote";
  if (/[+#]$/.test(move.san)) cue = "move-check";
  const sound = new Audio(`${BASE}/sounds/default/` + cue + ".mp3");
  void sound.play().catch(() => {});
}

function animateMove(move, forward, opts = {}) {
  const { duration = 170, isLast = true, forceTrail = false } = opts;
  const badge = root.querySelector(".board .move-badge");
  const arrow = root.querySelector(".board .best-arrow");
  const hls = [...root.querySelectorAll(".board .sq-hl")];
  if (badge) badge.style.opacity = "0";
  if (arrow) arrow.style.opacity = "0";
  hls.forEach(el => { el.style.opacity = "0"; });
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    if (isLast) {
      if (badge) badge.style.opacity = "";
      if (arrow) arrow.style.opacity = "";
      hls.forEach(el => { el.style.opacity = ""; });
    }
    return null;
  }
  const square = name => root.querySelector(`.board [data-square="${name}"]`);
  function slide(from, to, z = 4) {
    const origin = square(forward ? from : to)?.getBoundingClientRect();
    const target = square(forward ? to : from);
    const piece = target?.querySelector("img");
    if (!origin || !piece) return null;
    const end = target.getBoundingClientRect();
    const boardEl = root.querySelector(".board");
    if (!boardEl) return null;
    const b = boardEl.getBoundingClientRect();
    if (forward || forceTrail) {
      const x1 = origin.left - b.left + origin.width / 2, y1 = origin.top - b.top + origin.height / 2;
      const x2 = end.left - b.left + end.width / 2, y2 = end.top - b.top + end.height / 2;
      const dist = Math.hypot(x2 - x1, y2 - y1), angle = Math.atan2(y2 - y1, x2 - x1);
      const trail = document.createElement("div");
      const tint = move.color === "w" ? "255,255,255,0.28" : "20,20,20,0.24";
      trail.style.cssText = `position:absolute;left:${x1}px;top:${y1}px;width:${dist}px;height:${origin.height * 0.62}px;transform-origin:0 50%;transform:translate(0,-50%) rotate(${angle}rad);background:linear-gradient(90deg,rgba(${tint.slice(0,-4)}0) 0%,rgba(${tint}) 100%);filter:blur(4px);pointer-events:none;z-index:2;border-radius:999px`;
      boardEl.append(trail);
      trail.animate([{ opacity: 0.95 }, { opacity: 0.65, offset: 0.35 }, { opacity: 0 }], { duration: Math.max(160, duration * 2.2), easing: "ease-out" }).onfinish = () => trail.remove();
    }
    // Float the sliding piece directly on .board so no square background ever clips another piece (e.g. castling)
    const floater = document.createElement("img");
    floater.src = piece.src;
    floater.alt = "";
    const pRect = piece.getBoundingClientRect();
    floater.style.cssText = `position:absolute;left:${pRect.left - b.left}px;top:${pRect.top - b.top}px;width:${pRect.width}px;height:${pRect.height}px;object-fit:contain;pointer-events:none;z-index:${z};filter:grayscale(1)`;
    piece.style.opacity = "0";
    boardEl.append(floater);
    const animation = floater.animate([
      { transform: `translate(${origin.x - end.x}px, ${origin.y - end.y}px)` },
      { transform: "translate(0, 0)" }
    ], { duration, easing: "ease-out" });
    animation.onfinish = () => { floater.remove(); piece.style.opacity = ""; };
    animation.oncancel = () => { floater.remove(); piece.style.opacity = ""; };
    return animation;
  }
  const mainAnim = slide(move.from, move.to, 4);
  if (isLast) {
    const showArrow = () => {
      if (arrow) {
        arrow.style.opacity = "";
        arrow.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: "ease-out" });
      }
    };
    const popBadge = () => {
      hls.forEach(el => {
        el.style.opacity = "";
        el.animate([{ opacity: 0 }, { opacity: 0.45 }], { duration: 250, easing: "ease-out" });
      });
      if (badge) {
        badge.style.opacity = "";
        const popAnim = badge.animate([
          { opacity: 0, transform: "scale(0.3)" },
          { opacity: 1, transform: "scale(1.12)", offset: 0.7 },
          { opacity: 1, transform: "scale(1)" }
        ], { duration: 250, easing: "cubic-bezier(0.34, 1.56, 0.64, 1)" });
        popAnim.addEventListener("finish", showArrow, { once: true });
      } else {
        showArrow();
      }
    };
    if (mainAnim) mainAnim.addEventListener("finish", popBadge, { once: true });
    else popBadge();
  }
  if (forward && move.captured) {
    const capturedSquare = move.flags.includes("e") ? move.to[0] + move.from[1] : move.to;
    const target = square(capturedSquare);
    if (target) {
      const ghost = document.createElement("img");
      ghost.src = piece({ color: move.color === "w" ? "b" : "w", type: move.captured });
      ghost.alt = "";
      ghost.style.cssText = "position:absolute;inset:2%;pointer-events:none;z-index:0";
      target.append(ghost);
      ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: Math.min(130, duration) }).onfinish = () => ghost.remove();
    }
  }
  if (move.flags.includes("k")) slide("h" + move.from[1], "f" + move.from[1], 5);
  if (move.flags.includes("q")) slide("a" + move.from[1], "d" + move.from[1], 5);
  return mainAnim;
}

function updateAnalysis(fadeArrow = false) {
  const bar = root.querySelector(".eval");
  if (bar) {
    const template = document.createElement("template");
    template.innerHTML = evalBar();
    const next = template.content.firstElementChild;
    for (const color of ["black", "white"]) {
      bar.querySelector("." + color).style.height = next.querySelector("." + color).style.height;
    }
    bar.querySelector("b").replaceWith(next.querySelector("b"));
  }
  const boardEl = root.querySelector(".board");
  if (boardEl && state.games[state.game]) {
    const orientation = state.games[state.game].black.username.toLowerCase() === state.user ? "black" : "white";
    const currPos = currentPosition();
    const cls = state.analyzingBranch ? null : classifyPosition(parentPosition(), currPos, state.activeBranch ? -1 : state.ply);
    const lastMove = currPos?.move;
    const arrowMove = (state.analyzingBranch || state.selectedSq) ? null : state.analysis?.best;
    boardEl.querySelector(".best-arrow")?.remove();
    const svg = bestArrow(arrowMove, orientation);
    if (svg) {
      boardEl.insertAdjacentHTML("beforeend", svg);
      if (fadeArrow) {
        boardEl.querySelector(".best-arrow")?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, easing: "ease-out" });
      }
    }
    boardEl.querySelectorAll(".move-badge,.sq-hl").forEach(el => el.remove());
    if (lastMove && cls) {
      for (const sq of [lastMove.from, lastMove.to]) {
        const el = boardEl.querySelector(`[data-square="${sq}"]`);
        if (el) {
          el.insertAdjacentHTML("afterbegin", `<span class="sq-hl" style="background:${cls.color}"></span>`);
          if (fadeArrow) el.querySelector(".sq-hl")?.animate([{ opacity: 0 }, { opacity: 0.45 }], { duration: 250, easing: "ease-out" });
        }
      }
      boardEl.insertAdjacentHTML("beforeend", moveBadgeHtml(cls, lastMove.to, orientation));
      if (fadeArrow) {
        boardEl.querySelector(".move-badge")?.animate([
          { opacity: 0, transform: "scale(0.3)" },
          { opacity: 1, transform: "scale(1.12)", offset: 0.7 },
          { opacity: 1, transform: "scale(1)" }
        ], { duration: 250, easing: "cubic-bezier(0.34, 1.56, 0.64, 1)" });
      }
    }
  }
  const maxPly = maxAnalyzedPly();
  root.querySelectorAll(".moves-panel .mv-cell[data-ply]").forEach(btn => {
    btn.disabled = Number(btn.dataset.ply) > maxPly;
  });
  const foot = root.querySelector(".mv-foot");
  if (foot) {
    const t = document.createElement("template");
    t.innerHTML = movesFootHtml();
    foot.replaceWith(t.content.firstElementChild);
  }
  const panel = root.querySelector(".review-panel");
  if (panel) {
    const h = panel.style.height;
    const t = document.createElement("template");
    t.innerHTML = reviewPanelHtml();
    const next = t.content.firstElementChild;
    if (h) next.style.height = h;
    panel.replaceWith(next);
    next.querySelectorAll("[data-ply]").forEach(x => x.onclick = () => selectPly(Number(x.dataset.ply)));
    bindNavButtons(next);
  }
}
function positionKey(position) { return position?.fen || ""; }
// Show the cached evaluation for the current ply. If it is not analyzed yet,
// keep the previous value so the bar stays where it was.
function analyzedCount() { return state.positions.filter(p => state.analyses.has(positionKey(p))).length; }
function startEngine() {
  const position = state.positions[state.ply];
  if (!position) return;
  const cached = state.analyses.get(positionKey(position));
  if (cached) state.analysis = cached;
  state.status = analyzedCount() >= state.positions.length
    ? "Stockfish 19 · game analyzed"
    : `Stockfish 19 · analyzing game ${analyzedCount()}/${state.positions.length}`;
  updateAnalysis();
}

// One engine job at a time over WebSocket.
// Results are saved per-user in SQLite on the server, so finished games are never re-analyzed.
const analyzedGames = new Set();
const gameProgress = new Map();
let job = null;     // { index, id, positions, received, resolve }
let looping = false;

function updateGameProgressUi(index, done, total) {
  const btn = root.querySelector(`.game-item[data-game="${index}"]`);
  if (!btn) return;
  const finished = done >= total && total > 0;
  let bar = btn.querySelector(".game-prog");
  if (finished) {
    bar?.remove();
    btn.classList.add("analyzed");
  } else if (done > 0 && total > 0) {
    if (!bar) {
      bar = document.createElement("i");
      bar.className = "game-prog";
      btn.append(bar);
    }
    bar.style.width = Math.min(100, Math.round((done / total) * 100)) + "%";
  }
}

function preloadAnalyses() {
  if (job && job.index !== state.game) pauseMainAnalysis();
  void analysisLoop();
}

function nextGameToAnalyze() {
  if (state.activeBranch) return -1;
  return analyzedCount() >= state.positions.length ? -1 : state.game;
}

async function analysisLoop() {
  if (looping) return;
  looping = true;
  try {
    for (;;) {
      if (!state.games.length) break;
      const index = nextGameToAnalyze();
      if (index < 0) break;
      const finished = await analyzeGame(index);
      if (finished) {
        analyzedGames.add(gameId(state.games[index]));
        updateGameProgressUi(index, 1, 1);
        break;
      }
      break;
    }
  } finally {
    looping = false;
  }
}

function analyzeGame(index) {
  const game = state.games[index];
  const id = gameId(game);
  const positions = index === state.game ? state.positions : parsePgn(game.pgn);
  return new Promise(resolve => {
    job = { index, id, positions, received: 0, resolve };
    wsSend({ type: "analyze_game", gameId: id, fens: positions.map(p => p.fen) });
  });
}

function handleWsMessage(msg) {
  if (msg.type === "sync_progress") {
    state.syncText = `Downloading ${msg.done}/${msg.total} (${msg.month})…`;
    if (state.loading) {
      const m = root.querySelector(".games .message");
      if (m) m.innerHTML = `<span class="spinner"></span>${esc(state.syncText)}`;
      const emp = root.querySelector(".empty");
      if (emp) emp.textContent = state.syncText;
    }
    return;
  }

  if (msg.type === "error") {
    refreshing = false;
    document.querySelector("#reload")?.classList.remove("spinning");
    if (!state.positions.length) {
      state.error = msg.message || "Could not load games.";
      state.loading = false;
      render();
    }
    return;
  }

  if (msg.type === "games") {
    refreshing = false;
    document.querySelector("#reload")?.classList.remove("spinning");
    state.syncText = "";
    const sorted = msg.games || [];
    analyzedGames.clear();
    for (const id of (msg.analyzedGameIds || [])) analyzedGames.add(id);
    const initial = !state.positions.length;
    if (initial) {
      if (!sorted.length) {
        state.error = "No standard games found.";
        state.loading = false;
        render();
        return;
      }
      state.positions = parsePgn(sorted[0].pgn, sorted[0].time_control);
      state.games = sorted;
      state.game = 0;
      state.ply = 0;
      state.loading = false;
      render();
      startEngine();
      void preloadAnalyses();
    } else {
      const current = state.games[state.game] ? gameId(state.games[state.game]) : null;
      const prevLen = state.games.length;
      state.games = sorted;
      const nextIdx = current ? sorted.findIndex(g => gameId(g) === current) : 0;
      state.game = nextIdx >= 0 ? nextIdx : 0;
      if (sorted.length !== prevLen) {
        const list = root.querySelector(".games");
        if (list) {
          const scroll = list.scrollTop;
          list.innerHTML = listHtml();
          list.scrollTop = scroll;
          list.querySelectorAll("[data-game]").forEach(button => {
            button.onclick = () => selectGame(Number(button.dataset.game));
          });
        }
        const countSpan = root.querySelector(".workspace > aside > header .aside-meta span");
        if (countSpan) countSpan.textContent = sorted.length + " Games";
        void analysisLoop();
      }
    }
    return;
  }

  if (msg.type === "game_analysis") {
    if (!job || job.id !== msg.gameId) return;
    const position = job.positions[msg.index];
    const info = position && parseInfo(msg.line, position.fen);
    if (info) {
      state.analyses.set(positionKey(position), info);
      job.received++;
    }
    gameProgress.set(job.id, { done: job.received, total: job.positions.length });
    updateGameProgressUi(job.index, job.received, job.positions.length);
    if (state.games[state.game] && gameId(state.games[state.game]) === job.id) startEngine();
    return;
  }

  if (msg.type === "game_analysis_done") {
    if (!job || job.id !== msg.gameId) return;
    const doneJob = job;
    job = null;
    doneJob.resolve(doneJob.received >= doneJob.positions.length);
    return;
  }

  if (msg.type === "branch_analysis") {
    if (!activeBranchJob || activeBranchJob.fen !== msg.fen) return;
    const line = msg.line || "";
    if (line.startsWith("bestmove ")) {
      finishBranchJob(activeBranchJob);
      return;
    }
    const info = parseInfo(line, msg.fen);
    if (!info) return;
    if (info.mpv === 2) {
      if (activeBranchJob.best && info.depth >= activeBranchJob.best.depth) {
        activeBranchJob.best.cp2 = info.cp;
        activeBranchJob.best.mate2 = info.mate;
        activeBranchJob.best.best2 = info.best;
      }
      return;
    }
    if (activeBranchJob.best && info.depth < activeBranchJob.best.depth) return;
    if (activeBranchJob.best) {
      info.cp2 = activeBranchJob.best.cp2;
      info.mate2 = activeBranchJob.best.mate2;
      info.best2 = activeBranchJob.best.best2;
    }
    activeBranchJob.best = info;
    state.analysis = info;
    updateGameProgressUi(activeBranchJob.gameIdx, Math.min(19, info.depth), 20);
    if (performance.now() - activeBranchJob.lastUpdate >= 100) {
      activeBranchJob.lastUpdate = performance.now();
      updateAnalysis();
    }
    return;
  }

  if (msg.type === "branch_analysis_done") {
    if (activeBranchJob && activeBranchJob.fen === msg.fen) {
      finishBranchJob(activeBranchJob);
    }
    return;
  }

  if (msg.type === "sync_done") {
    refreshing = false;
    document.querySelector("#reload")?.classList.remove("spinning");
    return;
  }

  if (msg.type === "live_status") {
    state.liveWatching = Boolean(msg.watching);
    state.liveState = msg.state || "stopped";
    state.liveMessage = msg.message || "";
    render();
    return;
  }

  if (msg.type === "live_found") {
    if (!state.livePopup) {
      window.open(
        `${BASE}/live/${encodeURIComponent(state.user)}`,
        "chessoby_live",
        "popup=yes,width=1246,height=880,resizable=no,menubar=no,toolbar=no,location=no,status=no"
      );
    }
    return;
  }

  if (msg.type === "live_state" && state.livePopup) {
    const s = msg.session;
    if (!s) return;
    const liveGame = {
      uuid: s.gameId,
      url: `live://${s.gameId}`,
      pgn: s.pgn || "",
      time_class: "live",
      time_control: "",
      end_time: Math.floor(Date.now() / 1000),
      white: s.white || { username: state.user, rating: 0, result: "*" },
      black: s.black || { username: "Opponent", rating: 0, result: "*" },
    };
    const wasAtEnd = !state.positions.length || state.ply >= state.positions.length - 1;
    state.games = [liveGame];
    state.game = 0;
    state.positions = parsePgn(liveGame.pgn, liveGame.time_control);
    if (s.analyses) {
      for (const [fen, line] of Object.entries(s.analyses)) {
        const info = parseInfo(line, fen);
        if (info) state.analyses.set(positionKey({ fen }), info);
      }
    }
    if (wasAtEnd && !state.activeBranch) {
      state.ply = Math.max(0, state.positions.length - 1);
    }
    state.loading = false;
    render();
    if (!state.activeBranch) startEngine();
    return;
  }
}

function openUser(username) {
  pauseMainAnalysis();
  stopBranchStream();
  closeSocket();
  refreshing = false;
  state.user = username.toLowerCase();
  state.games = [];
  state.game = 0;
  state.positions = [];
  state.ply = 0;
  state.analysis = null;
  state.analyses = new Map();
  state.branches = new Map();
  state.branchMap = new Map();
  state.branchSeq = 0;
  state.activeBranch = null;
  state.selectedSq = null;
  state.loading = true;
  state.error = "";
  state.syncText = `Connecting to ${state.user}…`;
  analyzedGames.clear();
  gameProgress.clear();
  render();

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}${BASE}/ws/${encodeURIComponent(state.user)}`);
  ws.onopen = () => {
    for (const queued of wsSendQueue) ws.send(queued);
    wsSendQueue = [];
    void load(false);
  };
  ws.onmessage = event => {
    try {
      handleWsMessage(JSON.parse(event.data));
    } catch {}
  };
  ws.onerror = () => {
    refreshing = false;
    if (!state.positions.length) {
      state.error = "WebSocket connection failed.";
      state.loading = false;
      render();
    }
  };
  ws.onclose = () => {
    refreshing = false;
    if (job) {
      const j = job;
      job = null;
      j.resolve(false);
    }
  };
}

function loadRecentUsers() {
  fetch(`${BASE}/api/users`)
    .then(r => r.ok ? r.json() : { users: [] })
    .then(data => {
      state.recentUsers = data.users || [];
      if (!state.user) renderHome();
    })
    .catch(() => {});
}

function navigateToUser(username) {
  const clean = username.trim().toLowerCase();
  if (!clean) return;
  const target = `${BASE}/u/${encodeURIComponent(clean)}`;
  if (location.pathname !== target) history.pushState({ user: clean }, "", target);
  openUser(clean);
}

function navigateHome() {
  pauseMainAnalysis();
  stopBranchStream();
  closeSocket();
  state.user = "";
  state.games = [];
  state.positions = [];
  state.error = "";
  state.loading = false;
  const homePath = BASE ? `${BASE}/` : "/";
  if (location.pathname !== homePath) history.pushState({}, "", homePath);
  renderHome();
  loadRecentUsers();
}

function openLivePopup(username) {
  pauseMainAnalysis();
  stopBranchStream();
  closeSocket();
  refreshing = false;
  state.livePopup = true;
  state.user = username.toLowerCase();
  state.games = [];
  state.game = 0;
  state.positions = [];
  state.ply = 0;
  state.analysis = null;
  state.analyses = new Map();
  state.branches = new Map();
  state.branchMap = new Map();
  state.branchSeq = 0;
  state.activeBranch = null;
  state.selectedSq = null;
  state.loading = false;
  state.error = "";
  state.syncText = "Waiting for live game…";
  document.title = `Chessoby Live · ${state.user}`;
  render();

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}${BASE}/ws/${encodeURIComponent(state.user)}`);
  ws.onopen = () => {
    for (const queued of wsSendQueue) ws.send(queued);
    wsSendQueue = [];
  };
  ws.onmessage = event => {
    try {
      handleWsMessage(JSON.parse(event.data));
    } catch {}
  };
}

function bootFromUrl() {
  const relPath = BASE && location.pathname.startsWith(BASE) ? (location.pathname.slice(BASE.length) || "/") : location.pathname;
  const liveM = relPath.match(/^\/live\/([^/]+)\/?$/);
  if (liveM) {
    openLivePopup(decodeURIComponent(liveM[1]));
    return;
  }
  state.livePopup = false;
  const m = relPath.match(/^\/u\/([^/]+)\/?$/);
  if (m) {
    openUser(decodeURIComponent(m[1]));
  } else {
    state.user = "";
    renderHome();
    loadRecentUsers();
  }
}

window.addEventListener("popstate", bootFromUrl);
window.addEventListener("pagehide", () => closeSocket());
window.addEventListener("pageshow", event => {
  if (event.persisted && state.user) startEngine();
});
window.addEventListener("resize", () => { if (state.user && state.positions.length) render(); });
bootFromUrl();
