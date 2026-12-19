// JS 版必須和 Python 原型算出一樣的結果。
// 執行：node --test test/golden.test.js
// 標準答案更新：python test/gen_golden.py <lift-analyzer/prototype 路徑>
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const LA = require('../lib/lift-analysis.js');

const dir = path.join(__dirname, 'fixtures');
const ANGLE_TOL = 1e-4;   // 度；同一套演算法，只容許浮點誤差

function maxDiff(a, b) {
  assert.equal(a.length, b.length);
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    const xn = Number.isNaN(x), yn = y === null;
    assert.equal(xn, yn, `第 ${i} 幀一邊是 NaN 一邊不是`);
    if (!xn) m = Math.max(m, Math.abs(x - y));
  }
  return m;
}

for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
  const fx = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  test(fx.name, () => {
    const out = LA.analyze(fx.seq, fx.lift, fx.config);
    const ex = fx.expected;
    assert.equal(out.side, ex.side);
    for (const dim of ['2d', '3d']) {
      for (const k of ['hip', 'knee', 'ankle', 'back']) {
        const d = maxDiff(out.res['angles' + dim][k], ex['angles_' + dim][k]);
        assert.ok(d < ANGLE_TOL, `${dim} ${k} 差 ${d}°`);
      }
    }
    assert.equal(out.reps.length, ex.reps.length, '次數');
    out.reps.forEach((r, i) => {
      const e = ex.reps[i];
      for (const k of ['start_f', 'bottom_f', 'end_f', 'partial_start']) assert.equal(r[k], e[k], `Rep ${i + 1} ${k}`);
      assert.equal(r.stalls.length, e.stalls.length, `Rep ${i + 1} 停滯數`);
      r.stalls.forEach((s, j) => {
        assert.ok(Math.abs(s.start_t - e.stalls[j].start_t) < 1e-6);
        assert.ok(Math.abs(s.end_t - e.stalls[j].end_t) < 1e-6);
      });
      for (const k of Object.keys(e.bottom_angles)) {
        if (e.bottom_angles[k] !== null) assert.ok(Math.abs(r.bottom_angles[k] - e.bottom_angles[k]) <= 0.11, `Rep ${i + 1} ${k}`);
      }
    });
  });
}

test('基本幾何', () => {
  assert.ok(Math.abs(LA.angle3([1, 0], [0, 0], [0, 1]) - 90) < 1e-9);
  assert.ok(Math.abs(LA.angle3([-1, 0], [0, 0], [1, 0]) - 180) < 1e-9);
  assert.ok(Number.isNaN(LA.angle3([NaN, 0], [0, 0], [1, 0])));
  assert.ok(Math.abs(LA.incline([0, -1], [0, 0]) - 90) < 1e-9);
});
