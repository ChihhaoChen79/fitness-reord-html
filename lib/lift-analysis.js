/* lift-analysis.js — 深蹲／硬舉動作分析核心（純函式，無相依套件）
 *
 * 從 Python 原型（lift-analyzer/prototype 的 angles.py、reps.py）逐行移植。
 * 用 test/golden.test.js 和 Python 版的輸出比對，兩邊結果必須一致。
 *
 * 瀏覽器：<script src="lib/lift-analysis.js"></script> → window.LiftAnalysis
 * Node：  const LA = require('./lib/lift-analysis.js')
 *
 * 輸入格式和 Python 的 landmarks.json 相同：
 *   { fps, width, height, n_frames,
 *     frames: [ null | { image: [[x,y,z]×33] (像素), visibility: [33], world: [[x,y,z]×33] (公尺) } ] }
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LiftAnalysis = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const N_LM = 33;
  const SIDE_IDX = {
    left: { shoulder: 11, hip: 23, knee: 25, ankle: 27, foot: 31 },
    right: { shoulder: 12, hip: 24, knee: 26, ankle: 28, foot: 32 },
  };
  const SKELETON_CHAIN = ['shoulder', 'hip', 'knee', 'ankle', 'foot'];

  const DEFAULT_CONFIG = {
    angles: {
      visibility_min: 0.5, max_gap_s: 0.5, side: 'auto', use_3d: false, filter: 'one_euro',
      one_euro: { min_cutoff: 1.0, beta: 0.05, d_cutoff: 1.0 },
      savgol: { window_s: 0.25, polyorder: 2 },
    },
    reps: {
      squat: { signal: 'knee', down_threshold: 100, up_threshold: 155, min_rep_s: 0.6, max_rep_s: 12.0 },
      deadlift: { signal: 'hip', down_threshold: 110, up_threshold: 160, min_rep_s: 0.6, max_rep_s: 12.0 },
      stall: { velocity_max: 20, min_duration_s: 0.15, ignore_edge_s: 0.10 },
    },
  };
  const OBLIQUE_VIS_DIFF = 0.08;
  const PLATEAU_BAND = 3.0;

  // 和 Python round() 一致的銀行家捨入（4.5 → 4、5.5 → 6），確保幀數換算兩邊相同
  function pyRound(x) {
    const f = Math.floor(x), d = x - f;
    if (Math.abs(d - 0.5) < 1e-9) return f % 2 === 0 ? f : f + 1;
    return Math.round(x);
  }

  /* ---------------- 幾何 ---------------- */
  // 三點夾角（度），b 為頂點；任一座標 NaN → NaN
  function angle3(a, b, c) {
    let dot = 0, n1 = 0, n2 = 0;
    for (let k = 0; k < a.length; k++) {
      const v1 = a[k] - b[k], v2 = c[k] - b[k];
      dot += v1 * v2; n1 += v1 * v1; n2 += v2 * v2;
    }
    const n = Math.sqrt(n1) * Math.sqrt(n2);
    if (!(n > 0)) return NaN;
    const cos = Math.min(1, Math.max(-1, dot / n));
    return (Math.acos(cos) * 180) / Math.PI;
  }

  // 線段和水平面的夾角（度）：0 = 水平，90 = 垂直
  function incline(top, bottom, verticalAxis = 1) {
    let horiz = 0, vert = 0;
    for (let k = 0; k < top.length; k++) {
      const d = top[k] - bottom[k];
      if (k === verticalAxis) vert = Math.abs(d);
      else horiz += d * d;
    }
    if (Number.isNaN(vert) || Number.isNaN(horiz)) return NaN;
    return (Math.atan2(vert, Math.sqrt(horiz)) * 180) / Math.PI;
  }

  /* ---------------- 序列工具（series = Float64Array，NaN = 缺值） ---------------- */
  function runs(mask) { // 連續 true 的 [start, end)
    const out = [];
    let s = -1;
    for (let i = 0; i <= mask.length; i++) {
      const on = i < mask.length && mask[i];
      if (on && s < 0) s = i;
      else if (!on && s >= 0) { out.push([s, i]); s = -1; }
    }
    return out;
  }

  // 只補長度 ≤ maxGap 的內部缺口，頭尾不外插
  function interpGaps(x, maxGap) {
    const y = Float64Array.from(x);
    const bad = Array.from(y, (v) => Number.isNaN(v));
    if (bad.every(Boolean) || !bad.some(Boolean)) return y;
    for (const [s, e] of runs(bad)) {
      if (s > 0 && e < y.length && e - s <= maxGap) {
        const a = y[s - 1], b = y[e];
        for (let i = s; i < e; i++) y[i] = a + ((b - a) * (i - s + 1)) / (e - s + 1);
      }
    }
    return y;
  }

  // One-Euro filter（Casiez 2012）；遇 NaN 重置
  function oneEuro(x, fps, minCutoff, beta, dCutoff) {
    const dt = 1 / fps;
    const alpha = (cut) => 1 / (1 + 1 / (2 * Math.PI * cut) / dt);
    const aD = alpha(dCutoff);
    const out = new Float64Array(x.length).fill(NaN);
    let xPrev = NaN, dxPrev = 0;
    for (let i = 0; i < x.length; i++) {
      const xi = x[i];
      const fresh = Number.isNaN(xPrev);
      const dx = fresh ? 0 : (xi - xPrev) / dt;
      let dxHat = aD * dx + (1 - aD) * dxPrev;
      const a = alpha(minCutoff + beta * Math.abs(dxHat));
      let xh = fresh ? xi : a * xi + (1 - a) * xPrev;
      if (Number.isNaN(xi)) { xh = NaN; dxHat = 0; }
      out[i] = xh; xPrev = xh; dxPrev = dxHat;
    }
    return out;
  }

  // Savitzky-Golay 權重：對 window 個點擬合 poly 次多項式，回傳每個位置 k 的取值／一階導數權重
  const sgCache = new Map();
  function sgWeights(w, poly) {
    const key = w + ',' + poly;
    if (sgCache.has(key)) return sgCache.get(key);
    const m = poly + 1;
    const off = (w - 1) / 2;                       // 以視窗中心為原點，數值較穩
    const A = []; for (let i = 0; i < w; i++) { const r = []; for (let j = 0; j < m; j++) r.push(Math.pow(i - off, j)); A.push(r); }
    const AtA = []; for (let r = 0; r < m; r++) { AtA.push([]); for (let c = 0; c < m; c++) { let s = 0; for (let i = 0; i < w; i++) s += A[i][r] * A[i][c]; AtA[r].push(s); } }
    const inv = invert(AtA);
    const P = []; for (let r = 0; r < m; r++) { P.push([]); for (let i = 0; i < w; i++) { let s = 0; for (let c = 0; c < m; c++) s += inv[r][c] * A[i][c]; P[r].push(s); } }
    const val = [], der = [];
    for (let k = 0; k < w; k++) {
      const u = k - off;
      const wv = new Float64Array(w), wd = new Float64Array(w);
      for (let i = 0; i < w; i++) {
        let sv = 0, sd = 0;
        for (let j = 0; j < m; j++) { sv += P[j][i] * Math.pow(u, j); if (j > 0) sd += j * P[j][i] * Math.pow(u, j - 1); }
        wv[i] = sv; wd[i] = sd;
      }
      val.push(wv); der.push(wd);
    }
    const res = { val, der };
    sgCache.set(key, res);
    return res;
  }
  function invert(M) {
    const n = M.length, A = M.map((r, i) => [...r, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
    for (let c = 0; c < n; c++) {
      let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      [A[c], A[p]] = [A[p], A[c]];
      const d = A[c][c]; for (let j = 0; j < 2 * n; j++) A[c][j] /= d;
      for (let r = 0; r < n; r++) if (r !== c) { const f = A[r][c]; for (let j = 0; j < 2 * n; j++) A[r][j] -= f * A[c][j]; }
    }
    return A.map((r) => r.slice(n));
  }
  // 等同 scipy.signal.savgol_filter(mode='interp')；deriv=1 時回傳每樣本的導數
  function savgol(x, w, poly, deriv = 0) {
    const n = x.length, h = (w - 1) >> 1;
    const W = sgWeights(w, poly);
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const s = Math.min(Math.max(i - h, 0), n - w);
      const wt = (deriv ? W.der : W.val)[i - s];
      let acc = 0; for (let k = 0; k < w; k++) acc += wt[k] * x[s + k];
      out[i] = acc;
    }
    return out;
  }
  function savgolNan(x, window, poly) {
    const y = Float64Array.from(x);
    const good = Array.from(y, (v) => !Number.isNaN(v));
    for (const [s, e] of runs(good)) {
      let w = Math.min(window, e - s);
      if (w % 2 === 0) w -= 1;
      if (w > poly + 1) y.set(savgol(y.subarray(s, e), w, poly), s);
    }
    return y;
  }

  /* ---------------- 關節點序列 ---------------- */
  // 把 JSON 轉成 { img, world: Float64Array[33*3] 欄位序列, vis: Float64Array[33] }
  function toColumns(seq) {
    const n = seq.frames.length;
    const mk = () => Array.from({ length: N_LM * 3 }, () => new Float64Array(n).fill(NaN));
    const img = mk(), world = mk();
    const vis = Array.from({ length: N_LM }, () => new Float64Array(n).fill(NaN));
    seq.frames.forEach((f, i) => {
      if (!f) return;
      for (let j = 0; j < N_LM; j++) {
        vis[j][i] = f.visibility[j];
        for (let d = 0; d < 3; d++) { img[j * 3 + d][i] = f.image[j][d]; world[j * 3 + d][i] = f.world[j][d]; }
      }
    });
    return { n, img, world, vis };
  }

  function nanmean(arrs) {
    let s = 0, c = 0;
    for (const a of arrs) for (const v of a) if (!Number.isNaN(v)) { s += v; c++; }
    return c ? s / c : NaN;
  }

  function chooseSide(cols) {
    const score = (side) => {
      const m = nanmean(Object.values(SIDE_IDX[side]).map((j) => cols.vis[j]));
      return Number.isNaN(m) ? 0 : m;
    };
    const l = score('left'), r = score('right');
    return { side: l >= r ? 'left' : 'right', visDiff: Math.abs(l - r) };
  }

  function cleanLandmarks(seq, cols, cfg) {
    const maxGap = pyRound(cfg.max_gap_s * seq.fps);
    const img = cols.img.map((c) => Float64Array.from(c));
    const world = cols.world.map((c) => Float64Array.from(c));
    for (let j = 0; j < N_LM; j++) {
      const v = cols.vis[j];
      for (let i = 0; i < cols.n; i++) {
        if (!(v[i] >= cfg.visibility_min)) for (let d = 0; d < 3; d++) { img[j * 3 + d][i] = NaN; world[j * 3 + d][i] = NaN; }
      }
    }
    let I = img.map((c) => interpGaps(c, maxGap));
    let Wd = world.map((c) => interpGaps(c, maxGap));
    if (cfg.filter === 'one_euro') {
      const oe = cfg.one_euro, scale = seq.width / 1000;
      I = I.map((c) => oneEuro(c, seq.fps, oe.min_cutoff, oe.beta / scale, oe.d_cutoff));
      Wd = Wd.map((c) => oneEuro(c, seq.fps, oe.min_cutoff, oe.beta * 500, oe.d_cutoff));
    } else if (cfg.filter === 'savgol') {
      const sg = cfg.savgol;
      const win = Math.max(5, pyRound(sg.window_s * seq.fps) | 1);
      I = I.map((c) => savgolNan(c, win, sg.polyorder));
      Wd = Wd.map((c) => savgolNan(c, win, sg.polyorder));
    }
    return { img: I, world: Wd };
  }

  function jointAngles(cols, n, side, dims) {
    const s = SIDE_IDX[side];
    const P = (k, i) => { const j = s[k], p = []; for (let d = 0; d < dims; d++) p.push(cols[j * 3 + d][i]); return p; };
    const out = { hip: new Float64Array(n), knee: new Float64Array(n), ankle: new Float64Array(n), back: new Float64Array(n) };
    for (let i = 0; i < n; i++) {
      out.hip[i] = angle3(P('shoulder', i), P('hip', i), P('knee', i));
      out.knee[i] = angle3(P('hip', i), P('knee', i), P('ankle', i));
      out.ankle[i] = angle3(P('knee', i), P('ankle', i), P('foot', i));
      out.back[i] = incline(P('shoulder', i), P('hip', i), 1);
    }
    return out;
  }

  function computeAngles(seq, cfg) {
    cfg = cfg || DEFAULT_CONFIG.angles;
    const cols = toColumns(seq);
    const auto = chooseSide(cols);
    const side = cfg.side === 'auto' ? auto.side : cfg.side;
    const clean = cleanLandmarks(seq, cols, cfg);
    const a2d = jointAngles(clean.img, cols.n, side, 2);
    const a3d = jointAngles(clean.world, cols.n, side, 3);
    const t = Float64Array.from({ length: cols.n }, (_, i) => i / seq.fps);
    return {
      t, fps: seq.fps, side, visDiff: auto.visDiff,
      angles: cfg.use_3d ? a3d : a2d, angles2d: a2d, angles3d: a3d,
      landmarks: clean.img,     // 平滑後影像座標，欄位 j*3+d；畫疊加用 landmarkAt()
    };
  }

  // 取某幀某關節的平滑後像素座標 [x, y]（可能 NaN）
  function landmarkAt(res, frame, joint) {
    const j = SIDE_IDX[res.side][joint];
    return [res.landmarks[j * 3][frame], res.landmarks[j * 3 + 1][frame]];
  }

  /* ---------------- 次數 / 最低點 / 停滯 ---------------- */
  function velocity(x, fps, windowS = 0.2) {
    const n = x.length;
    const goodIdx = []; for (let i = 0; i < n; i++) if (!Number.isNaN(x[i])) goodIdx.push(i);
    if (goodIdx.length < 5) return new Float64Array(n).fill(NaN);
    const xf = new Float64Array(n);
    let g = 0;
    for (let i = 0; i < n; i++) {                       // np.interp：頭尾取端點值
      while (g < goodIdx.length - 1 && goodIdx[g + 1] <= i) g++;
      const a = goodIdx[g], b = goodIdx[Math.min(g + 1, goodIdx.length - 1)];
      if (i <= goodIdx[0]) xf[i] = x[goodIdx[0]];
      else if (i >= goodIdx[goodIdx.length - 1]) xf[i] = x[goodIdx[goodIdx.length - 1]];
      else xf[i] = a === b ? x[a] : x[a] + ((x[b] - x[a]) * (i - a)) / (b - a);
    }
    let w = Math.max(5, pyRound(windowS * fps) | 1);
    w = Math.min(w, n % 2 ? n : n - 1);
    let v;
    if (w < 5) {
      v = new Float64Array(n);
      for (let i = 0; i < n; i++) v[i] = (i === 0 ? xf[1] - xf[0] : i === n - 1 ? xf[n - 1] - xf[n - 2] : (xf[i + 1] - xf[i - 1]) / 2) * fps;
      return v;
    }
    v = savgol(xf, w, 2, 1);
    for (let i = 0; i < n; i++) v[i] = Number.isNaN(x[i]) ? NaN : v[i] * fps;
    return v;
  }

  function nanArgMin(a, s, e) { let k = -1, m = Infinity; for (let i = s; i < e; i++) if (a[i] < m) { m = a[i]; k = i; } return k; }
  function nanMax(a, s, e) { let m = -Infinity; for (let i = s; i < e; i++) if (a[i] > m) m = a[i]; return m === -Infinity ? NaN : m; }

  function bottomOf(sig, start, end, band = 2.0) {
    const k = nanArgMin(sig, start, end + 1);
    const lim = sig[k] + band;
    let a = k, b = k;
    while (a - 1 >= start && sig[a - 1] <= lim) a--;
    while (b + 1 <= end && sig[b + 1] <= lim) b++;
    return Math.floor((a + b) / 2);
  }

  function findStalls(t, sig, bottom, upCross, fps, cfg) {
    const edge = pyRound(cfg.ignore_edge_s * fps);
    const s = bottom + edge, e = upCross - edge;
    if (e - s < 3) return [];
    const seg = sig.subarray(s, e);
    const v = velocity(seg, fps);
    const slow = Array.from(v, (x) => !Number.isNaN(x) && x < cfg.velocity_max);
    const gap = Math.max(1, pyRound(0.05 * fps));
    const merged = [];
    for (const [a, b] of runs(slow)) {
      if (merged.length && a - merged[merged.length - 1][1] <= gap) merged[merged.length - 1][1] = b;
      else merged.push([a, b]);
    }
    const minLen = Math.max(1, pyRound(cfg.min_duration_s * fps));
    const out = [];
    for (const [a, b] of merged) {
      if (b - a >= minLen) {
        let sum = 0, c = 0; for (let i = a; i < b; i++) if (!Number.isNaN(seg[i])) { sum += seg[i]; c++; }
        out.push({ start_t: t[s + a], end_t: t[s + b - 1], duration_s: (b - a) / fps, angle: c ? sum / c : NaN });
      }
    }
    return out;
  }

  function detectReps(t, angles, fps, liftCfg, stallCfg) {
    const sig = angles[liftCfg.signal];
    const down = liftCfg.down_threshold, up = liftCfg.up_threshold;
    const n = sig.length;
    const reps = [];
    let state = 'UNKNOWN', downCross = null, lastEnd = 0, partial = false;
    for (let i = 0; i < n; i++) {
      const x = sig[i];
      if (Number.isNaN(x)) continue;
      if (state === 'UNKNOWN') {
        if (x >= up) state = 'STANDING';
        else if (x <= down) { state = 'DOWN'; downCross = i; partial = true; }
      } else if (state === 'STANDING' && x < down) {
        state = 'DOWN'; downCross = i; partial = false;
      } else if (state === 'DOWN' && x > up) {
        const upCross = i;
        let start;
        const top0 = nanMax(sig, lastEnd, downCross + 1);
        if (partial || Number.isNaN(top0)) start = lastEnd;
        else { start = lastEnd; for (let k = lastEnd; k <= downCross; k++) if (sig[k] >= top0 - PLATEAU_BAND) start = k; }
        const lookEnd = Math.min(n, upCross + Math.trunc(fps) + 1);
        const top = nanMax(sig, upCross, lookEnd);
        let end = upCross;
        for (let k = upCross; k < lookEnd; k++) if (sig[k] >= top - PLATEAU_BAND) { end = k; break; }
        const bottom = bottomOf(sig, start, end);
        const dur = (end - start) / fps;
        if (dur >= liftCfg.min_rep_s && dur <= liftCfg.max_rep_s) {
          const ba = {};
          for (const k of Object.keys(angles)) { const v = angles[k][bottom]; ba[k] = Number.isNaN(v) ? null : Math.round(v * 10) / 10; }
          reps.push({
            rep: reps.length + 1,
            start_t: t[start], bottom_t: t[bottom], end_t: t[end],
            start_f: start, bottom_f: bottom, end_f: end,
            eccentric_s: (bottom - start) / fps, concentric_s: (end - bottom) / fps,
            bottom_angles: ba,
            stalls: findStalls(t, sig, bottom, upCross, fps, stallCfg),
            partial_start: partial,
          });
        }
        lastEnd = end;
        state = 'STANDING';
      }
    }
    return reps;
  }

  /* ---------------- 一次跑完 ---------------- */
  function analyze(seq, lift = 'squat', config = DEFAULT_CONFIG) {
    const res = computeAngles(seq, config.angles);
    const reps = detectReps(res.t, res.angles, seq.fps, config.reps[lift], config.reps.stall);
    let detected = 0; for (const f of seq.frames) if (f) detected++;
    const detRate = detected / seq.frames.length;
    const warnings = [];
    if (detRate < 0.95) warnings.push(`只有 ${Math.round(detRate * 100)}% 的幀偵測到人`);
    if (res.visDiff < OBLIQUE_VIS_DIFF) warnings.push('左右兩側都很清楚，可能是正面或斜拍；建議改從正側面拍');
    return {
      lift, side: res.side, detectionRate: detRate, warnings,
      summary: {
        reps: reps.length,
        stall_reps: reps.filter((r) => r.stalls.length).length,
        avg_rep_s: reps.length ? reps.reduce((s, r) => s + r.end_t - r.start_t, 0) / reps.length : null,
      },
      reps, res,
    };
  }

  return {
    DEFAULT_CONFIG, SIDE_IDX, SKELETON_CHAIN,
    angle3, incline, interpGaps, oneEuro, savgol, savgolNan, velocity,
    computeAngles, landmarkAt, detectReps, analyze,
  };
});
