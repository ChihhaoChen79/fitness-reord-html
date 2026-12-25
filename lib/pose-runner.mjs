/* pose-runner.mjs — 在瀏覽器裡把影片逐幀跑 MediaPipe，輸出和 Python landmarks.json 相同格式。
 *
 * 用法（從一般 <script> 也能用動態 import）：
 *   const { runPose } = await import('./lib/pose-runner.mjs');
 *   const seq = await runPose(file, { onProgress: (done, total) => ... });
 *   const result = LiftAnalysis.analyze(seq, 'squat');
 *
 * 做法：用 <video> 依固定取樣率（預設 30 fps）逐格 seek → 畫到 canvas → detectForVideo。
 * 不依賴原始幀率（<video> 拿不到，且 iPhone 影片可能是變動幀率）。60fps 影片會被降成 30fps 分析，也比較快。
 */
import { FilesetResolver, PoseLandmarker } from '../vendor/mediapipe/vision_bundle.mjs';

const N_LM = 33;
let landmarkerPromise = null;
// 讓呼叫端（index.html）可以知道這次實際是用 GPU 還是退回 CPU 跑的，方便判斷裝置是否真的有吃到 GPU 加速。
export let lastDelegateUsed = null;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label}逾時（${ms / 1000}s）`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function loadLandmarker({
  wasmPath = new URL('../vendor/mediapipe/wasm', import.meta.url).href,
  modelPath = new URL('../vendor/mediapipe/pose_landmarker_full.task', import.meta.url).href,
  delegate = 'GPU',
  numPoses = 2,
  onPhase,
} = {}) {
  if (!landmarkerPromise) {
    landmarkerPromise = (async () => {
      onPhase?.('wasm');
      // 這一步通常是下載/解壓 wasm 執行環境，網路慢的裝置可能要一陣子，但不該無限卡住。
      const fileset = await withTimeout(FilesetResolver.forVisionTasks(wasmPath), 60000, 'WASM 執行環境載入');
      const make = (d) => PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: modelPath, delegate: d },
        runningMode: 'VIDEO', numPoses,
        minPoseDetectionConfidence: 0.5, minTrackingConfidence: 0.5,
      });
      try {
        onPhase?.('create', delegate);
        // GPU（WebGL）delegate 初始化在部分裝置上已知會整個卡死、既不成功也不拋錯，所以這裡限時，
        // 逾時就視同失敗改走 CPU，而不是讓使用者永遠等下去。
        const l = await withTimeout(make(delegate), 20000, `${delegate} 初始化`);
        lastDelegateUsed = delegate; return l;
      } catch (e) {
        if (delegate !== 'CPU') {
          onPhase?.('fallback', delegate);
          const l = await make('CPU');
          lastDelegateUsed = 'CPU'; return l;
        }
        throw e;
      }
    })();
    landmarkerPromise.catch(() => { landmarkerPromise = null; });
  }
  return landmarkerPromise;
}

function seek(video, t) {
  return new Promise((resolve, reject) => {
    const done = () => { video.removeEventListener('seeked', done); video.removeEventListener('error', fail); resolve(); };
    const fail = () => { video.removeEventListener('seeked', done); video.removeEventListener('error', fail); reject(video.error); };
    video.addEventListener('seeked', done);
    video.addEventListener('error', fail);
    video.currentTime = t;
  });
}

// 多人時：第一幀選最大的人，之後選髖部中心離上一幀最近的（同 Python _pick_person）
function pickPerson(cands, prevCenter) {
  if (cands.length === 1) return 0;
  if (!prevCenter) {
    let best = 0, bestA = -1;
    cands.forEach((c, k) => {
      const xs = c.map((p) => p[0]), ys = c.map((p) => p[1]);
      const a = (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
      if (a > bestA) { bestA = a; best = k; }
    });
    return best;
  }
  let best = 0, bestD = Infinity;
  cands.forEach((c, k) => {
    const cx = (c[23][0] + c[24][0]) / 2, cy = (c[23][1] + c[24][1]) / 2;
    const d = Math.hypot(cx - prevCenter[0], cy - prevCenter[1]);
    if (d < bestD) { bestD = d; best = k; }
  });
  return best;
}

/**
 * @param {File|Blob|string} source  影片檔或網址
 * @param {{sampleFps?:number, maxWidth?:number, onProgress?:(done:number,total:number)=>void, signal?:AbortSignal}} opts
 */
// 剛下載/初始化完模型後裝置常常還很忙，第一次 <video> 解碼有時會真的超過 30s 才觸發 loadeddata，
// 但重新建立一個 <video> 元素再試一次往往馬上就好了——所以這裡自動重試一次，不用使用者自己手動按「開始分析」重來。
async function loadVideoElement(url, timeoutMs) {
  const video = document.createElement('video');
  video.muted = true; video.playsInline = true; video.preload = 'auto'; video.src = url;
  try {
    await withTimeout(
      new Promise((res, rej) => { video.onloadeddata = res; video.onerror = () => rej(video.error || new Error('影片無法載入')); }),
      timeoutMs, '影片載入'
    );
    return video;
  } catch (e) {
    video.removeAttribute('src'); video.load(); // 釋放失敗的這個 video element，避免跟下一次嘗試搶解碼資源
    throw e;
  }
}

export async function runPose(source, opts = {}) {
  const { sampleFps = 30, maxWidth = 720, onProgress, onPhase, signal } = opts;
  const landmarker = await loadLandmarker(opts);
  onPhase?.('video');
  const url = typeof source === 'string' ? source : URL.createObjectURL(source);
  let video;
  try {
    try {
      video = await loadVideoElement(url, 30000);
    } catch (e) {
      if (signal?.aborted) throw e;
      onPhase?.('video-retry');
      video = await loadVideoElement(url, 45000);
    }
    const W = video.videoWidth, H = video.videoHeight, dur = video.duration;
    if (!W || !H || !isFinite(dur)) throw new Error('讀不到影片尺寸或長度');
    // 偵測用縮小版畫面（座標仍換算回原始像素）
    const s = W > maxWidth ? maxWidth / W : 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(W * s); canvas.height = Math.round(H * s);
    const ctx = canvas.getContext('2d', { willReadFrequently: false });

    const n = Math.max(1, Math.floor(dur * sampleFps + 1e-6));
    const frames = [];
    let prevCenter = null;
    const t0 = performance.now();
    for (let i = 0; i < n; i++) {
      if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
      // 取每格的中間時間點，避免 seek 落在幀邊界時拿到前一幀
      await seek(video, Math.min(dur - 1e-3, (i + 0.5) / sampleFps));
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const r = landmarker.detectForVideo(canvas, Math.round((i * 1000) / sampleFps));
      if (r.landmarks && r.landmarks.length) {
        const cands = r.landmarks.map((pl) => pl.map((p) => [p.x * W, p.y * H, p.z * W]));
        const k = pickPerson(cands, prevCenter);
        const img = cands[k];
        prevCenter = [(img[23][0] + img[24][0]) / 2, (img[23][1] + img[24][1]) / 2];
        frames.push({
          t: i / sampleFps,
          image: img.map((p) => p.map((v) => Math.round(v * 100) / 100)),
          visibility: r.landmarks[k].map((p) => Math.round((p.visibility ?? 0) * 1000) / 1000),
          world: r.worldLandmarks[k].map((p) => [p.x, p.y, p.z].map((v) => Math.round(v * 1e4) / 1e4)),
        });
      } else {
        frames.push(null);
      }
      onProgress?.(i + 1, n);
    }
    const el = (performance.now() - t0) / 1000;
    return { fps: sampleFps, width: W, height: H, n_frames: n, duration: dur,
             proc_fps: el > 0 ? Math.round((n / el) * 100) / 100 : 0, frames, delegate: lastDelegateUsed };
  } finally {
    if (typeof source !== 'string') URL.revokeObjectURL(url);
    if (video) { video.removeAttribute('src'); video.load(); }
  }
}

export { N_LM };
