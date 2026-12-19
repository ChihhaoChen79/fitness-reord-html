"""用 Python 原型產生標準答案，給 golden.test.js 比對。
執行：python gen_golden.py /path/to/lift-analyzer/prototype"""
import copy, json, sys
from pathlib import Path
proto = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(proto)); sys.path.insert(0, str(proto / "tests"))
import numpy as np, angles, reps, synth
from analyze import load_cfg
from pose import PoseSeq

OUT = Path(__file__).parent / "fixtures"
base = load_cfg(proto / "config.yaml")
cases = [
    ("squat_30fps_oneeuro", 30, "squat", "one_euro", dict(), dict(noise_px=3, seed=1)),
    ("squat_2997fps_savgol", 29.97, "squat", "savgol", dict(), dict(noise_px=3, seed=2)),
    ("squat_60fps_stall", 60, "squat", "one_euro", dict(stall_rep=3), dict(noise_px=3, seed=3)),
    ("squat_start_bottom", 30, "squat", "one_euro", dict(start_bottom=True), dict(noise_px=2, seed=4)),
    ("squat_gaps_right_side", 30, "squat", "one_euro", dict(), dict(noise_px=3, seed=5, near="right",
                                                                   dropout=list(range(50, 55)) + list(range(200, 230)))),
    ("deadlift_30fps", 30, "deadlift", "one_euro", dict(), dict(noise_px=3, seed=6)),
]
for name, fps, lift, filt, prof_kw, seq_kw in cases:
    t, p, _ = synth.depth_profile(fps, **prof_kw)
    seq, _, _ = synth.make_seq(p, fps, **seq_kw)
    tmp = OUT / "_tmp.json"; seq.to_json(tmp); seq = PoseSeq.from_json(tmp); tmp.unlink()  # 用四捨五入後的同一份資料
    cfg = copy.deepcopy(base); cfg["angles"]["filter"] = filt
    res = angles.compute(seq, cfg["angles"])
    r = reps.detect(seq.t, res["angles"], fps, cfg["reps"][lift], cfg["reps"]["stall"])
    clean = lambda a: [None if np.isnan(v) else round(float(v), 6) for v in a]
    seq_json = json.loads((lambda: (seq.to_json(OUT / "_s.json"), (OUT / "_s.json").read_text())[1])()); (OUT / "_s.json").unlink()
    fx = {"name": name, "lift": lift, "config": cfg | {"barbell": None, "render": None, "pose": None},
          "seq": seq_json,
          "expected": {"side": res["side"], "vis_diff": res["vis_diff"],
                       "angles_2d": {k: clean(v) for k, v in res["angles_2d"].items()},
                       "angles_3d": {k: clean(v) for k, v in res["angles_3d"].items()},
                       "reps": json.loads(json.dumps(r, default=float))}}
    (OUT / f"{name}.json").write_text(json.dumps(fx))
    print(name, "reps", len(r), "stalls", [x["rep"] for x in r if x["stalls"]])
