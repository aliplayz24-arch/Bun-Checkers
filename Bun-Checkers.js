#!/usr/bin/env bun
// checkers.js — Single-File Cross-Platform Checkers on Bun (Windows 10/11, Linux, macOS)
// Built-in Bun Networking: Bun.serve (perMessageDeflate + Ping/Pong), Bun.udpSocket (STUN + UPnP), bunx tunnel + SSH/Cloudflare fallbacks.
// Run: bun run checkers.js [--port 3002] [--lan-only] [--public-url https://...] [--tunnel-token ...] [--no-open]

import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import dns from "node:dns/promises";

// ============================================================================
// 1. SHARED CHECKERS ENGINE + ALPHA-BETA AI
// ============================================================================
function createCheckersEngine() {
  const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"];

  function pieceColor(p) {
    if (!p) return null;
    return p === "r" || p === "rk" ? "r" : "b";
  }
  function isKing(p) { return p === "rk" || p === "bk"; }
  function oppositeColor(c) { return c === "r" ? "b" : "r"; }
  function squareToAlg(sq) { return FILES[sq & 7] + (8 - (sq >> 3)); }

  function getPositionKey(state) {
    let s = "";
    for (let i = 0; i < 64; i++) s += (state.board[i] || ".") + ",";
    return s + "|" + state.turn + "|" + (state.mustJumpFrom === null ? "-" : state.mustJumpFrom);
  }

  function createInitialState(opts) {
    const o = opts || {};
    const variant = o.variant || "classic";
    const board = new Array(64).fill(null);

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if ((r + c) % 2 === 1) {
          if (r <= 2) board[r * 8 + c] = "b";
          else if (r >= 5) board[r * 8 + c] = "r";
        }
      }
    }

    const state = {
      board: board,
      turn: "r",
      mustJumpFrom: null,
      variant: variant,
      flyingKings: variant === "flying" ? true : !!o.flyingKings,
      menCaptureBack: variant === "flying" ? true : !!o.menCaptureBack,
      forcedCapture: o.forcedCapture !== false,
      halfmove: 0,
      history: [],
      positionCounts: {},
    };
    state.positionCounts[getPositionKey(state)] = 1;
    return state;
  }

  function cloneState(state, includeHistory) {
    const keep = includeHistory !== false;
    return {
      board: state.board.slice(),
      turn: state.turn,
      mustJumpFrom: state.mustJumpFrom,
      variant: state.variant,
      flyingKings: state.flyingKings,
      menCaptureBack: state.menCaptureBack,
      forcedCapture: state.forcedCapture,
      halfmove: state.halfmove,
      history: keep ? state.history.map(function (h) { return Object.assign({}, h); }) : [],
      positionCounts: keep ? Object.assign({}, state.positionCounts) : {},
    };
  }

  function getPieceMoveDirs(p, forCapture, menCaptureBack) {
    if (isKing(p) || (forCapture && menCaptureBack)) return [[-1, -1], [-1, 1], [1, -1], [1, 1]];
    return pieceColor(p) === "r" ? [[-1, -1], [-1, 1]] : [[1, -1], [1, 1]];
  }

  function generateMovesForSquare(state, sq) {
    const board = state.board, p = board[sq];
    if (!p || pieceColor(p) !== state.turn) return { jumps: [], simples: [] };

    const r = sq >> 3, c = sq & 7, opp = oppositeColor(state.turn);
    const jumps = [], simples = [], kingFlying = isKing(p) && state.flyingKings;

    const capDirs = getPieceMoveDirs(p, true, state.menCaptureBack);
    for (let d = 0; d < capDirs.length; d++) {
      const dr = capDirs[d][0], dc = capDirs[d][1];
      if (kingFlying) {
        let nr = r + dr, nc = c + dc, victimSq = -1;
        while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
          const curSq = nr * 8 + nc, curP = board[curSq];
          if (victimSq === -1) {
            if (curP) { if (pieceColor(curP) === opp) victimSq = curSq; else break; }
          } else {
            if (curP) break;
            jumps.push({ from: sq, to: curSq, capturedSq: victimSq, capturedPiece: board[victimSq] });
          }
          nr += dr; nc += dc;
        }
      } else {
        const mr = r + dr, mc = c + dc, lr = r + dr * 2, lc = c + dc * 2;
        if (lr >= 0 && lr < 8 && lc >= 0 && lc < 8) {
          const midSq = mr * 8 + mc, landSq = lr * 8 + lc, midP = board[midSq];
          if (midP && pieceColor(midP) === opp && !board[landSq]) {
            jumps.push({ from: sq, to: landSq, capturedSq: midSq, capturedPiece: midP });
          }
        }
      }
    }

    if (state.mustJumpFrom === null) {
      const moveDirs = getPieceMoveDirs(p, false, state.menCaptureBack);
      for (let d = 0; d < moveDirs.length; d++) {
        const dr = moveDirs[d][0], dc = moveDirs[d][1];
        if (kingFlying) {
          let nr = r + dr, nc = c + dc;
          while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
            const curSq = nr * 8 + nc;
            if (board[curSq]) break;
            simples.push({ from: sq, to: curSq, capturedSq: null, capturedPiece: null });
            nr += dr; nc += dc;
          }
        } else {
          const nr = r + dr, nc = c + dc;
          if (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
            const landSq = nr * 8 + nc;
            if (!board[landSq]) simples.push({ from: sq, to: landSq, capturedSq: null, capturedPiece: null });
          }
        }
      }
    }

    return { jumps: jumps, simples: simples };
  }

  function generateLegalMoves(state) {
    if (state.mustJumpFrom !== null) return generateMovesForSquare(state, state.mustJumpFrom).jumps;
    const allJumps = [], allSimples = [];
    for (let sq = 0; sq < 64; sq++) {
      const p = state.board[sq];
      if (!p || pieceColor(p) !== state.turn) continue;
      const res = generateMovesForSquare(state, sq);
      for (let i = 0; i < res.jumps.length; i++) allJumps.push(res.jumps[i]);
      for (let i = 0; i < res.simples.length; i++) allSimples.push(res.simples[i]);
    }
    if (allJumps.length > 0 && state.forcedCapture) return allJumps;
    return allJumps.concat(allSimples);
  }

  function applyMoveRaw(state, move, trackHistory) {
    const next = cloneState(state, trackHistory);
    const p = next.board[move.from], movingColor = next.turn, isCapture = move.capturedSq !== null;

    next.board[move.from] = null;
    if (isCapture) next.board[move.capturedSq] = null;

    const destRow = move.to >> 3;
    let promoted = false, finalPiece = p;
    if (!isKing(p)) {
      if (movingColor === "r" && destRow === 0) { finalPiece = "rk"; promoted = true; }
      else if (movingColor === "b" && destRow === 7) { finalPiece = "bk"; promoted = true; }
    }
    next.board[move.to] = finalPiece;

    next.halfmove = (isCapture || !isKing(p)) ? 0 : (state.halfmove + 1);

    let continueJump = false;
    if (isCapture && !promoted) {
      next.mustJumpFrom = move.to;
      if (generateMovesForSquare(next, move.to).jumps.length > 0) continueJump = true;
      else next.mustJumpFrom = null;
    } else {
      next.mustJumpFrom = null;
    }

    if (!continueJump) next.turn = oppositeColor(movingColor);

    if (trackHistory) {
      const notation = squareToAlg(move.from) + (isCapture ? "×" : "-") + squareToAlg(move.to) + (promoted ? " (K)" : "");
      next.history.push({
        from: move.from, to: move.to, color: movingColor, piece: p,
        capturedSq: move.capturedSq, capturedPiece: move.capturedPiece,
        promoted: promoted, continueJump: continueJump, notation: notation,
      });
      const key = getPositionKey(next);
      next.positionCounts[key] = (next.positionCounts[key] || 0) + 1;
    }

    return { state: next, continueJump: continueJump, promoted: promoted };
  }

  function makeMove(state, from, to) {
    const legal = generateLegalMoves(state);
    const move = legal.find(function (m) { return m.from === from && m.to === to; });
    if (!move) return null;
    const res = applyMoveRaw(state, move, true);
    return { state: res.state, move: res.state.history[res.state.history.length - 1] };
  }

  function countPieces(board) {
    let rMen = 0, rKings = 0, bMen = 0, bKings = 0;
    for (let i = 0; i < 64; i++) {
      const p = board[i];
      if (p === "r") rMen++; else if (p === "rk") rKings++;
      else if (p === "b") bMen++; else if (p === "bk") bKings++;
    }
    return { rMen: rMen, rKings: rKings, bMen: bMen, bKings: bKings, rTotal: rMen + rKings, bTotal: bMen + bKings };
  }

  function getGameStatus(state) {
    const counts = countPieces(state.board), isAnti = state.variant === "anti";
    if (counts.rTotal === 0) return { over: true, result: "elimination", winner: isAnti ? "r" : "b" };
    if (counts.bTotal === 0) return { over: true, result: "elimination", winner: isAnti ? "b" : "r" };
    if (generateLegalMoves(state).length === 0) return { over: true, result: "no-moves", winner: isAnti ? state.turn : oppositeColor(state.turn) };
    if (state.halfmove >= 80) return { over: true, result: "40-move-draw", winner: "draw" };
    if ((state.positionCounts[getPositionKey(state)] || 0) >= 3) return { over: true, result: "threefold", winner: "draw" };
    return { over: false, result: null, winner: null };
  }

  function evaluateState(state) {
    const counts = countPieces(state.board), kingVal = state.flyingKings ? 250 : 185;
    let score = (counts.rMen * 100 + counts.rKings * kingVal) - (counts.bMen * 100 + counts.bKings * kingVal);
    for (let sq = 0; sq < 64; sq++) {
      const p = state.board[sq]; if (!p) continue;
      const r = sq >> 3, c = sq & 7; let pos = 0;
      if (r >= 2 && r <= 5 && c >= 2 && c <= 5) pos += 10;
      if (r >= 3 && r <= 4 && c >= 3 && c <= 4) pos += 6;
      if (p === "r") { pos += (7 - r) * 5; if (r === 7) pos += 14; }
      else if (p === "b") { pos += r * 5; if (r === 0) pos += 14; }
      score += pieceColor(p) === "r" ? pos : -pos;
    }
    if (state.variant === "anti") score = -score;
    return state.turn === "r" ? score : -score;
  }

  const ABORT = Symbol("ABORT");

  function negamax(state, depth, alpha, beta, ctx) {
    if ((++ctx.nodes & 1023) === 0 && Date.now() >= ctx.deadline) throw ABORT;
    if (state.halfmove >= 80) return 0;
    const legal = generateLegalMoves(state);
    if (legal.length === 0) return state.variant === "anti" ? (100000 + depth) : (-100000 - depth);
    if (depth <= 0) return evaluateState(state);
    const ordered = legal.slice().sort(function (a, b) { return (b.capturedSq !== null ? 1 : 0) - (a.capturedSq !== null ? 1 : 0); });
    let best = -Infinity;
    for (let i = 0; i < ordered.length; i++) {
      const res = applyMoveRaw(state, ordered[i], false);
      const score = res.continueJump ? negamax(res.state, depth, alpha, beta, ctx) : -negamax(res.state, depth - 1, -beta, -alpha, ctx);
      if (score > best) best = score; if (score > alpha) alpha = score; if (alpha >= beta) break;
    }
    return best;
  }

  function chooseAIMove(state, difficulty) {
    const legal = generateLegalMoves(state);
    if (legal.length === 0) return null;
    if (legal.length === 1) return legal[0];
    const diff = difficulty || "medium";
    const cfg = diff === "easy" ? { maxDepth: 2, timeMs: 120, noise: 45 } : diff === "hard" ? { maxDepth: 6, timeMs: 900, noise: 0 } : { maxDepth: 4, timeMs: 380, noise: 8 };
    const ctx = { nodes: 0, deadline: Date.now() + cfg.timeMs };
    let bestMove = legal[0];
    for (let depth = 1; depth <= cfg.maxDepth; depth++) {
      try {
        let iterBest = legal[0], iterScore = -Infinity, alpha = -Infinity;
        const scored = [];
        for (let i = 0; i < legal.length; i++) {
          const m = legal[i], res = applyMoveRaw(state, m, false);
          let sc = res.continueJump ? negamax(res.state, depth, alpha, Infinity, ctx) : -negamax(res.state, depth - 1, -Infinity, -alpha, ctx);
          if (cfg.noise > 0 && depth === cfg.maxDepth) sc += (Math.random() * 2 - 1) * cfg.noise;
          scored.push({ m: m, sc: sc });
          if (sc > iterScore) { iterScore = sc; iterBest = m; }
          if (sc > alpha) alpha = sc;
        }
        if (diff === "easy" && scored.length > 1 && Math.random() < 0.3) { scored.sort(function (a, b) { return b.sc - a.sc; }); bestMove = scored[1].m; }
        else bestMove = iterBest;
        if (iterScore > 90000) break;
      } catch (err) { if (err === ABORT) break; throw err; }
    }
    return bestMove;
  }

  return {
    FILES: FILES, pieceColor: pieceColor, isKing: isKing, oppositeColor: oppositeColor,
    squareToAlg: squareToAlg, createInitialState: createInitialState, cloneState: cloneState,
    generateLegalMoves: generateLegalMoves, makeMove: makeMove, countPieces: countPieces,
    getGameStatus: getGameStatus, chooseAIMove: chooseAIMove,
  };
}

const Checkers = createCheckersEngine();

// ============================================================================
// 2. EMBEDDED HTML / CSS / BROWSER UI
// ============================================================================
const HTML_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Bun Checkers — AI, Online &amp; LAN</title>
  <style>
    :root {
      --bg: #0b1120;
      --panel: #162033;
      --panel-2: #1f2d45;
      --border: #2c3e5a;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #10b981;
      --accent-hover: #059669;
      --danger: #ef4444;
      --light-sq: #f0d9b5;
      --dark-sq: #b58863;
      --last-move: rgba(250, 204, 21, 0.45);
      --selected-sq: rgba(16, 185, 129, 0.55);
    }

    body.theme-green { --light-sq: #ebecd0; --dark-sq: #739552; }
    body.theme-slate { --light-sq: #cbd5e1; --dark-sq: #475569; }

    * { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      flex-direction: column;
    }

    #loading-screen {
      position: fixed; inset: 0; z-index: 9999;
      background: radial-gradient(circle at center, #1e293b 0%, #090e1a 78%);
      display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; padding: 24px;
      transition: opacity 0.3s ease;
    }
    #loading-screen.fade-out { opacity: 0; pointer-events: none; }
    .loading-logo { font-size: 3.3rem; animation: bounceLogo 1s ease-in-out infinite alternate; }
    @keyframes bounceLogo { from { transform: translateY(0) scale(1); } to { transform: translateY(-6px) scale(1.07); } }
    .loading-title { font-size: 2rem; font-weight: 800; letter-spacing: 0.5px; }
    .loading-credit { font-size: 1.05rem; font-weight: 600; color: #34d399; letter-spacing: 0.4px; }
    .loading-bar-track { width: min(280px, 78vw); height: 8px; background: #0f172a; border: 1px solid #334155; border-radius: 999px; overflow: hidden; margin-top: 4px; }
    .loading-bar-fill { height: 100%; width: 0%; background: linear-gradient(90deg, #10b981, #38bdf8); animation: loadProgress3s 3s linear forwards; }
    @keyframes loadProgress3s { from { width: 0%; } to { width: 100%; } }
    .loading-github {
      position: fixed; right: 20px; bottom: 18px; display: inline-flex; align-items: center; gap: 8px;
      padding: 8px 14px; border-radius: 10px; background: rgba(30, 41, 59, 0.92); border: 1px solid #334155;
      color: #f1f5f9; text-decoration: none; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.88rem; font-weight: 600; cursor: pointer; z-index: 10000;
    }
    .loading-github:hover { background: #334155; border-color: #38bdf8; color: #38bdf8; }

    header {
      background: var(--panel); border-bottom: 1px solid var(--border); padding: 10px 18px;
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
    }
    .brand { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 1.15rem; flex-wrap: wrap; }
    .badge { font-size: 0.72rem; font-weight: 600; padding: 3px 9px; border-radius: 999px; background: rgba(16, 185, 129, 0.15); color: #34d399; border: 1px solid rgba(16, 185, 129, 0.35); }
    .badge.offline { background: rgba(239, 68, 68, 0.15); color: #f87171; border-color: rgba(239, 68, 68, 0.35); }
    .badge.internet { background: rgba(56, 189, 248, 0.15); color: #38bdf8; border-color: rgba(56, 189, 248, 0.35); }
    .badge.ping-warn { background: rgba(245, 158, 11, 0.15); color: #fcd34d; border-color: rgba(245, 158, 11, 0.35); }
    .header-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

    button {
      font: inherit; cursor: pointer; border: 1px solid var(--border); background: var(--panel-2); color: var(--text);
      padding: 8px 14px; border-radius: 8px; font-weight: 600; touch-action: manipulation; transition: background 0.15s;
    }
    button:hover:not(:disabled) { background: #2d4061; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    button.primary { background: var(--accent); border-color: var(--accent); color: #052e16; }
    button.primary:hover:not(:disabled) { background: var(--accent-hover); }
    button.online-btn { background: rgba(56, 189, 248, 0.16); border-color: rgba(56, 189, 248, 0.45); color: #7dd3fc; }
    button.danger { background: rgba(239, 68, 68, 0.15); border-color: rgba(239, 68, 68, 0.4); color: #fca5a5; }
    button.small { padding: 5px 10px; font-size: 0.84rem; }

    input, select { font: inherit; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; min-width: 0; }
    main { flex: 1; width: 100%; max-width: 1120px; margin: 0 auto; padding: 16px; }
    @media (max-width: 600px) { main { padding: 10px; } header { padding: 10px 12px; } }
    .hidden { display: none !important; }

    .lobby-shell { max-width: 860px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
    .lobby-top, .tunnel-bar {
      background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 12px 16px;
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
    }
    .tunnel-bar { border-color: rgba(56, 189, 248, 0.35); }
    .name-group { display: flex; align-items: center; gap: 10px; }
    .lan-info { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 0.85rem; color: var(--muted); }
    .lan-url-pill { display: inline-flex; align-items: center; gap: 6px; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 4px 8px; color: #38bdf8; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8rem; }

    .mode-tabs { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
    @media (max-width: 640px) { .mode-tabs { grid-template-columns: repeat(2, 1fr); } }
    .mode-tab { padding: 11px 10px; text-align: center; background: var(--panel); border: 1px solid var(--border); border-radius: 10px; font-size: 0.92rem; }
    .mode-tab.active { background: var(--accent); border-color: var(--accent); color: #052e16; }

    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 20px; display: flex; flex-direction: column; gap: 14px; }
    .card h2 { font-size: 1.15rem; }
    .card p.sub { color: var(--muted); font-size: 0.88rem; line-height: 1.4; }
    .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
    .form-row { display: flex; flex-direction: column; gap: 5px; }
    .form-row label { font-size: 0.82rem; color: var(--muted); font-weight: 600; }
    .checks-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 8px; background: var(--bg); border: 1px solid var(--border); border-radius: 10px; padding: 12px; }
    .check-row { display: flex; align-items: center; gap: 8px; font-size: 0.88rem; cursor: pointer; }
    .check-row input { width: 16px; height: 16px; accent-color: var(--accent); }

    .host-split { display: grid; grid-template-columns: 1fr 220px; gap: 18px; align-items: start; }
    @media (max-width: 680px) { .host-split { grid-template-columns: 1fr; } }
    .inline-form { display: flex; gap: 8px; }
    .inline-form input { flex: 1; text-transform: uppercase; letter-spacing: 2px; font-weight: 700; }
    .rooms-list { display: flex; flex-direction: column; gap: 8px; max-height: 240px; overflow-y: auto; }
    .room-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 12px; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; }
    .room-meta { font-size: 0.82rem; color: var(--muted); }
    .room-code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 700; color: var(--accent); }

    .host-pin-box { width: 100%; background: rgba(245, 158, 11, 0.14); border: 1px solid rgba(245, 158, 11, 0.45); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; align-items: center; gap: 4px; text-align: center; }
    .host-pin-label { font-size: 0.78rem; font-weight: 700; color: #fcd34d; text-transform: uppercase; }
    .host-pin-digits { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 1.75rem; font-weight: 800; letter-spacing: 6px; color: #ffffff; }
    .pin-entry-input { width: 190px; text-align: center; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 1.9rem; font-weight: 800; letter-spacing: 8px; padding: 10px 12px; }
    .pin-error-text { color: #fca5a5; font-size: 0.86rem; min-height: 18px; }

    .qr-box { background: #ffffff; padding: 8px; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35); align-self: center; }
    .qr-canvas { display: block; width: 170px; height: 170px; image-rendering: pixelated; image-rendering: crisp-edges; }
    .qr-canvas.mini { width: 132px; height: 132px; }
    .qr-url-text { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.76rem; color: #38bdf8; word-break: break-all; text-align: center; }
    .lobby-qr-preview { background: var(--bg); border: 1px solid var(--border); border-radius: 10px; padding: 12px; display: flex; flex-direction: column; align-items: center; gap: 8px; text-align: center; }

    .game-layout { display: grid; grid-template-columns: minmax(280px, 560px) minmax(280px, 1fr); gap: 20px; align-items: start; }
    @media (max-width: 880px) { .game-layout { grid-template-columns: 1fr; } }

    .board-column { display: flex; flex-direction: column; gap: 8px; align-items: center; }
    .player-bar { width: 100%; max-width: 540px; background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 9px 14px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .player-bar.active-turn { border-color: var(--accent); box-shadow: 0 0 0 1px rgba(16, 185, 129, 0.35); }
    .player-name { font-weight: 700; display: flex; align-items: center; gap: 8px; }
    .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--accent); display: inline-block; }
    .dot.off { background: var(--muted); }
    .clock { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 1.1rem; font-weight: 700; background: var(--bg); padding: 5px 11px; border-radius: 8px; border: 1px solid var(--border); min-width: 74px; text-align: center; }
    .clock.low { color: #fca5a5; border-color: var(--danger); }

    .board-wrap {
      width: min(100%, 540px, 64vh); aspect-ratio: 1 / 1; border-radius: 8px; overflow: hidden;
      border: 4px solid var(--border); user-select: none; touch-action: manipulation;
    }
    @media (max-width: 600px) { .board-wrap { width: 100%; } }
    .board-grid { display: grid; grid-template-columns: repeat(8, 1fr); grid-template-rows: repeat(8, 1fr); width: 100%; height: 100%; }
    .square { position: relative; display: flex; align-items: center; justify-content: center; cursor: pointer; touch-action: manipulation; }
    .square.light { background: var(--light-sq); color: var(--dark-sq); }
    .square.dark { background: var(--dark-sq); color: var(--light-sq); }
    .square.last-move::before { content: ""; position: absolute; inset: 0; background: var(--last-move); pointer-events: none; }
    .square.selected::before { content: ""; position: absolute; inset: 0; background: var(--selected-sq); pointer-events: none; }

    .coord-rank { position: absolute; top: 2px; left: 3px; font-size: 0.65rem; font-weight: 700; pointer-events: none; opacity: 0.8; }
    .coord-file { position: absolute; bottom: 1px; right: 3px; font-size: 0.65rem; font-weight: 700; pointer-events: none; opacity: 0.8; }

    .legal-dot { position: absolute; width: 32%; height: 32%; border-radius: 50%; background: rgba(16, 185, 129, 0.72); border: 2px solid #ffffff; pointer-events: none; z-index: 2; }
    .legal-ring { position: absolute; width: 40%; height: 40%; border-radius: 50%; background: rgba(245, 158, 11, 0.85); border: 2px solid #ffffff; pointer-events: none; z-index: 2; }

    .checker-piece {
      width: 78%; height: 78%; border-radius: 50%; z-index: 3; display: flex; align-items: center; justify-content: center;
      position: relative; box-shadow: 0 4px 8px rgba(0, 0, 0, 0.45), inset 0 -3px 4px rgba(0, 0, 0, 0.3);
      transition: transform 0.1s;
    }
    .checker-piece.r { background: radial-gradient(circle at 35% 30%, #f87171, #dc2626 70%, #991b1b); border: 3px solid #fca5a5; }
    .checker-piece.b { background: radial-gradient(circle at 35% 30%, #475569, #1e293b 70%, #020617); border: 3px solid #64748b; }
    .checker-piece::after { content: ""; position: absolute; inset: 14%; border-radius: 50%; border: 2px solid rgba(255, 255, 255, 0.25); pointer-events: none; }
    .checker-piece.king-glow { box-shadow: 0 0 0 2px #facc15, 0 4px 10px rgba(0,0,0,0.5); }
    .checker-piece.must-jump { animation: pulseJump 0.8s infinite alternate; }
    @keyframes pulseJump { from { transform: scale(1); } to { transform: scale(1.1); } }
    .king-crown { font-size: clamp(1rem, 2.5vw, 1.5rem); z-index: 2; filter: drop-shadow(0 1px 2px rgba(0,0,0,0.6)); pointer-events: none; }

    .sidebar { display: flex; flex-direction: column; gap: 10px; }
    .status-box, .moves-box, .chat-box { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 9px; }
    .status-title { font-weight: 700; font-size: 1.05rem; }
    .share-banner { background: var(--bg); border: 1px dashed var(--accent); border-radius: 10px; padding: 12px; display: flex; flex-direction: column; align-items: center; gap: 9px; font-size: 0.86rem; text-align: center; }
    .draw-banner, .reclaim-banner { background: rgba(245, 158, 11, 0.14); border: 1px solid rgba(245, 158, 11, 0.4); border-radius: 8px; padding: 8px 10px; display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 0.85rem; }
    .controls-row { display: flex; flex-wrap: wrap; gap: 7px; }
    .moves-scroll { height: 150px; overflow-y: auto; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 8px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.85rem; display: flex; flex-direction: column; gap: 3px; }
    .chat-log { height: 100px; overflow-y: auto; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 8px; font-size: 0.83rem; display: flex; flex-direction: column; gap: 4px; }
    .emoji-bar { display: flex; gap: 4px; flex-wrap: wrap; }
    .emoji-btn { padding: 3px 8px; font-size: 1rem; }
    .chat-form { display: flex; gap: 6px; }
    .chat-form input { flex: 1; }

    .modal-backdrop { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.82); display: flex; align-items: center; justify-content: center; padding: 16px; z-index: 50; }
    .modal-card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 20px; width: 100%; max-width: 460px; display: flex; flex-direction: column; gap: 14px; }
    .modal-card h3 { font-size: 1.15rem; }
    .modal-card p, .modal-card li { color: var(--muted); font-size: 0.9rem; line-height: 1.5; }
    .modal-card ul { padding-left: 18px; display: flex; flex-direction: column; gap: 6px; }
    .toast { position: fixed; bottom: 20px; right: 20px; background: var(--panel-2); border: 1px solid var(--border); padding: 10px 16px; border-radius: 8px; box-shadow: 0 10px 25px rgba(0, 0, 0, 0.4); z-index: 60; font-size: 0.9rem; }
  </style>
</head>
<body>
  <div id="loading-screen">
    <div class="loading-logo">🔴⚫</div>
    <div class="loading-title">Bun Checkers</div>
    <div class="loading-credit">made by aliplayz24-arch</div>
    <div class="loading-bar-track"><div class="loading-bar-fill"></div></div>
    <a id="loading-github-link" class="loading-github" href="https://github.com/aliplayz24-arch/" target="_blank" rel="noopener noreferrer">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.57.1.78-.25.78-.55 0-.27-.01-1.16-.02-2.1-3.2.7-3.88-1.36-3.88-1.36-.52-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.71 1.26 3.37.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11.05 11.05 0 0 1 5.8 0c2.21-1.49 3.18-1.18 3.18-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.84 1.19 3.1 0 4.42-2.69 5.39-5.25 5.68.41.36.78 1.06.78 2.14 0 1.55-.01 2.8-.01 3.18 0 .31.21.66.79.55A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5z"/></svg>
      <span>github.com/aliplayz24-arch/</span>
    </a>
  </div>
  <script>
    (function () {
      var screen = document.getElementById("loading-screen");
      var ghLink = document.getElementById("loading-github-link");
      window.__loadingDone = false;
      if (ghLink) {
        ghLink.addEventListener("click", function (e) {
          e.preventDefault(); e.stopPropagation();
          window.open("https://github.com/aliplayz24-arch/", "_blank", "noopener,noreferrer");
        });
      }
      setTimeout(function () {
        window.__loadingDone = true;
        if (screen) {
          screen.classList.add("fade-out");
          setTimeout(function () {
            screen.style.display = "none";
            var pinModal = document.getElementById("pin-modal");
            var pinInput = document.getElementById("pin-input");
            if (pinModal && !pinModal.classList.contains("hidden") && pinInput) pinInput.focus();
          }, 300);
        }
      }, 3000);
    })();
  </script>

  <header>
    <div class="brand">
      <span>🔴 Bun Checkers</span>
      <span id="conn-badge" class="badge offline">Connecting...</span>
      <span id="ping-badge" class="badge hidden"></span>
      <span id="internet-badge" class="badge internet hidden">🌍 Online Ready</span>
    </div>
    <div class="header-actions">
      <button id="lobby-qr-btn" class="small">📱 Share QR</button>
      <button id="help-btn" class="small">? Rules &amp; Guide</button>
      <button id="settings-btn" class="small">⚙ Settings</button>
    </div>
  </header>

  <main>
    <section id="lobby-view" class="lobby-shell">
      <div class="lobby-top">
        <div class="name-group">
          <label for="player-name" style="font-weight:600;color:var(--muted);">Your Name</label>
          <input id="player-name" type="text" maxlength="20" placeholder="Player" />
        </div>
        <div class="lan-info">
          <span>Share Links:</span>
          <div id="lan-urls-container" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
            <span class="lan-url-pill">Detecting LAN...</span>
          </div>
        </div>
      </div>

      <div class="tunnel-bar">
        <div style="display:flex;flex-direction:column;gap:3px;flex:1;min-width:220px;">
          <div style="font-weight:700;font-size:0.93rem;">🌍 Bun-Native Multi-Layer Online Pipeline</div>
          <div id="tunnel-status-text" style="font-size:0.82rem;color:var(--muted);">
            Uses Bun UDP UPnP/STUN + Cloudflare + bunx + SSH fallbacks.
          </div>
          <div id="tunnel-note-text" class="hidden" style="font-size:0.78rem;color:#fcd34d;"></div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <button id="toggle-tunnel-btn" class="small online-btn">🌍 Enable Online Link</button>
          <button id="cancel-tunnel-btn" class="small danger hidden">✕ Cancel</button>
          <button id="custom-url-btn" class="small">✎ Custom URL</button>
        </div>
      </div>

      <div class="mode-tabs">
        <button type="button" class="mode-tab active" data-tab="tab-ai">🤖 vs Computer</button>
        <button type="button" class="mode-tab" data-tab="tab-host">🌐 Host Party</button>
        <button type="button" class="mode-tab" data-tab="tab-join">🔗 Join Party</button>
        <button type="button" class="mode-tab" data-tab="tab-local">👥 Pass &amp; Play</button>
      </div>

      <div id="tab-ai" class="card tab-panel">
        <h2>🤖 Play vs Computer</h2>
        <p class="sub">Challenge the Alpha-Beta Checkers AI across Classic, Flying Kings, or Anti-Checkers rules.</p>
        <div class="form-grid">
          <div class="form-row">
            <label for="ai-diff">AI Difficulty</label>
            <select id="ai-diff">
              <option value="easy">Easy (Casual)</option>
              <option value="medium" selected>Medium (Balanced)</option>
              <option value="hard">Hard (Depth 6)</option>
            </select>
          </div>
          <div class="form-row">
            <label for="ai-color">Your Color</label>
            <select id="ai-color">
              <option value="r">Red (Moves First)</option>
              <option value="b">Black</option>
              <option value="random">Random</option>
            </select>
          </div>
          <div class="form-row">
            <label for="ai-variant">Rule Mode</label>
            <select id="ai-variant">
              <option value="classic" selected>Classic American</option>
              <option value="flying">Flying Kings (Intl.)</option>
              <option value="anti">Anti-Checkers (Giveaway)</option>
            </select>
          </div>
          <div class="form-row">
            <label for="ai-tc">Time Control</label>
            <select id="ai-tc">
              <option value="0|0" selected>Unlimited</option>
              <option value="180|2">3 + 2 (Blitz)</option>
              <option value="300|0">5 + 0 (Blitz)</option>
              <option value="600|0">10 + 0 (Rapid)</option>
            </select>
          </div>
        </div>
        <div class="checks-grid">
          <label class="check-row"><input id="ai-forced" type="checkbox" checked /><span>Forced Captures</span></label>
          <label class="check-row"><input id="ai-backcap" type="checkbox" /><span>Men Capture Backwards</span></label>
        </div>
        <button id="start-ai-btn" class="primary">Start vs Computer</button>
      </div>

      <div id="tab-host" class="card tab-panel hidden">
        <h2>🌐 Host Online / LAN Party</h2>
        <p class="sub">Create a party and share your Join Link or QR code. Joining players must enter the 4-digit Host PIN on your screen.</p>
        <div class="host-split">
          <div style="display:flex;flex-direction:column;gap:12px;">
            <div class="form-grid">
              <div class="form-row">
                <label for="lan-color">Your Color</label>
                <select id="lan-color">
                  <option value="random" selected>Random</option>
                  <option value="r">Red (Moves First)</option>
                  <option value="b">Black</option>
                </select>
              </div>
              <div class="form-row">
                <label for="lan-variant">Rule Mode</label>
                <select id="lan-variant">
                  <option value="classic" selected>Classic American</option>
                  <option value="flying">Flying Kings (Intl.)</option>
                  <option value="anti">Anti-Checkers (Giveaway)</option>
                </select>
              </div>
              <div class="form-row">
                <label for="lan-tc">Time Control</label>
                <select id="lan-tc">
                  <option value="0|0" selected>Unlimited</option>
                  <option value="180|2">3 + 2 (Blitz)</option>
                  <option value="300|0">5 + 0 (Blitz)</option>
                  <option value="600|0">10 + 0 (Rapid)</option>
                </select>
              </div>
            </div>
            <div class="checks-grid">
              <label class="check-row"><input id="lan-forced" type="checkbox" checked /><span>Forced Captures</span></label>
              <label class="check-row"><input id="lan-backcap" type="checkbox" /><span>Men Capture Backwards</span></label>
              <label class="check-row"><input id="lan-private" type="checkbox" /><span>Private Room</span></label>
            </div>
            <button id="host-lan-btn" class="primary">Create Party + Join Link</button>
          </div>
          <div class="lobby-qr-preview">
            <div id="lobby-card-qr-label" style="font-size:0.8rem;color:var(--muted);font-weight:600;">Quick Connect QR</div>
            <div class="qr-box" style="padding:6px;"><canvas id="lobby-card-qr" class="qr-canvas mini"></canvas></div>
            <div id="lobby-card-url" class="qr-url-text"></div>
          </div>
        </div>
      </div>

      <div id="tab-join" class="card tab-panel hidden">
        <h2>🔗 Join Multiplayer Party</h2>
        <p class="sub">Enter a 4-character Room Code or click an open party. Requires the host's 4-digit PIN.</p>
        <div class="inline-form">
          <input id="join-code-input" type="text" maxlength="4" placeholder="ROOM CODE" />
          <button id="join-code-btn" class="primary">Join Party</button>
        </div>
        <div class="form-row">
          <label>Open Parties</label>
          <div id="rooms-list" class="rooms-list"><div class="room-meta">No open parties right now.</div></div>
        </div>
      </div>

      <div id="tab-local" class="card tab-panel hidden">
        <h2>👥 Pass &amp; Play (2 Players, Same Device)</h2>
        <p class="sub">Two players share one screen on the same computer or tablet.</p>
        <div class="form-grid">
          <div class="form-row">
            <label for="local-variant">Rule Mode</label>
            <select id="local-variant">
              <option value="classic" selected>Classic American</option>
              <option value="flying">Flying Kings (Intl.)</option>
              <option value="anti">Anti-Checkers (Giveaway)</option>
            </select>
          </div>
          <div class="form-row">
            <label for="local-tc">Time Control</label>
            <select id="local-tc">
              <option value="0|0" selected>Unlimited</option>
              <option value="180|2">3 + 2 (Blitz)</option>
              <option value="300|0">5 + 0 (Blitz)</option>
              <option value="600|0">10 + 0 (Rapid)</option>
            </select>
          </div>
        </div>
        <div class="checks-grid">
          <label class="check-row"><input id="local-forced" type="checkbox" checked /><span>Forced Captures</span></label>
          <label class="check-row"><input id="local-backcap" type="checkbox" /><span>Men Capture Backwards</span></label>
          <label class="check-row"><input id="local-autoflip" type="checkbox" /><span>Auto-Flip Board</span></label>
        </div>
        <button id="start-local-btn" class="primary">Start Pass &amp; Play</button>
      </div>
    </section>

    <section id="game-view" class="hidden">
      <div class="game-layout">
        <div class="board-column">
          <div id="top-player-bar" class="player-bar">
            <div>
              <div class="player-name"><span id="top-dot" class="dot"></span><span id="top-name">Opponent</span></div>
              <div id="top-pieces-info" style="font-size:0.78rem;color:var(--muted);">12 pieces</div>
            </div>
            <div id="top-clock" class="clock hidden">--:--</div>
          </div>

          <div class="board-wrap">
            <div id="board-grid" class="board-grid"></div>
          </div>

          <div id="bottom-player-bar" class="player-bar">
            <div>
              <div class="player-name"><span id="bottom-dot" class="dot"></span><span id="bottom-name">You</span></div>
              <div id="bottom-pieces-info" style="font-size:0.78rem;color:var(--muted);">12 pieces</div>
            </div>
            <div id="bottom-clock" class="clock hidden">--:--</div>
          </div>
        </div>

        <aside class="sidebar">
          <div class="status-box">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
              <span id="game-status-title" class="status-title">Red to move</span>
              <span id="room-badge" class="badge">ROOM</span>
            </div>

            <div id="share-banner" class="share-banner hidden">
              <div id="share-title" style="font-weight:700;">📱 Share Link or Scan QR to Join</div>
              <div id="share-pin-box" class="host-pin-box hidden">
                <div class="host-pin-label">🔒 Host-Only Entry PIN</div>
                <div id="share-pin-digits" class="host-pin-digits">----</div>
                <div style="font-size:0.76rem;color:var(--muted);">Tell your opponent this 4-digit PIN to let them join</div>
              </div>
              <div class="qr-box"><canvas id="share-qr-canvas" class="qr-canvas"></canvas></div>
              <div id="share-url-text" class="qr-url-text"></div>
              <div id="share-ip-note" class="hidden" style="font-size:0.76rem;color:#fcd34d;"></div>
              <div id="share-ip-row" class="hidden" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:center;">
                <label for="share-ip-select" style="font-size:0.78rem;color:var(--muted);">Route:</label>
                <select id="share-ip-select" style="padding:4px 8px;font-size:0.8rem;max-width:260px;"></select>
              </div>
              <div style="display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap;">
                <span>Code: <strong id="share-code" class="room-code"></strong></span>
                <button id="copy-link-btn" class="small primary">Copy Join Link</button>
                <button id="share-go-online-btn" class="small online-btn">🌍 Online Link</button>
              </div>
            </div>

            <div id="reclaim-banner" class="reclaim-banner hidden">
              <span>A player disconnected.</span>
              <button id="claim-seat-btn" class="small primary">⚡ Reclaim Seat</button>
            </div>

            <div id="draw-banner" class="draw-banner hidden">
              <span>Opponent offered a draw.</span>
              <div style="display:flex;gap:6px;">
                <button id="accept-draw-btn" class="small primary">Accept</button>
                <button id="decline-draw-btn" class="small danger">Decline</button>
              </div>
            </div>

            <div class="controls-row">
              <button id="flip-btn" class="small" title="Shortcut: F">⇅ Flip</button>
              <button id="room-qr-btn" class="small hidden">📱 Share / PIN</button>
              <button id="undo-btn" class="small hidden">↶ Undo</button>
              <button id="draw-btn" class="small hidden">½ Draw</button>
              <button id="resign-btn" class="small danger">🏳 Resign</button>
              <button id="rematch-btn" class="small primary hidden">↻ Rematch</button>
              <button id="leave-btn" class="small">← Main Menu</button>
            </div>
          </div>

          <div class="moves-box">
            <strong style="font-size:0.95rem;">Moves</strong>
            <div id="moves-scroll" class="moves-scroll"></div>
          </div>

          <div id="chat-box" class="chat-box hidden">
            <strong style="font-size:0.95rem;">Party Chat &amp; Reactions</strong>
            <div id="chat-log" class="chat-log"></div>
            <div class="emoji-bar">
              <button type="button" class="small emoji-btn" data-emoji="🔴">🔴</button>
              <button type="button" class="small emoji-btn" data-emoji="👑">👑</button>
              <button type="button" class="small emoji-btn" data-emoji="👍">👍</button>
              <button type="button" class="small emoji-btn" data-emoji="😂">😂</button>
              <button type="button" class="small emoji-btn" data-emoji="😮">😮</button>
              <button type="button" class="small emoji-btn" data-emoji="🔥">🔥</button>
            </div>
            <form id="chat-form" class="chat-form">
              <input id="chat-input" type="text" maxlength="200" placeholder="Say hello..." />
              <button type="submit" class="small">Send</button>
            </form>
          </div>
        </aside>
      </div>
    </section>
  </main>

  <div id="pin-modal" class="modal-backdrop hidden">
    <form id="pin-form" class="modal-card" style="max-width:380px;align-items:center;text-align:center;">
      <h3>🔒 Enter 4-Digit Host PIN</h3>
      <p id="pin-modal-sub">Ask the host for the 4-digit PIN displayed on their screen to join this party.</p>
      <div class="form-row" style="width:100%;text-align:left;">
        <label for="pin-name-input">Your Name</label>
        <input id="pin-name-input" type="text" maxlength="20" placeholder="Player" />
      </div>
      <input id="pin-input" class="pin-entry-input" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" placeholder="0000" required />
      <div id="pin-error-text" class="pin-error-text"></div>
      <div style="display:flex;gap:8px;width:100%;">
        <button id="pin-submit-btn" type="submit" class="primary" style="flex:1;">Join Game</button>
        <button id="pin-cancel-btn" type="button" style="flex:1;">Cancel</button>
      </div>
    </form>
  </div>

  <div id="custom-url-modal" class="modal-backdrop hidden">
    <form id="custom-url-form" class="modal-card" style="max-width:420px;">
      <h3>🌍 Custom / Immutable Public URL</h3>
      <p>Paste any permanent domain or forwarding URL pointing to this port.</p>
      <input id="custom-url-input" type="url" placeholder="https://checkers.yourdomain.com" />
      <div style="display:flex;gap:8px;">
        <button type="submit" class="primary" style="flex:1;">Use This URL</button>
        <button id="custom-url-clear-btn" type="button" class="danger">Clear</button>
        <button id="custom-url-cancel-btn" type="button">Cancel</button>
      </div>
    </form>
  </div>

  <div id="qr-modal" class="modal-backdrop hidden">
    <div class="modal-card" style="max-width:400px;align-items:center;text-align:center;">
      <h3 id="qr-modal-title">📱 Scan or Share Join Link</h3>
      <p id="qr-modal-sub">Switch Route to "Internet" for different networks, or "LAN" for same Wi-Fi.</p>
      <div id="qr-modal-pin-box" class="host-pin-box hidden">
        <div class="host-pin-label">🔒 Host-Only Entry PIN</div>
        <div id="qr-modal-pin-digits" class="host-pin-digits">----</div>
      </div>
      <div class="qr-box"><canvas id="qr-modal-canvas" class="qr-canvas"></canvas></div>
      <div id="qr-modal-url" class="qr-url-text"></div>
      <div id="qr-modal-ip-row" class="hidden" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:center;">
        <label for="qr-modal-ip-select" style="font-size:0.8rem;color:var(--muted);">Route:</label>
        <select id="qr-modal-ip-select" style="padding:4px 8px;font-size:0.82rem;max-width:280px;"></select>
      </div>
      <div style="display:flex;gap:8px;width:100%;flex-wrap:wrap;">
        <button id="qr-modal-online-btn" class="online-btn" style="flex:1;">🌍 Online Link</button>
        <button id="qr-modal-copy-btn" class="primary" style="flex:1;">Copy URL</button>
        <button id="close-qr-modal-btn" style="flex:1;">Close</button>
      </div>
    </div>
  </div>

  <div id="settings-modal" class="modal-backdrop hidden">
    <div class="modal-card">
      <h3>⚙ Checkers Settings</h3>
      <div class="form-row">
        <label for="opt-theme">Board Theme</label>
        <select id="opt-theme">
          <option value="wood">Classic Wood</option>
          <option value="green">Tournament Green</option>
          <option value="slate">Modern Slate</option>
        </select>
      </div>
      <label class="check-row"><input id="opt-sound" type="checkbox" /><span>Sound Effects</span></label>
      <label class="check-row"><input id="opt-coords" type="checkbox" /><span>Show Coordinates</span></label>
      <button id="close-settings-btn" class="primary">Done</button>
    </div>
  </div>

  <div id="help-modal" class="modal-backdrop hidden">
    <div class="modal-card">
      <h3>🔴 Checkers Rules &amp; Network Guide</h3>
      <ul>
        <li><strong>Classic American:</strong> Men move &amp; jump diagonally forward. Reaching the back row crowns a 👑 King (moves &amp; jumps forward and backward).</li>
        <li><strong>Multi-Jumps:</strong> If another capture is available after a jump, keep hopping with that same piece!</li>
        <li><strong>Bun Online Pipeline:</strong> Uses Bun's built-in <code>Bun.udpSocket()</code> (UPnP/STUN), <code>Bun.serve</code> compressed WebSockets, <code>bunx localtunnel</code>, Cloudflare, and SSH fallbacks with live latency monitoring.</li>
        <li><strong>4-Digit Host PIN:</strong> Every multiplayer party requires the 4-digit PIN displayed only on the host's screen.</li>
      </ul>
      <button id="close-help-btn" class="primary">Got It</button>
    </div>
  </div>

  <div id="gameover-modal" class="modal-backdrop hidden">
    <div class="modal-card" style="max-width:380px;text-align:center;">
      <h3 id="gameover-title">Game Over</h3>
      <p id="gameover-sub">Victory!</p>
      <div style="display:flex;flex-direction:column;gap:8px;margin-top:4px;">
        <button id="gameover-rematch-btn" class="primary">↻ Play Rematch</button>
        <button id="gameover-review-btn">Review Board</button>
        <button id="gameover-lobby-btn">← Main Menu</button>
      </div>
    </div>
  </div>

  <div id="toast" class="toast hidden"></div>

  <script>
    (function () {
      const Checkers = (${createCheckersEngine.toString()})();
      const { FILES, pieceColor, isKing, generateLegalMoves, countPieces } = Checkers;
      const BASE_TITLE = "Bun Checkers";

      function stripTrailingSlashes(str) {
        let s = String(str || "").trim();
        while (s.endsWith("/")) s = s.slice(0, -1);
        return s;
      }

      const renderQrToCanvas = (function () {
        const GF_EXP = new Uint8Array(512), GF_LOG = new Uint8Array(256);
        let gx = 1;
        for (let i = 0; i < 255; i++) { GF_EXP[i] = gx; GF_LOG[gx] = i; gx <<= 1; if (gx & 0x100) gx ^= 0x11d; }
        for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
        function gfMul(a, b) { return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]; }
        function rsGeneratorPoly(deg) {
          let poly = [1];
          for (let i = 0; i < deg; i++) {
            const next = new Array(poly.length + 1).fill(0), factor = GF_EXP[i];
            for (let j = 0; j < poly.length; j++) { next[j] ^= poly[j]; next[j + 1] ^= gfMul(poly[j], factor); }
            poly = next;
          }
          return poly;
        }
        function rsRemainder(data, ecLen) {
          const gen = rsGeneratorPoly(ecLen), res = new Uint8Array(data.length + ecLen);
          res.set(data, 0);
          for (let i = 0; i < data.length; i++) { const coef = res[i]; if (coef !== 0) for (let j = 0; j < gen.length; j++) res[i + j] ^= gfMul(gen[j], coef); }
          return res.slice(data.length);
        }
        const SPECS = [
          { ecBits: 0, size: 21, totalData: 16, blocks: 1, blockData: 16, ecPerBlock: 10, align: null },
          { ecBits: 0, size: 25, totalData: 28, blocks: 1, blockData: 28, ecPerBlock: 16, align: 18 },
          { ecBits: 0, size: 29, totalData: 44, blocks: 1, blockData: 44, ecPerBlock: 26, align: 22 },
          { ecBits: 0, size: 33, totalData: 64, blocks: 2, blockData: 32, ecPerBlock: 18, align: 26 },
          { ecBits: 0, size: 37, totalData: 86, blocks: 2, blockData: 43, ecPerBlock: 24, align: 30 },
          { ecBits: 0, size: 41, totalData: 108, blocks: 4, blockData: 27, ecPerBlock: 16, align: 34 },
          { ecBits: 1, size: 41, totalData: 136, blocks: 2, blockData: 68, ecPerBlock: 18, align: 34 },
        ];
        function getFormatBits(ecBits, mask) {
          const data = (ecBits << 3) | mask; let d = data << 10;
          for (let i = 14; i >= 10; i--) if (d & (1 << i)) d ^= 0x537 << (i - 10);
          return ((data << 10) | d) ^ 0x5412;
        }
        function maskFn(m, r, c) {
          if (m === 0) return (r + c) % 2 === 0;
          if (m === 1) return r % 2 === 0;
          if (m === 2) return c % 3 === 0;
          if (m === 3) return (r + c) % 3 === 0;
          if (m === 4) return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
          if (m === 5) return ((r * c) % 2) + ((r * c) % 3) === 0;
          if (m === 6) return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
          return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
        }
        function penaltyScore(grid, size) {
          let score = 0;
          for (let r = 0; r < size; r++) { let run = 1; for (let c = 1; c < size; c++) { if (grid[r][c] === grid[r][c - 1]) { run++; if (run === 5) score += 3; else if (run > 5) score += 1; } else run = 1; } }
          for (let c = 0; c < size; c++) { let run = 1; for (let r = 1; r < size; r++) { if (grid[r][c] === grid[r - 1][c]) { run++; if (run === 5) score += 3; else if (run > 5) score += 1; } else run = 1; } }
          for (let r = 0; r < size - 1; r++) for (let c = 0; c < size - 1; c++) { const v = grid[r][c]; if (grid[r][c + 1] === v && grid[r + 1][c] === v && grid[r + 1][c + 1] === v) score += 3; }
          let dark = 0; for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (grid[r][c]) dark++;
          return score + Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
        }
        function encodeQrMatrix(text) {
          const bytes = new TextEncoder().encode(String(text));
          let ver = null; for (let i = 0; i < SPECS.length; i++) if (bytes.length <= SPECS[i].totalData - 2) { ver = SPECS[i]; break; }
          if (!ver) return null;
          const bits = [];
          function pushBits(val, count) { for (let i = count - 1; i >= 0; i--) bits.push((val >> i) & 1); }
          pushBits(4, 4); pushBits(bytes.length, 8);
          for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
          const termLen = Math.min(4, ver.totalData * 8 - bits.length);
          for (let i = 0; i < termLen; i++) bits.push(0);
          while (bits.length % 8 !== 0) bits.push(0);
          const dataBytes = []; for (let i = 0; i < bits.length; i += 8) { let b = 0; for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]; dataBytes.push(b); }
          const padBytes = [0xec, 0x11]; for (let pi = 0; dataBytes.length < ver.totalData; pi++) dataBytes.push(padBytes[pi % 2]);
          const dataBlocks = [], ecBlocks = [];
          for (let b = 0; b < ver.blocks; b++) { const slice = new Uint8Array(dataBytes.slice(b * ver.blockData, (b + 1) * ver.blockData)); dataBlocks.push(slice); ecBlocks.push(rsRemainder(slice, ver.ecPerBlock)); }
          const codewords = [];
          for (let i = 0; i < ver.blockData; i++) for (let b = 0; b < ver.blocks; b++) codewords.push(dataBlocks[b][i]);
          for (let i = 0; i < ver.ecPerBlock; i++) for (let b = 0; b < ver.blocks; b++) codewords.push(ecBlocks[b][i]);
          const size = ver.size, base = Array.from({ length: size }, () => new Uint8Array(size)), reserved = Array.from({ length: size }, () => new Uint8Array(size));
          function setFunc(r, c, val) { if (r >= 0 && r < size && c >= 0 && c < size) { base[r][c] = val ? 1 : 0; reserved[r][c] = 1; } }
          function drawFinder(topR, topC) {
            for (let dr = -1; dr <= 7; dr++) for (let dc = -1; dc <= 7; dc++) {
              const r = topR + dr, c = topC + dc; if (r < 0 || r >= size || c < 0 || c >= size) continue;
              const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
              setFunc(r, c, inOuter && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)) ? 1 : 0);
            }
          }
          drawFinder(0, 0); drawFinder(0, size - 7); drawFinder(size - 7, 0);
          if (ver.align !== null) for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) setFunc(ver.align + dr, ver.align + dc, Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0) ? 1 : 0);
          for (let i = 8; i < size - 8; i++) { if (!reserved[6][i]) setFunc(6, i, i % 2 === 0 ? 1 : 0); if (!reserved[i][6]) setFunc(i, 6, i % 2 === 0 ? 1 : 0); }
          setFunc(size - 8, 8, 1);
          for (let i = 0; i <= 8; i++) if (i !== 6) { reserved[8][i] = 1; reserved[i][8] = 1; }
          for (let i = 0; i < 8; i++) reserved[8][size - 1 - i] = 1;
          for (let i = 0; i < 7; i++) reserved[size - 1 - i][8] = 1;
          let bitIdx = 0, up = true; const totalBits = codewords.length * 8;
          for (let col = size - 1; col > 0; col -= 2) {
            if (col === 6) col--;
            for (let step = 0; step < size; step++) {
              const r = up ? size - 1 - step : step;
              for (let dc = 0; dc < 2; dc++) { const c = col - dc; if (!reserved[r][c] && bitIdx < totalBits) { base[r][c] = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1; bitIdx++; } }
            }
            up = !up;
          }
          let bestGrid = null, bestScore = Infinity;
          for (let m = 0; m < 8; m++) {
            const g = Array.from({ length: size }, (_, r) => base[r].slice());
            for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (!reserved[r][c] && maskFn(m, r, c)) g[r][c] ^= 1;
            const fmt = getFormatBits(ver.ecBits, m), topLeftCoords = [[8,0],[8,1],[8,2],[8,3],[8,4],[8,5],[8,7],[8,8],[7,8],[5,8],[4,8],[3,8],[2,8],[1,8],[0,8]];
            for (let i = 0; i < 15; i++) { const bit = (fmt >> (14 - i)) & 1; const [r1, c1] = topLeftCoords[i]; g[r1][c1] = bit; if (i < 7) g[size - 1 - i][8] = bit; else g[8][size - 15 + i] = bit; }
            const sc = penaltyScore(g, size); if (sc < bestScore) { bestScore = sc; bestGrid = g; }
          }
          return { grid: bestGrid, size };
        }
        return function (canvas, text, targetSizePx = 220) {
          if (!canvas) return;
          const ctx = canvas.getContext("2d"), qr = encodeQrMatrix(text);
          if (!qr) { canvas.width = 180; canvas.height = 180; ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 180, 180); ctx.fillStyle = "#0f172a"; ctx.font = "bold 12px sans-serif"; ctx.textAlign = "center"; ctx.fillText("URL too long", 90, 90); return; }
          const quiet = 4, full = qr.size + quiet * 2, scale = Math.max(4, Math.floor(targetSizePx / full)), px = full * scale;
          canvas.width = px; canvas.height = px; ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, px, px); ctx.fillStyle = "#0f172a";
          for (let r = 0; r < qr.size; r++) for (let c = 0; c < qr.size; c++) if (qr.grid[r][c]) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
        };
      })();

      function copyText(text) {
        if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
        fallbackCopy(text);
      }
      function fallbackCopy(text) {
        const ta = document.createElement("textarea"); ta.value = text; ta.style.position = "fixed"; ta.style.left = "-9999px";
        document.body.appendChild(ta); ta.select(); try { document.execCommand("copy"); } catch {} document.body.removeChild(ta);
      }

      document.querySelectorAll(".mode-tab").forEach((tabBtn) => {
        tabBtn.addEventListener("click", () => {
          document.querySelectorAll(".mode-tab").forEach((b) => b.classList.remove("active"));
          document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
          tabBtn.classList.add("active");
          document.getElementById(tabBtn.dataset.tab).classList.remove("hidden");
        });
      });

      const defaultSettings = { theme: "wood", sound: true, coords: true };
      let settings = { ...defaultSettings };
      try { const saved = JSON.parse(localStorage.getItem("bunCheckersSettings") || "null"); if (saved) settings = { ...defaultSettings, ...saved }; } catch {}

      function applySettings() {
        document.body.className = settings.theme === "wood" ? "" : "theme-" + settings.theme;
        document.getElementById("opt-theme").value = settings.theme;
        document.getElementById("opt-sound").checked = settings.sound;
        document.getElementById("opt-coords").checked = settings.coords;
        localStorage.setItem("bunCheckersSettings", JSON.stringify(settings));
        if (currentGame) renderBoard();
      }

      let audioCtx = null;
      function playSound(type) {
        if (!settings.sound) return;
        try {
          if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
          if (audioCtx.state === "suspended") audioCtx.resume();
          const osc = audioCtx.createOscillator(), gain = audioCtx.createGain(), now = audioCtx.currentTime;
          osc.connect(gain); gain.connect(audioCtx.destination);
          if (type === "capture") { osc.frequency.setValueAtTime(240, now); osc.frequency.exponentialRampToValueAtTime(100, now + 0.11); }
          else if (type === "king") { osc.frequency.setValueAtTime(440, now); osc.frequency.exponentialRampToValueAtTime(780, now + 0.18); }
          else if (type === "end") { osc.frequency.setValueAtTime(440, now); osc.frequency.exponentialRampToValueAtTime(660, now + 0.24); }
          else { osc.frequency.setValueAtTime(300, now); osc.frequency.exponentialRampToValueAtTime(190, now + 0.06); }
          gain.gain.setValueAtTime(0.14, now); gain.gain.exponentialRampToValueAtTime(0.001, now + 0.2);
          osc.start(now); osc.stop(now + 0.22);
        } catch {}
      }

      let clientId = sessionStorage.getItem("bunCheckersClientId") || "";
      const nameInput = document.getElementById("player-name");
      nameInput.value = localStorage.getItem("bunCheckersName") || ("Player-" + Math.floor(100 + Math.random() * 900));
      nameInput.addEventListener("change", () => localStorage.setItem("bunCheckersName", nameInput.value.trim() || "Player"));

      let ws = null, pendingWsQueue = [], lanEntries = [], tunnelState = { status: "idle", url: null, provider: null, note: null, message: null, error: null };
      let selectedRouteIdx = 0, currentGame = null, pendingPinRoomId = null, boardFlipped = false;
      let selectedSq = null, legalMovesCache = [], dragFromSq = null, localClockInterval = null, lastMoveCount = 0, lastStatus = null;
      let resignArmed = false, resignTimer = null, pingInterval = null;

      const connBadge = document.getElementById("conn-badge"), pingBadge = document.getElementById("ping-badge"), internetBadge = document.getElementById("internet-badge");
      const lobbyView = document.getElementById("lobby-view"), gameView = document.getElementById("game-view");
      const boardGrid = document.getElementById("board-grid"), movesScroll = document.getElementById("moves-scroll");
      const chatBox = document.getElementById("chat-box"), chatLog = document.getElementById("chat-log");
      const qrModal = document.getElementById("qr-modal"), pinModal = document.getElementById("pin-modal");
      const pinInput = document.getElementById("pin-input"), pinNameInput = document.getElementById("pin-name-input"), pinErrorText = document.getElementById("pin-error-text");
      const customUrlModal = document.getElementById("custom-url-modal"), gameOverModal = document.getElementById("gameover-modal");

      function showToast(msg) {
        const t = document.getElementById("toast"); t.textContent = msg; t.classList.remove("hidden");
        clearTimeout(showToast._timer); showToast._timer = setTimeout(() => t.classList.add("hidden"), 3200);
      }
      function sendWs(payload) {
        if (ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(payload)); return true; }
        pendingWsQueue.push(payload); showToast("Sending once connected..."); return false;
      }
      function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
      window.onerror = function (msg) { showToast("Error: " + msg); };

      function getAllRoutes() {
        const routes = [];
        if (tunnelState.status === "active" && tunnelState.url) routes.push({ label: "🌍 Internet (" + (tunnelState.provider || "Online") + ")", url: tunnelState.url });
        for (const e of lanEntries) routes.push({ label: "📶 LAN (" + e.iface + ")", url: e.url });
        if (routes.length === 0) routes.push({ label: "Local", url: location.origin });
        return routes;
      }
      function getActiveBaseUrl() { const r = getAllRoutes(); return r[selectedRouteIdx] ? r[selectedRouteIdx].url : r[0].url; }
      function getJoinUrl(roomId = null) { const base = getActiveBaseUrl(); return roomId ? base + "/?room=" + roomId : base; }

      function openPinPrompt(roomId, hostName, errMsg = "") {
        pendingPinRoomId = roomId;
        document.getElementById("pin-modal-sub").textContent = "Enter the 4-digit PIN displayed on " + (hostName || "the host") + "'s screen to join party " + roomId + ".";
        pinNameInput.value = nameInput.value.trim() || "Player";
        pinErrorText.textContent = errMsg;
        if (!errMsg) pinInput.value = "";
        pinModal.classList.remove("hidden");
        if (window.__loadingDone) setTimeout(() => { pinInput.focus(); pinInput.select(); }, 30);
      }

      pinInput.addEventListener("input", () => { pinInput.value = pinInput.value.replace(/[^0-9]/g, "").slice(0, 4); });
      document.getElementById("pin-form").addEventListener("submit", (e) => {
        e.preventDefault();
        if (!pendingPinRoomId) return;
        const pin = pinInput.value.trim();
        if (pin.length !== 4) { pinErrorText.textContent = "Please enter all 4 digits."; return; }
        const chosenName = pinNameInput.value.trim() || nameInput.value.trim() || "Player";
        nameInput.value = chosenName; localStorage.setItem("bunCheckersName", chosenName);
        pinErrorText.textContent = "";
        sendWs({ type: "join_room", roomId: pendingPinRoomId, pin, name: chosenName });
      });
      document.getElementById("pin-cancel-btn").addEventListener("click", () => {
        pendingPinRoomId = null; pinModal.classList.add("hidden");
        const url = new URL(location.href); if (url.searchParams.has("room")) { url.searchParams.delete("room"); history.replaceState(null, "", url.toString()); }
      });

      function updateTunnelUi() {
        const btn = document.getElementById("toggle-tunnel-btn"), cancelBtn = document.getElementById("cancel-tunnel-btn");
        const statusText = document.getElementById("tunnel-status-text"), noteText = document.getElementById("tunnel-note-text");
        const shareBtn = document.getElementById("share-go-online-btn"), modalBtn = document.getElementById("qr-modal-online-btn");

        if (tunnelState.status === "active" && tunnelState.url) {
          internetBadge.classList.remove("hidden"); internetBadge.textContent = "🌍 " + (tunnelState.provider || "Online") + " Active";
          statusText.innerHTML = 'Live via <strong>' + escapeHtml(tunnelState.provider || "Online") + '</strong>: <strong style="color:#38bdf8;">' + escapeHtml(tunnelState.url) + '</strong>';
          if (tunnelState.note) { noteText.textContent = tunnelState.note; noteText.classList.remove("hidden"); } else noteText.classList.add("hidden");
          btn.textContent = "↻ Repair / New Link"; btn.classList.remove("online-btn", "danger"); btn.disabled = false;
          cancelBtn.classList.remove("hidden"); cancelBtn.textContent = "Stop";
          shareBtn.classList.remove("hidden"); shareBtn.textContent = "↻ New Link"; shareBtn.disabled = false;
          modalBtn.textContent = "↻ New Link"; modalBtn.disabled = false;
        } else if (tunnelState.status === "starting") {
          internetBadge.classList.add("hidden"); noteText.classList.add("hidden");
          statusText.textContent = tunnelState.message || "Running Bun network checks...";
          btn.textContent = "⏳ Connecting..."; btn.disabled = true; cancelBtn.classList.remove("hidden"); cancelBtn.textContent = "✕ Cancel";
          shareBtn.textContent = "⏳ Connecting..."; shareBtn.disabled = true; modalBtn.textContent = "⏳ Connecting..."; modalBtn.disabled = true;
        } else {
          internetBadge.classList.add("hidden"); noteText.classList.add("hidden");
          statusText.textContent = tunnelState.error ? ("Online check failed: " + tunnelState.error + " (Use LAN Wi-Fi, Retry, or Custom URL)") : "LAN / Wi-Fi ready. Click Enable Online Link to run Bun network pipeline.";
          btn.textContent = tunnelState.error ? "↻ Retry Online Link" : "🌍 Enable Online Link";
          btn.classList.add("online-btn"); btn.classList.remove("danger"); btn.disabled = false;
          cancelBtn.classList.add("hidden");
          shareBtn.classList.remove("hidden"); shareBtn.textContent = "🌍 Online Link"; shareBtn.disabled = false;
          modalBtn.textContent = "🌍 Online Link"; modalBtn.disabled = false;
        }
      }

      function requestOnlineOrRepair() {
        if (tunnelState.status === "active") sendWs({ type: "repair_tunnel" });
        else if (tunnelState.status !== "starting") sendWs({ type: "start_tunnel" });
      }
      document.getElementById("toggle-tunnel-btn").addEventListener("click", requestOnlineOrRepair);
      document.getElementById("cancel-tunnel-btn").addEventListener("click", () => sendWs({ type: "stop_tunnel" }));
      document.getElementById("share-go-online-btn").addEventListener("click", requestOnlineOrRepair);
      document.getElementById("qr-modal-online-btn").addEventListener("click", requestOnlineOrRepair);

      document.getElementById("custom-url-btn").addEventListener("click", () => { document.getElementById("custom-url-input").value = tunnelState.url || ""; customUrlModal.classList.remove("hidden"); });
      document.getElementById("custom-url-cancel-btn").addEventListener("click", () => customUrlModal.classList.add("hidden"));
      document.getElementById("custom-url-clear-btn").addEventListener("click", () => { sendWs({ type: "set_custom_url", url: "" }); customUrlModal.classList.add("hidden"); });
      document.getElementById("custom-url-form").addEventListener("submit", (e) => {
        e.preventDefault();
        const val = stripTrailingSlashes(document.getElementById("custom-url-input").value);
        if (!val) return;
        sendWs({ type: "set_custom_url", url: val });
        customUrlModal.classList.add("hidden");
      });

      function updateLobbyQr() {
        const url = getJoinUrl(null);
        renderQrToCanvas(document.getElementById("lobby-card-qr"), url, 150);
        document.getElementById("lobby-card-url").textContent = url;
        document.getElementById("lobby-card-qr-label").textContent = tunnelState.status === "active" ? "🌍 Network-Wide QR" : "📶 Quick Connect QR (LAN)";
      }
      function updateShareQr() {
        if (!currentGame) return;
        const routes = getAllRoutes(); if (selectedRouteIdx >= routes.length) selectedRouteIdx = 0;
        const url = getJoinUrl(currentGame.roomId);
        renderQrToCanvas(document.getElementById("share-qr-canvas"), url, 210);
        document.getElementById("share-url-text").textContent = url;
        const noteEl = document.getElementById("share-ip-note");
        if (tunnelState.status === "active" && tunnelState.note && selectedRouteIdx === 0) {
          noteEl.textContent = tunnelState.note; noteEl.classList.remove("hidden");
        } else noteEl.classList.add("hidden");

        const ipRow = document.getElementById("share-ip-row"), ipSel = document.getElementById("share-ip-select");
        if (routes.length > 1) {
          ipRow.classList.remove("hidden");
          ipSel.innerHTML = routes.map((r, i) => '<option value="' + i + '"' + (i === selectedRouteIdx ? " selected" : "") + ">" + escapeHtml(r.label + " — " + r.url) + "</option>").join("");
        } else ipRow.classList.add("hidden");
      }
      function openQrModalFor(roomId = null) {
        const routes = getAllRoutes(); if (selectedRouteIdx >= routes.length) selectedRouteIdx = 0;
        const url = getJoinUrl(roomId);
        document.getElementById("qr-modal-title").textContent = roomId ? "📱 Share or Scan Party " + roomId : "📱 Share or Scan Checkers Link";
        renderQrToCanvas(document.getElementById("qr-modal-canvas"), url, 210);
        document.getElementById("qr-modal-url").textContent = url;
        const pinBox = document.getElementById("qr-modal-pin-box");
        if (currentGame && currentGame.hostPin) { pinBox.classList.remove("hidden"); document.getElementById("qr-modal-pin-digits").textContent = currentGame.hostPin; }
        else pinBox.classList.add("hidden");
        const ipRow = document.getElementById("qr-modal-ip-row"), ipSel = document.getElementById("qr-modal-ip-select");
        if (routes.length > 1) {
          ipRow.classList.remove("hidden");
          ipSel.innerHTML = routes.map((r, i) => '<option value="' + i + '"' + (i === selectedRouteIdx ? " selected" : "") + ">" + escapeHtml(r.label + " — " + r.url) + "</option>").join("");
        } else ipRow.classList.add("hidden");
        qrModal.classList.remove("hidden");
      }

      document.getElementById("share-ip-select").addEventListener("change", (e) => { selectedRouteIdx = Number(e.target.value) || 0; updateShareQr(); updateLobbyQr(); });
      document.getElementById("qr-modal-ip-select").addEventListener("change", (e) => { selectedRouteIdx = Number(e.target.value) || 0; openQrModalFor(currentGame ? currentGame.roomId : null); updateLobbyQr(); if (currentGame) updateShareQr(); });

      fetch("/api/info").then((r) => r.json()).then((data) => {
        if (Array.isArray(data.lanEntries) && data.lanEntries.length) lanEntries = data.lanEntries;
        if (data.tunnel) tunnelState = data.tunnel;
        selectedRouteIdx = 0; renderLanUrls(); updateTunnelUi(); updateLobbyQr();
      }).catch(() => { renderLanUrls(); updateLobbyQr(); });

      function connectWs() {
        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        ws = new WebSocket(proto + "//" + location.host + "/ws");
        ws.addEventListener("open", () => {
          connBadge.textContent = "Connected"; connBadge.classList.remove("offline");
          ws.send(JSON.stringify({ type: "hello", clientId, name: nameInput.value.trim() || "Player" }));
          while (pendingWsQueue.length > 0) ws.send(JSON.stringify(pendingWsQueue.shift()));
          const params = new URLSearchParams(location.search);
          const roomParam = currentGame ? currentGame.roomId : params.get("room");
          if (roomParam) ws.send(JSON.stringify({ type: "join_room", roomId: roomParam, name: nameInput.value.trim() || "Player" }));

          clearInterval(pingInterval);
          pingInterval = setInterval(() => {
            if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
          }, 12000);
          setTimeout(() => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping", ts: Date.now() })); }, 300);
        });
        ws.addEventListener("close", () => {
          clearInterval(pingInterval);
          connBadge.textContent = "Reconnecting..."; connBadge.classList.add("offline");
          pingBadge.classList.add("hidden");
          setTimeout(connectWs, 1200);
        });
        ws.addEventListener("message", (ev) => {
          const msg = JSON.parse(ev.data);
          if (msg.type === "pong") {
            const ms = Math.max(1, Date.now() - Number(msg.ts || Date.now()));
            pingBadge.classList.remove("hidden", "ping-warn");
            if (ms > 180) pingBadge.classList.add("ping-warn");
            pingBadge.textContent = ms + "ms";
          } else if (msg.type === "welcome") {
            clientId = msg.clientId; sessionStorage.setItem("bunCheckersClientId", clientId);
            if (Array.isArray(msg.lanEntries) && msg.lanEntries.length) lanEntries = msg.lanEntries;
            if (msg.tunnel) tunnelState = msg.tunnel;
            selectedRouteIdx = 0; renderLanUrls(); updateTunnelUi(); updateLobbyQr(); if (currentGame) updateShareQr();
          } else if (msg.type === "tunnel_status") {
            const prevUrl = tunnelState.url; tunnelState = msg.tunnel;
            if (tunnelState.status === "active" && tunnelState.url !== prevUrl) { selectedRouteIdx = 0; showToast("Online link ready (" + tunnelState.provider + "): " + tunnelState.url); }
            else if (tunnelState.status === "error" && tunnelState.error) showToast("Online checks finished — LAN Wi-Fi works!");
            renderLanUrls(); updateTunnelUi(); updateLobbyQr(); if (currentGame) updateShareQr();
            if (!qrModal.classList.contains("hidden")) openQrModalFor(currentGame ? currentGame.roomId : null);
          } else if (msg.type === "pin_required") { openPinPrompt(msg.roomId, msg.hostName, ""); }
          else if (msg.type === "pin_error") { openPinPrompt(msg.roomId, msg.hostName, msg.message || "Incorrect PIN."); }
          else if (msg.type === "rooms_list") { renderRoomsList(msg.rooms || []); }
          else if (msg.type === "game_state") { pendingPinRoomId = null; pinModal.classList.add("hidden"); handleGameState(msg); }
          else if (msg.type === "chat") { appendChat(msg); }
          else if (msg.type === "error") { showToast(msg.message); }
        });
      }

      function renderLanUrls() {
        const container = document.getElementById("lan-urls-container");
        container.innerHTML = getAllRoutes().map((r) => '<span class="lan-url-pill">' + escapeHtml(r.url) + ' <button class="small" data-copy="' + escapeHtml(r.url) + '" style="padding:2px 6px;font-size:0.74rem;">Copy</button></span>').join("");
        container.querySelectorAll("button[data-copy]").forEach((btn) => btn.addEventListener("click", () => { copyText(btn.dataset.copy); showToast("Copied URL!"); }));
      }

      function renderRoomsList(rooms) {
        const el = document.getElementById("rooms-list");
        if (!rooms.length) { el.innerHTML = '<div class="room-meta">No open parties right now.</div>'; return; }
        el.innerHTML = rooms.map((r) => {
          const tc = r.timeControl ? Math.floor(r.timeControl / 60) + "+" + r.increment : "Unlimited";
          const label = r.status === "waiting" ? ("🔒 Join (" + r.openColor + ")") : "🔒 Spectate";
          return '<div class="room-item"><div><div><span class="room-code">' + r.roomId + '</span> — ' + escapeHtml(r.hostName) + '</div><div class="room-meta">' + r.variant.toUpperCase() + ' • ' + tc + ' • PIN required</div></div><button class="small primary" data-join="' + r.roomId + '">' + label + '</button></div>';
        }).join("");
        el.querySelectorAll("button[data-join]").forEach((btn) => btn.addEventListener("click", () => sendWs({ type: "join_room", roomId: btn.dataset.join, name: nameInput.value.trim() || "Player" })));
      }

      function isMyTurnNow(g) {
        if (!g || g.status !== "playing") return false;
        return g.yourColor === "both" || g.yourColor === g.state.turn;
      }

      function handleGameState(game) {
        const isNewRoom = !currentGame || currentGame.roomId !== game.roomId;
        const oldColor = currentGame ? currentGame.yourColor : null;
        currentGame = game;

        lobbyView.classList.add("hidden");
        gameView.classList.remove("hidden");
        resetResignConfirm();

        if (isNewRoom || oldColor !== game.yourColor) boardFlipped = game.yourColor === "b";

        if (isNewRoom) {
          selectedSq = null; lastMoveCount = game.state.history.length; lastStatus = game.status;
          chatLog.innerHTML = ""; gameOverModal.classList.add("hidden"); qrModal.classList.add("hidden");
          const url = new URL(location.href); url.searchParams.set("room", game.roomId); history.replaceState(null, "", url.toString());
        } else {
          if (game.state.history.length > lastMoveCount) {
            const last = game.state.history[game.state.history.length - 1];
            if (game.status === "finished") playSound("end");
            else if (last.promoted) playSound("king");
            else if (last.capturedSq !== null) playSound("capture");
            else playSound("move");

            if (game.mode === "local" && game.localAutoFlip && game.status === "playing") boardFlipped = game.state.turn === "b";
          } else if (game.status === "finished" && lastStatus !== "finished") playSound("end");
          if (game.status === "playing" && lastStatus === "finished") {
            gameOverModal.classList.add("hidden");
            if (game.yourColor === "r" || game.yourColor === "b") boardFlipped = game.yourColor === "b";
          }
        }

        if (game.status === "finished" && lastStatus !== "finished") showGameOverModal(game);

        lastMoveCount = game.state.history.length;
        lastStatus = game.status;

        if (isMyTurnNow(game) && game.state.mustJumpFrom !== null) selectedSq = game.state.mustJumpFrom;
        else selectedSq = null;

        legalMovesCache = isMyTurnNow(game) ? generateLegalMoves(game.state) : [];

        // Tab title turn alert for online play
        if (game.status === "playing" && isMyTurnNow(game) && game.mode === "lan") {
          document.title = "🔴 YOUR TURN! — " + BASE_TITLE;
        } else {
          document.title = BASE_TITLE;
        }

        renderBoard();
        renderSidebarAndBars();
        startClockInterpolation();
      }

      function showGameOverModal(g) {
        const titleEl = document.getElementById("gameover-title"), subEl = document.getElementById("gameover-sub");
        if (g.winner === "draw") titleEl.textContent = "Game Drawn";
        else titleEl.textContent = (g.winner === "r" ? "Red" : "Black") + " Wins!";
        subEl.textContent = (g.reason || g.result || "").toUpperCase() + " • " + g.state.history.length + " moves";
        document.getElementById("gameover-rematch-btn").classList.toggle("hidden", g.yourColor === "spectator");
        gameOverModal.classList.remove("hidden");
      }

      function formatClock(ms) {
        const totalSec = Math.max(0, Math.ceil(ms / 1000));
        return String(Math.floor(totalSec / 60)).padStart(2, "0") + ":" + String(totalSec % 60).padStart(2, "0");
      }

      function startClockInterpolation() {
        clearInterval(localClockInterval);
        if (!currentGame || !currentGame.clocks.enabled) return;
        const syncAt = Date.now(), baseR = currentGame.clocks.rRemainingMs, baseB = currentGame.clocks.bRemainingMs;
        const update = () => {
          if (!currentGame) return;
          const topColor = boardFlipped ? "r" : "b", bottomColor = boardFlipped ? "b" : "r";
          let rMs = baseR, bMs = baseB;
          if (currentGame.status === "playing" && currentGame.state.history.length > 0) {
            const elapsed = Date.now() - syncAt;
            if (currentGame.state.turn === "r") rMs = Math.max(0, baseR - elapsed); else bMs = Math.max(0, baseB - elapsed);
          }
          const topMs = topColor === "r" ? rMs : bMs, botMs = bottomColor === "r" ? rMs : bMs;
          const topC = document.getElementById("top-clock"), botC = document.getElementById("bottom-clock");
          topC.textContent = formatClock(topMs); botC.textContent = formatClock(botMs);
          topC.classList.toggle("low", topMs < 20000); botC.classList.toggle("low", botMs < 20000);
        };
        update();
        if (currentGame.status === "playing" && currentGame.state.history.length > 0) localClockInterval = setInterval(update, 250);
      }

      function renderSidebarAndBars() {
        const g = currentGame, st = g.state;
        const topColor = boardFlipped ? "r" : "b", bottomColor = boardFlipped ? "b" : "r";
        const topP = g.players[topColor], botP = g.players[bottomColor];
        const counts = countPieces(st.board);

        document.getElementById("top-name").textContent = topP.name + " (" + (topColor === "r" ? "Red" : "Black") + ")";
        document.getElementById("bottom-name").textContent = botP.name + " (" + (bottomColor === "r" ? "Red" : "Black") + ")";
        document.getElementById("top-pieces-info").textContent = (topColor === "r" ? counts.rTotal + " pieces (" + counts.rKings + "👑)" : counts.bTotal + " pieces (" + counts.bKings + "👑)");
        document.getElementById("bottom-pieces-info").textContent = (bottomColor === "r" ? counts.rTotal + " pieces (" + counts.rKings + "👑)" : counts.bTotal + " pieces (" + counts.bKings + "👑)");

        document.getElementById("top-dot").classList.toggle("off", !topP.connected);
        document.getElementById("bottom-dot").classList.toggle("off", !botP.connected);
        document.getElementById("top-player-bar").classList.toggle("active-turn", g.status === "playing" && st.turn === topColor);
        document.getElementById("bottom-player-bar").classList.toggle("active-turn", g.status === "playing" && st.turn === bottomColor);
        document.getElementById("top-clock").classList.toggle("hidden", !g.clocks.enabled);
        document.getElementById("bottom-clock").classList.toggle("hidden", !g.clocks.enabled);

        const modeTag = g.mode === "lan" ? (tunnelState.status === "active" ? "ONLINE" : "LAN") : g.mode === "local" ? "2P" : "AI";
        document.getElementById("room-badge").textContent = modeTag + " • " + g.roomId;

        const statusTitle = document.getElementById("game-status-title");
        if (g.status === "waiting") statusTitle.textContent = "Waiting for opponent...";
        else if (g.status === "finished") {
          statusTitle.textContent = g.winner === "draw" ? ("Draw (" + (g.reason || g.result) + ")") : ((g.winner === "r" ? "Red" : "Black") + " wins (" + (g.reason || g.result) + ")!");
        } else {
          const turnName = st.turn === "r" ? "Red" : "Black";
          statusTitle.textContent = st.mustJumpFrom !== null ? (turnName + " MUST continue jumping!") : (turnName + " to move");
        }

        const showShare = g.mode === "lan" && g.status === "waiting";
        document.getElementById("share-banner").classList.toggle("hidden", !showShare);
        document.getElementById("share-code").textContent = g.roomId;
        const pinBox = document.getElementById("share-pin-box");
        if (showShare && g.hostPin) { pinBox.classList.remove("hidden"); document.getElementById("share-pin-digits").textContent = g.hostPin; }
        else pinBox.classList.add("hidden");
        if (showShare) updateShareQr();

        const canClaim = g.mode === "lan" && g.yourColor === "spectator" && (!g.players.r.connected || !g.players.b.connected);
        document.getElementById("reclaim-banner").classList.toggle("hidden", !canClaim);

        const showDraw = g.status === "playing" && g.drawOfferBy && g.drawOfferBy !== g.yourColor && (g.yourColor === "r" || g.yourColor === "b");
        document.getElementById("draw-banner").classList.toggle("hidden", !showDraw);

        const isPlayer = g.yourColor === "r" || g.yourColor === "b" || g.yourColor === "both";
        document.getElementById("room-qr-btn").classList.toggle("hidden", g.mode !== "lan");
        document.getElementById("room-qr-btn").textContent = g.hostPin ? "📱 Share / PIN" : "📱 Share / QR";
        document.getElementById("undo-btn").classList.toggle("hidden", !(g.mode !== "lan" && g.status === "playing"));
        document.getElementById("undo-btn").disabled = !g.canUndo;
        document.getElementById("draw-btn").classList.toggle("hidden", !(g.mode === "lan" && g.status === "playing" && (g.yourColor === "r" || g.yourColor === "b")));
        document.getElementById("draw-btn").disabled = g.drawOfferBy === g.yourColor;
        document.getElementById("resign-btn").classList.toggle("hidden", !(g.status === "playing" && isPlayer));

        const rematchBtn = document.getElementById("rematch-btn");
        rematchBtn.classList.toggle("hidden", !(g.status === "finished" && isPlayer));
        const voted = g.rematchVotes.includes(g.yourColor);
        rematchBtn.textContent = voted ? "✓ Rematch Requested" : "↻ Rematch";
        rematchBtn.disabled = voted;

        chatBox.classList.toggle("hidden", g.mode !== "lan");

        const hist = st.history;
        movesScroll.innerHTML = hist.map((h, i) => '<div>' + (i + 1) + '. ' + (h.color === "r" ? "🔴 " : "⚫ ") + escapeHtml(h.notation) + '</div>').join("") || '<div class="room-meta">No moves yet.</div>';
        movesScroll.scrollTop = movesScroll.scrollHeight;
      }

      function renderBoard() {
        const g = currentGame, st = g.state, board = st.board, last = g.lastMove;
        const interactive = isMyTurnNow(g);
        const legalTargets = interactive && selectedSq !== null ? legalMovesCache.filter((m) => m.from === selectedSq) : [];

        boardGrid.innerHTML = "";
        for (let vr = 0; vr < 8; vr++) {
          for (let vc = 0; vc < 8; vc++) {
            const r = boardFlipped ? 7 - vr : vr, c = boardFlipped ? 7 - vc : vc, sq = r * 8 + c;
            const isLight = ((r + c) & 1) === 0;
            const sqEl = document.createElement("div");
            sqEl.className = "square " + (isLight ? "light" : "dark");
            sqEl.dataset.sq = String(sq);

            if (last && (sq === last.from || sq === last.to)) sqEl.classList.add("last-move");
            if (sq === selectedSq) sqEl.classList.add("selected");

            if (settings.coords) {
              if (vc === 0) { const rl = document.createElement("span"); rl.className = "coord-rank"; rl.textContent = String(8 - r); sqEl.appendChild(rl); }
              if (vr === 7) { const fl = document.createElement("span"); fl.className = "coord-file"; fl.textContent = FILES[c]; sqEl.appendChild(fl); }
            }

            const targetMove = legalTargets.find((m) => m.to === sq);
            if (targetMove) {
              const marker = document.createElement("div");
              marker.className = targetMove.capturedSq !== null ? "legal-ring" : "legal-dot";
              sqEl.appendChild(marker);
            }

            const p = board[sq];
            if (p) {
              const pEl = document.createElement("div");
              const col = pieceColor(p);
              pEl.className = "checker-piece " + col + (isKing(p) ? " king-glow" : "") + (st.mustJumpFrom === sq ? " must-jump" : "");
              if (isKing(p)) {
                const crown = document.createElement("span");
                crown.className = "king-crown";
                crown.textContent = "👑";
                pEl.appendChild(crown);
              }
              const canDrag = interactive && col === st.turn && legalMovesCache.some((m) => m.from === sq);
              pEl.draggable = canDrag;
              if (canDrag) {
                pEl.addEventListener("dragstart", (e) => {
                  dragFromSq = sq; selectedSq = sq;
                  setTimeout(() => highlightSelectionOnly(), 0);
                  e.dataTransfer?.setData("text/plain", String(sq));
                });
                pEl.addEventListener("dragend", () => { dragFromSq = null; });
              }
              sqEl.appendChild(pEl);
            }

            sqEl.addEventListener("dragover", (e) => e.preventDefault());
            sqEl.addEventListener("drop", (e) => {
              e.preventDefault();
              if (interactive && dragFromSq !== null && dragFromSq !== sq) tryMove(dragFromSq, sq);
              dragFromSq = null;
            });
            sqEl.addEventListener("click", () => handleSquareClick(sq));
            boardGrid.appendChild(sqEl);
          }
        }
      }

      function highlightSelectionOnly() {
        const legalTargets = selectedSq !== null ? legalMovesCache.filter((m) => m.from === selectedSq) : [];
        boardGrid.querySelectorAll(".square").forEach((sqEl) => {
          const sq = Number(sqEl.dataset.sq);
          sqEl.classList.toggle("selected", sq === selectedSq);
          sqEl.querySelectorAll(".legal-dot, .legal-ring").forEach((x) => x.remove());
          const targetMove = legalTargets.find((m) => m.to === sq);
          if (targetMove) {
            const marker = document.createElement("div");
            marker.className = targetMove.capturedSq !== null ? "legal-ring" : "legal-dot";
            sqEl.appendChild(marker);
          }
        });
      }

      function handleSquareClick(sq) {
        const g = currentGame;
        if (!g || !isMyTurnNow(g)) return;
        if (selectedSq !== null) {
          if (selectedSq === sq && g.state.mustJumpFrom === null) { selectedSq = null; renderBoard(); return; }
          if (tryMove(selectedSq, sq)) return;
        }
        if (g.state.mustJumpFrom !== null) { selectedSq = g.state.mustJumpFrom; renderBoard(); return; }
        const p = g.state.board[sq];
        if (p && pieceColor(p) === g.state.turn && legalMovesCache.some((m) => m.from === sq)) {
          selectedSq = sq; renderBoard();
        } else {
          selectedSq = null; renderBoard();
        }
      }

      function tryMove(from, to) {
        const m = legalMovesCache.find((x) => x.from === from && x.to === to);
        if (!m) return false;
        sendWs({ type: "move", from: from, to: to });
        selectedSq = null;
        return true;
      }

      function appendChat(msg) {
        const div = document.createElement("div");
        div.innerHTML = "<strong>" + escapeHtml(msg.sender) + ":</strong> " + escapeHtml(msg.text);
        chatLog.appendChild(div); chatLog.scrollTop = chatLog.scrollHeight;
      }

      function resetResignConfirm() {
        resignArmed = false; clearTimeout(resignTimer);
        document.getElementById("resign-btn").textContent = "🏳 Resign";
      }

      document.getElementById("start-ai-btn").addEventListener("click", () => {
        const [tc, inc] = document.getElementById("ai-tc").value.split("|").map(Number);
        sendWs({
          type: "create_game", mode: "ai", difficulty: document.getElementById("ai-diff").value,
          color: document.getElementById("ai-color").value, variant: document.getElementById("ai-variant").value,
          forcedCapture: document.getElementById("ai-forced").checked, menCaptureBack: document.getElementById("ai-backcap").checked,
          timeControl: tc, increment: inc, name: nameInput.value.trim() || "Player",
        });
      });

      document.getElementById("host-lan-btn").addEventListener("click", () => {
        const [tc, inc] = document.getElementById("lan-tc").value.split("|").map(Number);
        sendWs({
          type: "create_game", mode: "lan", color: document.getElementById("lan-color").value,
          variant: document.getElementById("lan-variant").value, forcedCapture: document.getElementById("lan-forced").checked,
          menCaptureBack: document.getElementById("lan-backcap").checked, timeControl: tc, increment: inc,
          isPrivate: document.getElementById("lan-private").checked, name: nameInput.value.trim() || "Player",
        });
      });

      document.getElementById("start-local-btn").addEventListener("click", () => {
        const [tc, inc] = document.getElementById("local-tc").value.split("|").map(Number);
        sendWs({
          type: "create_game", mode: "local", variant: document.getElementById("local-variant").value,
          forcedCapture: document.getElementById("local-forced").checked, menCaptureBack: document.getElementById("local-backcap").checked,
          localAutoFlip: document.getElementById("local-autoflip").checked, timeControl: tc, increment: inc, name: nameInput.value.trim() || "Player",
        });
      });

      function joinByCodeInput() {
        const code = document.getElementById("join-code-input").value.trim().toUpperCase();
        if (!code) return showToast("Enter a 4-character room code.");
        sendWs({ type: "join_room", roomId: code, name: nameInput.value.trim() || "Player" });
      }
      document.getElementById("join-code-btn").addEventListener("click", joinByCodeInput);
      document.getElementById("join-code-input").addEventListener("keydown", (e) => { if (e.key === "Enter") joinByCodeInput(); });

      document.getElementById("lobby-qr-btn").addEventListener("click", () => openQrModalFor(currentGame ? currentGame.roomId : null));
      document.getElementById("room-qr-btn").addEventListener("click", () => openQrModalFor(currentGame ? currentGame.roomId : null));
      document.getElementById("qr-modal-copy-btn").addEventListener("click", () => { const u = getJoinUrl(currentGame ? currentGame.roomId : null); copyText(u); showToast("Copied: " + u); });
      document.getElementById("close-qr-modal-btn").addEventListener("click", () => qrModal.classList.add("hidden"));
      document.getElementById("copy-link-btn").addEventListener("click", () => { const l = getJoinUrl(currentGame.roomId); copyText(l); showToast("Copied: " + l); });
      document.getElementById("claim-seat-btn").addEventListener("click", () => sendWs({ type: "claim_seat", name: nameInput.value.trim() || "Player" }));

      document.getElementById("flip-btn").addEventListener("click", () => { boardFlipped = !boardFlipped; renderBoard(); renderSidebarAndBars(); startClockInterpolation(); });
      document.getElementById("undo-btn").addEventListener("click", () => sendWs({ type: "undo" }));
      document.getElementById("draw-btn").addEventListener("click", () => { sendWs({ type: "offer_draw" }); showToast("Draw offer sent."); });
      document.getElementById("accept-draw-btn").addEventListener("click", () => sendWs({ type: "respond_draw", accept: true }));
      document.getElementById("decline-draw-btn").addEventListener("click", () => sendWs({ type: "respond_draw", accept: false }));

      document.getElementById("resign-btn").addEventListener("click", (e) => {
        if (!resignArmed) { resignArmed = true; e.target.textContent = "Confirm Resign?"; resignTimer = setTimeout(resetResignConfirm, 3000); return; }
        resetResignConfirm(); sendWs({ type: "resign" });
      });

      document.getElementById("rematch-btn").addEventListener("click", () => sendWs({ type: "request_rematch" }));
      document.getElementById("gameover-rematch-btn").addEventListener("click", () => sendWs({ type: "request_rematch" }));
      document.getElementById("gameover-review-btn").addEventListener("click", () => gameOverModal.classList.add("hidden"));

      function returnToLobby() {
        clearInterval(localClockInterval); currentGame = null; document.title = BASE_TITLE;
        gameOverModal.classList.add("hidden"); qrModal.classList.add("hidden");
        sendWs({ type: "leave_room" }); gameView.classList.add("hidden"); lobbyView.classList.remove("hidden");
        const url = new URL(location.href); url.searchParams.delete("room"); history.replaceState(null, "", url.toString());
        updateLobbyQr();
      }
      document.getElementById("leave-btn").addEventListener("click", returnToLobby);
      document.getElementById("gameover-lobby-btn").addEventListener("click", returnToLobby);

      document.getElementById("chat-form").addEventListener("submit", (e) => { e.preventDefault(); const i = document.getElementById("chat-input"); const t = i.value.trim(); if (!t) return; sendWs({ type: "chat", text: t }); i.value = ""; });
      document.querySelectorAll(".emoji-btn").forEach((btn) => btn.addEventListener("click", () => sendWs({ type: "chat", text: btn.dataset.emoji })));

      document.getElementById("settings-btn").addEventListener("click", () => document.getElementById("settings-modal").classList.remove("hidden"));
      document.getElementById("close-settings-btn").addEventListener("click", () => document.getElementById("settings-modal").classList.add("hidden"));
      document.getElementById("help-btn").addEventListener("click", () => document.getElementById("help-modal").classList.remove("hidden"));
      document.getElementById("close-help-btn").addEventListener("click", () => document.getElementById("help-modal").classList.add("hidden"));

      document.getElementById("opt-theme").addEventListener("change", (e) => { settings.theme = e.target.value; applySettings(); });
      document.getElementById("opt-sound").addEventListener("change", (e) => { settings.sound = e.target.checked; applySettings(); });
      document.getElementById("opt-coords").addEventListener("change", (e) => { settings.coords = e.target.checked; applySettings(); });

      window.addEventListener("keydown", (e) => {
        if (!currentGame) return;
        const tag = document.activeElement?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        if (e.key === "f" || e.key === "F") { boardFlipped = !boardFlipped; renderBoard(); renderSidebarAndBars(); startClockInterpolation(); }
      });

      applySettings();
      updateTunnelUi();
      updateLobbyQr();
      connectWs();
    })();
  </script>
</body>
</html>`;

// ============================================================================
// 3. BUN-NATIVE ONLINE PIPELINE (STUN + UPnP + bunx + Cloudflare + SSH + WS Deflate)
// ============================================================================
const args = process.argv.slice(2);
let explicitPort = false;
let preferredPort = parseInt(process.env.PORT || "3002", 10);
const shouldOpen = !args.includes("--no-open");
const lanOnly = args.includes("--lan-only");
let customPublicUrl = process.env.PUBLIC_URL || null;
let tunnelToken = process.env.CLOUDFLARE_TUNNEL_TOKEN || null;

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--port" && args[i + 1]) { preferredPort = parseInt(args[i + 1], 10) || 3002; explicitPort = true; }
  else if (args[i].startsWith("--port=")) { preferredPort = parseInt(args[i].split("=")[1], 10) || 3002; explicitPort = true; }
  else if (args[i] === "--public-url" && args[i + 1]) { customPublicUrl = args[i + 1].replace(/\/+$/, ""); }
  else if (args[i].startsWith("--public-url=")) { customPublicUrl = args[i].split("=")[1].replace(/\/+$/, ""); }
  else if (args[i] === "--tunnel-token" && args[i + 1]) { tunnelToken = args[i + 1].trim(); }
  else if (args[i].startsWith("--tunnel-token=")) { tunnelToken = args[i].split("=")[1].trim(); }
}

function getLanIPv4Addresses() {
  const nets = os.networkInterfaces(), ips = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      const isV4 = net.family === "IPv4" || net.family === 4;
      if (isV4 && !net.internal && !net.address.startsWith("169.254.")) {
        let priority = 10;
        if (/vethernet|wsl|docker|vbox|vmware|vmnet|tailscale|zerotier|tun|tap/i.test(name)) priority += 100;
        if (/wi-?fi|wlan|en0|en1|eth|ethernet/i.test(name)) priority -= 10;
        if (net.address.startsWith("192.168.")) priority += 0;
        else if (net.address.startsWith("10.")) priority += 2;
        else priority += 5;
        ips.push({ iface: name, address: net.address, priority });
      }
    }
  }
  ips.sort((a, b) => a.priority - b.priority);
  return ips;
}

function openBrowserCrossPlatform(url) {
  try {
    if (process.platform === "win32") Bun.spawn(["cmd", "/c", "start", "", url], { stdout: "ignore", stderr: "ignore" });
    else if (process.platform === "darwin") Bun.spawn(["open", url], { stdout: "ignore", stderr: "ignore" });
    else Bun.spawn(["xdg-open", url], { stdout: "ignore", stderr: "ignore" });
  } catch {}
}

let tunnelProc = null, tunnelRunToken = 0, userDisabledTunnel = lanOnly;
let tunnelStatus = customPublicUrl
  ? { status: "active", url: customPublicUrl, provider: "Custom", note: null, message: null, error: null }
  : { status: "idle", url: null, provider: null, note: null, message: null, error: null };

function broadcastTunnelStatus() {
  const payload = JSON.stringify({ type: "tunnel_status", tunnel: tunnelStatus });
  for (const ws of clients.keys()) if (ws.readyState === 1) ws.send(payload);
}
function setTunnelStarting(message) {
  tunnelStatus = { status: "starting", url: null, provider: null, note: null, message, error: null };
  broadcastTunnelStatus();
}
function stopPublicTunnel() {
  userDisabledTunnel = true; tunnelRunToken++;
  if (tunnelProc) { try { tunnelProc.kill(); } catch {} tunnelProc = null; }
  tunnelStatus = customPublicUrl
    ? { status: "active", url: customPublicUrl, provider: "Custom", note: null, message: null, error: null }
    : { status: "idle", url: null, provider: null, note: null, message: null, error: null };
  broadcastTunnelStatus();
}
function stripAnsi(s) { return s.replace(new RegExp(String.fromCharCode(27) + "\\[[0-9;]*[A-Za-z]", "g"), ""); }
function readStreamChunks(stream, onText) {
  if (!stream) return;
  const reader = stream.getReader(), decoder = new TextDecoder();
  (async () => { try { while (true) { const { value, done } = await reader.read(); if (done) break; if (value) onText(decoder.decode(value, { stream: true })); } } catch {} })();
}
function safeUnlink(p) { try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {} }

// ---- PURE-BUN STUN CLIENT (RFC 5389 via Bun.udpSocket) ----
async function discoverPublicIpViaBunStun() {
  const servers = [
    { host: "stun.cloudflare.com", port: 3478 },
    { host: "stun.l.google.com", port: 19302 },
  ];
  for (const srv of servers) {
    try {
      const addrs = await dns.resolve4(srv.host);
      if (!addrs || !addrs.length) continue;
      const targetIp = addrs[0];

      const txId = crypto.randomBytes(12);
      const req = Buffer.alloc(20);
      req.writeUInt16BE(0x0001, 0);
      req.writeUInt16BE(0x0000, 2);
      req.writeUInt32BE(0x2112a442, 4);
      txId.copy(req, 8);

      const ip = await new Promise(async (resolve) => {
        let sock = null;
        let done = false;
        const timer = setTimeout(() => {
          if (!done) { done = true; try { sock?.close(); } catch {} resolve(null); }
        }, 1800);

        try {
          sock = await Bun.udpSocket({
            socket: {
              data(_s, buf) {
                if (done || buf.length < 20) return;
                if (buf.readUInt16BE(0) !== 0x0101) return;
                let off = 20;
                while (off + 4 <= buf.length) {
                  const type = buf.readUInt16BE(off);
                  const len = buf.readUInt16BE(off + 2);
                  if (off + 4 + len > buf.length) break;
                  if (type === 0x0020 && len >= 8 && buf[off + 5] === 0x01) {
                    const rawIp = (buf.readUInt32BE(off + 8) ^ 0x2112a442) >>> 0;
                    const out = [(rawIp >>> 24) & 255, (rawIp >>> 16) & 255, (rawIp >>> 8) & 255, rawIp & 255].join(".");
                    done = true; clearTimeout(timer); try { sock.close(); } catch {} resolve(out); return;
                  }
                  if (type === 0x0001 && len >= 8 && buf[off + 5] === 0x01) {
                    const rawIp = buf.readUInt32BE(off + 8) >>> 0;
                    const out = [(rawIp >>> 24) & 255, (rawIp >>> 16) & 255, (rawIp >>> 8) & 255, rawIp & 255].join(".");
                    done = true; clearTimeout(timer); try { sock.close(); } catch {} resolve(out); return;
                  }
                  off += 4 + Math.ceil(len / 4) * 4;
                }
              },
            },
          });
          sock.send(req, srv.port, targetIp);
        } catch {
          if (!done) { done = true; clearTimeout(timer); resolve(null); }
        }
      });

      if (ip) return ip;
    } catch {}
  }

  try {
    const r = await fetch("https://api.ipify.org", { signal: AbortSignal.timeout(2000) });
    if (r.ok) return (await r.text()).trim();
  } catch {}
  return null;
}

// ---- PURE-BUN UPnP IGD PORT MAPPING (Bun.udpSocket SSDP + SOAP) ----
async function tryBunUpnpPortMap(localPort, lanIp) {
  if (!lanIp) return false;
  try {
    const locationUrl = await new Promise(async (resolve) => {
      let sock = null, done = false;
      const timer = setTimeout(() => { if (!done) { done = true; try { sock?.close(); } catch {} resolve(null); } }, 1400);
      try {
        sock = await Bun.udpSocket({
          socket: {
            data(_s, buf) {
              if (done) return;
              const txt = buf.toString("utf8");
              const m = txt.match(/LOCATION:\s*(http:\/\/[^\r\n]+)/i);
              if (m) { done = true; clearTimeout(timer); try { sock.close(); } catch {} resolve(m[1].trim()); }
            },
          },
        });
        const msg =
          "M-SEARCH * HTTP/1.1\r\n" +
          "HOST: 239.255.255.250:1900\r\n" +
          'MAN: "ssdp:discover"\r\n' +
          "MX: 1\r\n" +
          "ST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n";
        sock.send(msg, 1900, "239.255.255.250");
      } catch {
        if (!done) { done = true; clearTimeout(timer); resolve(null); }
      }
    });

    if (!locationUrl) return false;
    const xmlRes = await fetch(locationUrl, { signal: AbortSignal.timeout(1500) });
    if (!xmlRes.ok) return false;
    const xml = await xmlRes.text();

    const svcMatch = xml.match(/<serviceType>(urn:schemas-upnp-org:service:WAN(?:IP|PPP)Connection:\d+)<\/serviceType>[\s\S]*?<controlURL>([^<]+)<\/controlURL>/i);
    if (!svcMatch) return false;

    const serviceType = svcMatch[1];
    const controlUrl = new URL(svcMatch[2].trim(), locationUrl).toString();

    const soap =
      '<?xml version="1.0"?>' +
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
      '<s:Body><u:AddPortMapping xmlns:u="' + serviceType + '">' +
      '<NewRemoteHost></NewRemoteHost>' +
      '<NewExternalPort>' + localPort + '</NewExternalPort>' +
      '<NewProtocol>TCP</NewProtocol>' +
      '<NewInternalPort>' + localPort + '</NewInternalPort>' +
      '<NewInternalClient>' + lanIp + '</NewInternalClient>' +
      '<NewEnabled>1</NewEnabled>' +
      '<NewPortMappingDescription>BunCheckers</NewPortMappingDescription>' +
      '<NewLeaseDuration>3600</NewLeaseDuration>' +
      '</u:AddPortMapping></s:Body></s:Envelope>';

    const soapRes = await fetch(controlUrl, {
      method: "POST",
      headers: { "Content-Type": 'text/xml; charset="utf-8"', SOAPAction: `"${serviceType}#AddPortMapping"` },
      body: soap,
      signal: AbortSignal.timeout(1800),
    });
    return soapRes.ok;
  } catch {
    return false;
  }
}

function getCloudflaredAssetInfo() {
  const p = process.platform, a = os.arch();
  if (p === "win32") {
    const file = a === "ia32" ? "cloudflared-windows-386.exe" : "cloudflared-windows-amd64.exe";
    return { url: `https://github.com/cloudflare/cloudflared/releases/latest/download/${file}`, binName: "cloudflared.exe", tmpName: "cloudflared.tmp.exe", isTgz: false };
  }
  if (p === "darwin") {
    const file = a === "arm64" ? "cloudflared-darwin-arm64.tgz" : "cloudflared-darwin-amd64.tgz";
    return { url: `https://github.com/cloudflare/cloudflared/releases/latest/download/${file}`, binName: "cloudflared", tmpName: "cloudflared.tmp", isTgz: true };
  }
  let file = "cloudflared-linux-amd64";
  if (a === "arm64") file = "cloudflared-linux-arm64";
  else if (a === "arm") file = "cloudflared-linux-arm";
  else if (a === "ia32") file = "cloudflared-linux-386";
  return { url: `https://github.com/cloudflare/cloudflared/releases/latest/download/${file}`, binName: "cloudflared", tmpName: "cloudflared.tmp", isTgz: false };
}

async function verifyCloudflaredBinary(binPath) {
  try {
    if (!binPath || !fs.existsSync(binPath) || fs.statSync(binPath).size < 5 * 1024 * 1024) return false;
    const proc = Bun.spawn([binPath, "--version"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    let out = "";
    readStreamChunks(proc.stdout, (t) => { out += t; });
    readStreamChunks(proc.stderr, (t) => { out += t; });
    const exited = await Promise.race([proc.exited, new Promise((res) => setTimeout(() => { try { proc.kill(); } catch {} res(-1); }, 4000))]);
    return exited === 0 && /cloudflared version/i.test(out);
  } catch { return false; }
}

async function downloadFreshCloudflared(token) {
  const binDir = path.join(os.homedir(), ".bun-checkers", "bin");
  const info = getCloudflaredAssetInfo(), binPath = path.join(binDir, info.binName), tmpPath = path.join(binDir, info.tmpName);
  fs.mkdirSync(binDir, { recursive: true }); safeUnlink(binPath); safeUnlink(tmpPath);
  setTunnelStarting("Downloading fresh cloudflared binary...");
  const resp = await fetch(info.url, { redirect: "follow", signal: AbortSignal.timeout(20000) });
  if (!resp.ok) throw new Error(`Download failed (${resp.status})`);
  if (token !== tunnelRunToken) throw new Error("Cancelled");
  if (info.isTgz) {
    const tgzPath = path.join(binDir, "cloudflared.tgz");
    await Bun.write(tgzPath, resp);
    const code = await Bun.spawn(["tar", "-xzf", tgzPath, "-C", binDir], { stdout: "ignore", stderr: "pipe" }).exited;
    safeUnlink(tgzPath);
    if (code !== 0 || !fs.existsSync(binPath)) throw new Error("Extract failed");
    fs.chmodSync(binPath, 0o755);
  } else {
    await Bun.write(tmpPath, resp);
    if (process.platform !== "win32") fs.chmodSync(tmpPath, 0o755);
    if (!(await verifyCloudflaredBinary(tmpPath))) { safeUnlink(tmpPath); throw new Error("Integrity check failed"); }
    fs.renameSync(tmpPath, binPath);
  }
  if (!(await verifyCloudflaredBinary(binPath))) { safeUnlink(binPath); throw new Error("Health check failed"); }
  return binPath;
}

async function ensureHealthyCloudflared(token, forceReinstall = false) {
  const binDir = path.join(os.homedir(), ".bun-checkers", "bin"), info = getCloudflaredAssetInfo();
  const managedPath = path.join(binDir, info.binName);
  if (forceReinstall) { safeUnlink(managedPath); return await downloadFreshCloudflared(token); }
  if (fs.existsSync(managedPath)) {
    if (await verifyCloudflaredBinary(managedPath)) return managedPath;
    safeUnlink(managedPath); return await downloadFreshCloudflared(token);
  }
  const sysPath = Bun.which("cloudflared");
  if (sysPath && (await verifyCloudflaredBinary(sysPath))) return sysPath;
  return await downloadFreshCloudflared(token);
}

async function verifyPublicUrlReachable(url, token) {
  for (let i = 0; i < 4; i++) {
    if (token !== tunnelRunToken) return false;
    try {
      const r = await fetch(url + "/api/info", { headers: { "User-Agent": "BunCheckersHealth/1.0" }, signal: AbortSignal.timeout(2200) });
      if (r.ok) { const j = await r.json(); if (j && typeof j.port === "number") return true; }
    } catch {}
    await new Promise((res) => setTimeout(res, 800));
  }
  return false;
}

function spawnTunnelAttempt({ label, cmd, urlRegex, localPort, token, timeoutMs = 8500 }) {
  return new Promise((resolve) => {
    setTunnelStarting(`Trying ${label}...`);
    let proc;
    try { proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" }); }
    catch { return resolve({ proc: null, url: null, crashed: true, err: `Cannot start ${label}` }); }

    let settled = false, lastErr = "";
    const startedAt = Date.now();
    const timer = setTimeout(() => { if (!settled) { settled = true; try { proc.kill(); } catch {} resolve({ proc: null, url: null, crashed: false, err: lastErr || `${label} timed out` }); } }, timeoutMs);

    const onChunk = (raw) => {
      if (settled || token !== tunnelRunToken) return;
      const clean = stripAnsi(raw), m = clean.match(urlRegex);
      if (m) { settled = true; clearTimeout(timer); resolve({ proc, url: m[0], crashed: false, err: null }); return; }
      if (/ERR|failed|error|denied|refused/i.test(clean)) lastErr = clean.trim().split(/\r?\n/).pop().slice(0, 100);
    };
    readStreamChunks(proc.stdout, onChunk);
    readStreamChunks(proc.stderr, onChunk);

    proc.exited.then((code) => {
      if (!settled) { settled = true; clearTimeout(timer); resolve({ proc: null, url: null, crashed: (Date.now() - startedAt) < 2500 && code !== 0, err: lastErr || `${label} exited (${code})` }); }
      else if (tunnelProc === proc && tunnelStatus.status === "active" && !userDisabledTunnel) {
        tunnelProc = null;
        tunnelStatus = { status: "starting", url: null, provider: null, note: null, message: "Connection dropped — auto-healing...", error: null };
        broadcastTunnelStatus();
        setTimeout(() => { if (!userDisabledTunnel) startPublicTunnel(localPort, true); }, 1000);
      }
    });
  });
}

async function tryCandidate(label, cmd, urlRegex, localPort, token, timeoutMs, note = null) {
  if (token !== tunnelRunToken) return null;
  const att = await spawnTunnelAttempt({ label, cmd, urlRegex, localPort, token, timeoutMs });
  if (token !== tunnelRunToken) { if (att.proc) try { att.proc.kill(); } catch {} return null; }
  if (!att.url || !att.proc) return { ok: false, crashed: att.crashed, err: att.err };

  setTunnelStarting(`Verifying ${label} reachability...`);
  const ok = await verifyPublicUrlReachable(att.url, token);
  if (token !== tunnelRunToken) { try { att.proc.kill(); } catch {} return null; }
  if (!ok) { try { att.proc.kill(); } catch {} return { ok: false, crashed: false, err: `${label} unreachable` }; }
  return { ok: true, proc: att.proc, url: att.url, provider: label, note };
}

async function startPublicTunnel(localPort, forceRepair = false) {
  userDisabledTunnel = false;
  if (customPublicUrl && !tunnelToken) {
    tunnelStatus = { status: "active", url: customPublicUrl, provider: "Custom", note: null, message: null, error: null };
    broadcastTunnelStatus(); return;
  }
  if (!forceRepair && (tunnelStatus.status === "active" || tunnelStatus.status === "starting")) return;
  if (tunnelProc) { try { tunnelProc.kill(); } catch {} tunnelProc = null; }

  const myToken = ++tunnelRunToken;
  setTunnelStarting("Discovering public IP via Bun STUN & testing UPnP...");

  // 1. PURE-BUN STUN + UPnP DIRECT PORT CHECK (0 downloads)
  const lanList = getLanIPv4Addresses();
  const primaryLanIp = lanList[0]?.address || null;
  const [publicIp, upnpMapped] = await Promise.all([
    discoverPublicIpViaBunStun(),
    tryBunUpnpPortMap(localPort, primaryLanIp),
  ]);
  if (myToken !== tunnelRunToken) return;

  if (publicIp) {
    const directUrl = `http://${publicIp}:${localPort}`;
    if (upnpMapped || !forceRepair) {
      setTunnelStarting(`Testing direct connection (${directUrl})...`);
      const directOk = await verifyPublicUrlReachable(directUrl, myToken);
      if (myToken !== tunnelRunToken) return;
      if (directOk) {
        tunnelStatus = { status: "active", url: directUrl, provider: upnpMapped ? "Bun Direct (UPnP)" : "Bun Direct", note: "Direct P2P host connection (lowest latency, zero middleman!)", message: null, error: null };
        console.log(`  🌍 Online (${tunnelStatus.provider}): ${directUrl}`);
        broadcastTunnelStatus();
        return;
      }
    }
  }

  let lastError = "";

  // 2. CLOUDFLARE (Named Token or Quick Tunnel with binary repair)
  let cfBin = null;
  try { cfBin = await ensureHealthyCloudflared(myToken, forceRepair); }
  catch (err) { lastError = err?.message || "cloudflared unavailable"; }
  if (myToken !== tunnelRunToken) return;

  if (cfBin && tunnelToken) {
    try {
      const proc = Bun.spawn([cfBin, "tunnel", "--no-autoupdate", "run", "--token", tunnelToken], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      tunnelProc = proc;
      if (customPublicUrl && await verifyPublicUrlReachable(customPublicUrl, myToken)) {
        tunnelStatus = { status: "active", url: customPublicUrl, provider: "Cloudflare Permanent", note: null, message: null, error: null };
        console.log(`  🌍 Online (Permanent): ${customPublicUrl}`);
        broadcastTunnelStatus(); return;
      }
    } catch {}
  }

  if (cfBin && !tunnelToken) {
    const cfStrategies = [
      { label: "Cloudflare HTTP/2", args: [cfBin, "tunnel", "--no-autoupdate", "--edge-ip-version", "4", "--protocol", "http2", "--url", `http://127.0.0.1:${localPort}`] },
      { label: "Cloudflare QUIC", args: [cfBin, "tunnel", "--no-autoupdate", "--edge-ip-version", "4", "--protocol", "quic", "--url", `http://127.0.0.1:${localPort}`] },
    ];
    let quickCrashed = false;
    for (const s of cfStrategies) {
      const res = await tryCandidate(s.label, s.args, /https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/, localPort, myToken, 8000);
      if (!res || myToken !== tunnelRunToken) return;
      if (res.ok) { tunnelProc = res.proc; tunnelStatus = { status: "active", url: res.url, provider: s.label, note: null, message: null, error: null }; console.log(`  🌍 Online (${s.label}): ${res.url}`); broadcastTunnelStatus(); return; }
      if (res.crashed) quickCrashed = true;
      lastError = res.err || lastError;
    }
    if (quickCrashed && !forceRepair) {
      try {
        cfBin = await ensureHealthyCloudflared(myToken, true);
        const retry = await tryCandidate("Cloudflare (Repaired)", [cfBin, "tunnel", "--no-autoupdate", "--edge-ip-version", "4", "--protocol", "http2", "--url", `http://127.0.0.1:${localPort}`], /https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/, localPort, myToken, 8000);
        if (retry && retry.ok && myToken === tunnelRunToken) { tunnelProc = retry.proc; tunnelStatus = { status: "active", url: retry.url, provider: retry.provider, note: null, message: null, error: null }; console.log(`  🌍 Online (${retry.provider}): ${retry.url}`); broadcastTunnelStatus(); return; }
      } catch (e) { lastError = e?.message || lastError; }
    }
  }

  // 3. BUILT-IN BUN `bunx` TUNNEL (Localtunnel — zero external .exe!)
  const bunBin = process.execPath || Bun.which("bun");
  const bunxBin = Bun.which("bunx");
  const ltCmd = bunxBin ? [bunxBin, "--yes", "localtunnel", "--port", String(localPort)] : bunBin ? [bunBin, "x", "--yes", "localtunnel", "--port", String(localPort)] : null;
  if (ltCmd && myToken === tunnelRunToken) {
    const ltNote = publicIp ? `If visitor is asked for Tunnel Password, enter: ${publicIp}` : null;
    const ltRes = await tryCandidate("BunX Localtunnel", ltCmd, /https:\/\/[a-zA-Z0-9-]+\.loca\.lt/, localPort, myToken, 12000, ltNote);
    if (!ltRes || myToken !== tunnelRunToken) return;
    if (ltRes.ok) {
      tunnelProc = ltRes.proc;
      tunnelStatus = { status: "active", url: ltRes.url, provider: ltRes.provider, note: ltRes.note, message: null, error: null };
      console.log(`  🌍 Online (BunX Localtunnel): ${ltRes.url}${ltNote ? " | " + ltNote : ""}`);
      broadcastTunnelStatus();
      return;
    }
    lastError = ltRes.err || lastError;
  }

  // 4. BUILT-IN OS `ssh` FALLBACKS (Serveo & Pinggy)
  const sshBin = Bun.which("ssh");
  if (sshBin && myToken === tunnelRunToken) {
    const nullHosts = process.platform === "win32" ? "NUL" : "/dev/null";
    const opts = ["-n", "-T", "-o", "StrictHostKeyChecking=no", "-o", `UserKnownHostsFile=${nullHosts}`, "-o", "BatchMode=yes", "-o", "ConnectTimeout=7", "-o", "ServerAliveInterval=25", "-o", "ExitOnForwardFailure=yes"];
    const fallbacks = [
      { label: "Serveo (443)", args: [sshBin, ...opts, "-p", "443", "-R", `80:127.0.0.1:${localPort}`, "serveo.net"], regex: /https:\/\/[a-zA-Z0-9-]+\.(?:serveo\.net|serveousercontent\.com)/ },
      { label: "Pinggy (443)", args: [sshBin, ...opts, "-p", "443", "-R", `0:127.0.0.1:${localPort}`, "free.pinggy.io"], regex: /https:\/\/[a-zA-Z0-9.-]+\.(?:pinggy(?:-free)?\.link|pinggy\.online)/ },
      { label: "Serveo (22)", args: [sshBin, ...opts, "-R", `80:127.0.0.1:${localPort}`, "serveo.net"], regex: /https:\/\/[a-zA-Z0-9-]+\.(?:serveo\.net|serveousercontent\.com)/ },
    ];
    for (const fb of fallbacks) {
      const res = await tryCandidate(fb.label, fb.args, fb.regex, localPort, myToken, 8000);
      if (!res || myToken !== tunnelRunToken) return;
      if (res.ok) { tunnelProc = res.proc; tunnelStatus = { status: "active", url: res.url, provider: fb.label, note: null, message: null, error: null }; console.log(`  🌍 Online Fallback (${fb.label}): ${res.url}`); broadcastTunnelStatus(); return; }
      lastError = res.err || lastError;
    }
  }

  if (myToken !== tunnelRunToken) return;
  tunnelStatus = { status: "error", url: null, provider: null, note: null, message: null, error: lastError || "All online checks failed" };
  console.log(`  ⚠ All online checks failed: ${tunnelStatus.error}`);
  broadcastTunnelStatus();
}

// ============================================================================
// ROOM & CHECKERS GAME MANAGER
// ============================================================================
const rooms = new Map();
const clients = new Map();

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? generateRoomCode() : code;
}
function generateFourDigitPin() { return String(crypto.randomInt(0, 10000)).padStart(4, "0"); }
function send(ws, payload) { try { if (ws.readyState === 1) ws.send(JSON.stringify(payload)); } catch {} }

function getRoomPublicSummary(room) {
  const openSlot = !room.players.r.clientId ? "Red" : !room.players.b.clientId ? "Black" : null;
  return { roomId: room.id, hostName: room.hostName, openColor: openSlot, variant: room.state.variant, timeControl: room.timeControl, increment: room.increment, status: room.status };
}
function broadcastRoomsList() {
  const list = [];
  for (const r of rooms.values()) if (r.mode === "lan" && !r.isPrivate && (r.status === "waiting" || r.status === "playing")) list.push(getRoomPublicSummary(r));
  const payload = JSON.stringify({ type: "rooms_list", rooms: list });
  for (const [ws, info] of clients.entries()) if (!info.roomId && ws.readyState === 1) ws.send(payload);
}
function getClientColorInRoom(room, clientId) {
  if (room.mode === "local" && room.players.r.clientId === clientId) return "both";
  if (room.players.r.clientId === clientId) return "r";
  if (room.players.b.clientId === clientId) return "b";
  return "spectator";
}

function buildGameStatePayload(room, clientId) {
  const now = Date.now();
  let rRemainingMs = room.clocks.r, bRemainingMs = room.clocks.b;
  if (room.timeControl > 0 && room.status === "playing" && room.clocks.lastTick !== null) {
    const elapsed = now - room.clocks.lastTick;
    if (room.state.turn === "r") rRemainingMs = Math.max(0, rRemainingMs - elapsed);
    else bRemainingMs = Math.max(0, bRemainingMs - elapsed);
  }
  return {
    type: "game_state",
    roomId: room.id,
    mode: room.mode,
    difficulty: room.difficulty,
    localAutoFlip: !!room.localAutoFlip,
    status: room.status,
    result: room.result,
    winner: room.winner,
    reason: room.reason,
    state: room.state,
    yourColor: getClientColorInRoom(room, clientId),
    hostPin: room.mode === "lan" && room.hostClientId === clientId ? room.pin : null,
    players: {
      r: { name: room.players.r.name, connected: room.players.r.isAI || room.players.r.sockets.size > 0, isAI: !!room.players.r.isAI },
      b: { name: room.players.b.name, connected: room.players.b.isAI || room.players.b.sockets.size > 0, isAI: !!room.players.b.isAI },
    },
    clocks: { enabled: room.timeControl > 0, rRemainingMs, bRemainingMs, increment: room.increment },
    drawOfferBy: room.drawOfferBy,
    rematchVotes: Array.from(room.rematchVotes),
    canUndo: room.mode !== "lan" && room.snapshots.length > 0 && room.status === "playing",
    lastMove: room.state.history.length > 0 ? room.state.history[room.state.history.length - 1] : null,
  };
}

function broadcastRoomState(room) {
  for (const [ws, info] of clients.entries()) if (info.roomId === room.id) send(ws, buildGameStatePayload(room, info.clientId));
}
function broadcastRoomChat(room, msg) {
  const payload = JSON.stringify({ type: "chat", ...msg });
  for (const [ws, info] of clients.entries()) if (info.roomId === room.id && ws.readyState === 1) ws.send(payload);
}

function createRoom({ hostClientId, hostName, mode, colorPref, difficulty, variant, forcedCapture, menCaptureBack, timeControl, increment, localAutoFlip, isPrivate }) {
  const id = generateRoomCode(), tcMs = (timeControl || 0) * 1000;
  const state = Checkers.createInitialState({ variant, forcedCapture, menCaptureBack });

  const room = {
    id, mode, pin: mode === "lan" ? generateFourDigitPin() : null,
    hostClientId, hostName: hostName || "Player 1",
    authorizedClients: new Set([hostClientId]), pinAttempts: new Map(), isPrivate: !!isPrivate,
    difficulty: difficulty || "medium", localAutoFlip: !!localAutoFlip,
    timeControl: timeControl || 0, increment: increment || 0,
    status: mode === "lan" ? "waiting" : "playing",
    result: null, winner: null, reason: null, state, snapshots: [],
    players: { r: { clientId: null, name: "Waiting...", sockets: new Set(), isAI: false }, b: { clientId: null, name: "Waiting...", sockets: new Set(), isAI: false } },
    clocks: { r: tcMs, b: tcMs, lastTick: null },
    drawOfferBy: null, rematchVotes: new Set(), aiTimer: null,
  };

  if (mode === "local") {
    room.players.r = { clientId: hostClientId, name: "Red", sockets: new Set(), isAI: false };
    room.players.b = { clientId: hostClientId, name: "Black", sockets: new Set(), isAI: false };
  } else {
    let humanColor = colorPref;
    if (humanColor !== "r" && humanColor !== "b") humanColor = Math.random() < 0.5 ? "r" : "b";
    const opp = humanColor === "r" ? "b" : "r";
    room.players[humanColor] = { clientId: hostClientId, name: hostName || "Player 1", sockets: new Set(), isAI: false };
    if (mode === "ai") {
      const label = room.difficulty === "easy" ? "Easy" : room.difficulty === "hard" ? "Hard" : "Medium";
      room.players[opp] = { clientId: "AI", name: `Computer (${label})`, sockets: new Set(), isAI: true };
    }
  }

  rooms.set(id, room);
  return room;
}

function attachSocketToRoom(ws, info, room) {
  detachSocketFromRoom(ws, info);
  info.roomId = room.id;
  const color = getClientColorInRoom(room, info.clientId);
  if (color === "both") { room.players.r.sockets.add(ws); room.players.b.sockets.add(ws); }
  else if (color === "r" || color === "b") room.players[color].sockets.add(ws);
  else if (room.mode === "lan" && room.status === "waiting") {
    const openColor = !room.players.r.clientId ? "r" : !room.players.b.clientId ? "b" : null;
    if (openColor) {
      room.players[openColor].clientId = info.clientId;
      room.players[openColor].name = info.name || "Remote Player";
      room.players[openColor].sockets.add(ws);
      room.status = "playing";
    }
  }
  broadcastRoomState(room); broadcastRoomsList();
}

function detachSocketFromRoom(ws, info) {
  if (!info.roomId) return;
  const room = rooms.get(info.roomId); info.roomId = null;
  if (!room) return;
  room.players.r.sockets.delete(ws); room.players.b.sockets.delete(ws);
  const rAlive = room.players.r.sockets.size > 0, bAlive = room.players.b.sockets.size > 0;
  let anySpec = false; for (const o of clients.values()) if (o.roomId === room.id) { anySpec = true; break; }
  if (!rAlive && !bAlive && !anySpec) { if (room.aiTimer) clearTimeout(room.aiTimer); rooms.delete(room.id); }
  else broadcastRoomState(room);
  broadcastRoomsList();
}

function scheduleAIMoveIfNeeded(room) {
  if (room.mode !== "ai" || room.status !== "playing") return;
  if (!room.players[room.state.turn].isAI) return;
  if (room.aiTimer) clearTimeout(room.aiTimer);
  const delay = room.state.mustJumpFrom !== null ? 320 : 220;
  room.aiTimer = setTimeout(() => {
    room.aiTimer = null;
    if (!rooms.has(room.id) || room.status !== "playing" || !room.players[room.state.turn].isAI) return;
    const aiMove = Checkers.chooseAIMove(room.state, room.difficulty);
    if (aiMove) applyValidatedMove(room, aiMove.from, aiMove.to);
  }, delay);
}

function applyValidatedMove(room, from, to) {
  const now = Date.now(), moverColor = room.state.turn;
  if (room.timeControl > 0 && room.clocks.lastTick !== null) {
    room.clocks[moverColor] = Math.max(0, room.clocks[moverColor] - (now - room.clocks.lastTick));
    if (room.clocks[moverColor] <= 0) {
      room.status = "finished"; room.result = "timeout"; room.winner = moverColor === "r" ? "b" : "r";
      room.reason = `${moverColor === "r" ? "Red" : "Black"} ran out of time`;
      broadcastRoomState(room); return true;
    }
  }

  const prevSnap = (room.mode !== "lan" && !room.players[moverColor]?.isAI) ? Checkers.cloneState(room.state, true) : null;
  const res = Checkers.makeMove(room.state, from, to);
  if (!res) return false;

  if (prevSnap) { room.snapshots.push(prevSnap); if (room.snapshots.length > 30) room.snapshots.shift(); }
  if (room.timeControl > 0) {
    if (res.state.turn !== moverColor) room.clocks[moverColor] += room.increment * 1000;
    room.clocks.lastTick = now;
  }

  room.state = res.state;
  room.drawOfferBy = null;
  const st = Checkers.getGameStatus(room.state);
  if (st.over) { room.status = "finished"; room.result = st.result; room.winner = st.winner; room.reason = st.result; room.clocks.lastTick = null; }
  broadcastRoomState(room);
  if (!st.over) scheduleAIMoveIfNeeded(room);
  return true;
}

function resetRoomForRematch(room) {
  if (room.aiTimer) clearTimeout(room.aiTimer);
  room.state = Checkers.createInitialState({ variant: room.state.variant, forcedCapture: room.state.forcedCapture, menCaptureBack: room.state.menCaptureBack, flyingKings: room.state.flyingKings });
  room.snapshots = []; room.status = "playing"; room.result = null; room.winner = null; room.reason = null; room.drawOfferBy = null; room.rematchVotes.clear();
  room.clocks = { r: room.timeControl * 1000, b: room.timeControl * 1000, lastTick: null };
  if (room.mode !== "local") { const oldR = room.players.r; room.players.r = room.players.b; room.players.b = oldR; }
  broadcastRoomState(room); scheduleAIMoveIfNeeded(room);
}

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (room.timeControl > 0 && room.status === "playing" && room.clocks.lastTick !== null) {
      const turn = room.state.turn;
      if (room.clocks[turn] - (now - room.clocks.lastTick) <= 0) {
        room.clocks[turn] = 0; room.clocks.lastTick = null; room.status = "finished"; room.result = "timeout";
        room.winner = turn === "r" ? "b" : "r"; room.reason = `${turn === "r" ? "Red" : "Black"} ran out of time`;
        broadcastRoomState(room);
      }
    }
  }
}, 500);

function startBunServer(portToTry) {
  return Bun.serve({
    hostname: "0.0.0.0",
    port: portToTry,
    fetch(req, serverInstance) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") { if (serverInstance.upgrade(req)) return undefined; return new Response("WS failed", { status: 400 }); }
      if (url.pathname === "/api/info") {
        return Response.json({ port: serverInstance.port, lanEntries: getLanIPv4Addresses().map((x) => ({ iface: x.iface, url: `http://${x.address}:${serverInstance.port}` })), tunnel: tunnelStatus, rooms: rooms.size });
      }
      if (url.pathname === "/" || url.pathname === "/index.html") return new Response(HTML_PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      return new Response("Not Found", { status: 404 });
    },
    websocket: {
      perMessageDeflate: true,
      idleTimeout: 0,
      sendPings: false,
      open(ws) { clients.set(ws, { clientId: crypto.randomUUID(), name: "Player", roomId: null }); },
      message(ws, raw) {
        let msg; try { msg = JSON.parse(typeof raw === "string" ? raw : raw.toString()); } catch { return; }
        const info = clients.get(ws); if (!info) return;

        if (msg.type === "ping") { send(ws, { type: "pong", ts: msg.ts }); return; }

        if (msg.type === "hello") {
          if (typeof msg.clientId === "string" && msg.clientId.length >= 8) info.clientId = msg.clientId;
          if (typeof msg.name === "string" && msg.name.trim()) info.name = msg.name.trim().slice(0, 20);
          send(ws, { type: "welcome", clientId: info.clientId, lanEntries: getLanIPv4Addresses().map((x) => ({ iface: x.iface, url: `http://${x.address}:${server.port}` })), tunnel: tunnelStatus, port: server.port });
          broadcastRoomsList(); return;
        }
        if (msg.type === "start_tunnel") { startPublicTunnel(server.port, false); return; }
        if (msg.type === "repair_tunnel") { startPublicTunnel(server.port, true); return; }
        if (msg.type === "stop_tunnel") { stopPublicTunnel(); return; }
        if (msg.type === "set_custom_url") { const u = typeof msg.url === "string" ? msg.url.trim().replace(/\/+$/, "") : ""; customPublicUrl = u || null; stopPublicTunnel(); return; }

        if (msg.type === "create_game") {
          if (typeof msg.name === "string" && msg.name.trim()) info.name = msg.name.trim().slice(0, 20);
          const mode = msg.mode === "lan" ? "lan" : msg.mode === "local" ? "local" : "ai";
          const room = createRoom({
            hostClientId: info.clientId, hostName: info.name, mode, colorPref: msg.color || "random",
            difficulty: msg.difficulty || "medium", variant: msg.variant || "classic",
            forcedCapture: msg.forcedCapture !== false, menCaptureBack: !!msg.menCaptureBack,
            timeControl: Number(msg.timeControl) || 0, increment: Number(msg.increment) || 0,
            localAutoFlip: !!msg.localAutoFlip, isPrivate: !!msg.isPrivate,
          });
          attachSocketToRoom(ws, info, room); scheduleAIMoveIfNeeded(room); return;
        }

        if (msg.type === "join_room") {
          if (typeof msg.name === "string" && msg.name.trim()) info.name = msg.name.trim().slice(0, 20);
          const code = String(msg.roomId || "").trim().toUpperCase(), room = rooms.get(code);
          if (!room) { send(ws, { type: "error", message: `Party "${code}" not found.` }); return; }

          if (room.mode === "lan" && !room.authorizedClients.has(info.clientId)) {
            const now = Date.now(), tracker = room.pinAttempts.get(info.clientId) || { count: 0, lockedUntil: 0 };
            if (tracker.lockedUntil > now) { send(ws, { type: "pin_error", roomId: room.id, hostName: room.hostName, message: `Wait ${Math.ceil((tracker.lockedUntil - now) / 1000)}s.` }); return; }
            const enteredPin = typeof msg.pin === "string" ? msg.pin.trim() : "";
            if (!enteredPin) { send(ws, { type: "pin_required", roomId: room.id, hostName: room.hostName }); return; }
            if (enteredPin !== room.pin) {
              tracker.count += 1; if (tracker.count >= 5) { tracker.lockedUntil = now + 15000; tracker.count = 0; }
              room.pinAttempts.set(info.clientId, tracker);
              send(ws, { type: "pin_error", roomId: room.id, hostName: room.hostName, message: tracker.lockedUntil > now ? "Too many attempts. Wait 15s." : "Incorrect 4-digit PIN." });
              return;
            }
            room.pinAttempts.delete(info.clientId); room.authorizedClients.add(info.clientId);
          }

          const existing = getClientColorInRoom(room, info.clientId);
          if (existing === "r" || existing === "b") room.players[existing].name = info.name;
          attachSocketToRoom(ws, info, room); return;
        }

        if (msg.type === "leave_room") { detachSocketFromRoom(ws, info); return; }

        const room = info.roomId ? rooms.get(info.roomId) : null; if (!room) return;
        const myColor = getClientColorInRoom(room, info.clientId);

        if (msg.type === "claim_seat") {
          if (room.mode !== "lan" || myColor !== "spectator" || !room.authorizedClients.has(info.clientId)) return;
          if (typeof msg.name === "string" && msg.name.trim()) info.name = msg.name.trim().slice(0, 20);
          const seat = room.players.r.sockets.size === 0 ? "r" : room.players.b.sockets.size === 0 ? "b" : null;
          if (seat) { room.players[seat].clientId = info.clientId; room.players[seat].name = info.name; room.players[seat].sockets.add(ws); broadcastRoomState(room); }
          return;
        }
        if (msg.type === "move") {
          if (room.status !== "playing") return;
          if (myColor !== "both" && myColor !== room.state.turn) return;
          applyValidatedMove(room, Number(msg.from), Number(msg.to)); return;
        }
        if (msg.type === "undo") {
          if (room.mode === "lan" || room.status !== "playing" || room.snapshots.length === 0) return;
          if (room.aiTimer) clearTimeout(room.aiTimer);
          room.state = room.snapshots.pop(); broadcastRoomState(room); return;
        }
        if (msg.type === "resign") {
          if (room.status !== "playing" || myColor === "spectator") return;
          if (room.aiTimer) clearTimeout(room.aiTimer);
          const loser = myColor === "both" ? room.state.turn : myColor;
          room.status = "finished"; room.result = "resignation"; room.winner = loser === "r" ? "b" : "r";
          room.reason = `${loser === "r" ? "Red" : "Black"} resigned`; room.clocks.lastTick = null;
          broadcastRoomState(room); return;
        }
        if (msg.type === "offer_draw") { if (room.mode === "lan" && room.status === "playing" && (myColor === "r" || myColor === "b")) { room.drawOfferBy = myColor; broadcastRoomState(room); } return; }
        if (msg.type === "respond_draw") {
          if (room.mode !== "lan" || room.status !== "playing" || !room.drawOfferBy || room.drawOfferBy === myColor || myColor === "spectator") return;
          if (msg.accept) { room.status = "finished"; room.result = "agreement"; room.winner = "draw"; room.reason = "Draw by mutual agreement"; room.clocks.lastTick = null; }
          room.drawOfferBy = null; broadcastRoomState(room); return;
        }
        if (msg.type === "request_rematch") {
          if (room.status !== "finished" || myColor === "spectator") return;
          if (room.mode !== "lan") { resetRoomForRematch(room); return; }
          room.rematchVotes.add(myColor);
          if (room.rematchVotes.has("r") && room.rematchVotes.has("b")) resetRoomForRematch(room); else broadcastRoomState(room);
          return;
        }
        if (msg.type === "chat") {
          if (typeof msg.text !== "string") return;
          const clean = msg.text.trim().slice(0, 200); if (!clean) return;
          broadcastRoomChat(room, { sender: info.name, text: clean, ts: Date.now() });
        }
      },
      close(ws) { const info = clients.get(ws); if (info) { detachSocketFromRoom(ws, info); clients.delete(ws); } },
    },
  });
}

let server = null;
const maxAttempts = explicitPort ? 1 : 10;
for (let attempt = 0; attempt < maxAttempts; attempt++) {
  try { server = startBunServer(preferredPort + attempt); break; }
  catch (err) { if (attempt === maxAttempts - 1) throw err; }
}

const cleanupAndExit = () => { if (tunnelProc) { try { tunnelProc.kill(); } catch {} } process.exit(0); };
process.on("SIGINT", cleanupAndExit);
process.on("SIGTERM", cleanupAndExit);

const localUrl = `http://localhost:${server.port}`;
const lanIps = getLanIPv4Addresses();

console.log("\n======================================================");
console.log("  🔴  Bun Checkers Server Running (made by aliplayz24-arch)");
console.log("======================================================");
console.log(`  OS       : ${process.platform} (${os.arch()})`);
console.log(`  Local    : ${localUrl}`);
if (lanIps.length > 0) for (const item of lanIps) console.log(`  LAN (${item.iface}): http://${item.address}:${server.port}`);
if (customPublicUrl) console.log(`  🌍 Online : ${customPublicUrl}`);
console.log("======================================================\n");

if (shouldOpen) openBrowserCrossPlatform(localUrl);
if (!lanOnly && (!customPublicUrl || tunnelToken)) startPublicTunnel(server.port, false);


