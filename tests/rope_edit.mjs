/* Идея «полуканат»: канат ставится вполовину в кузов, всё, что оказалось за
   поверхностью, не существует; «◍ Впаять» делает наружную половину частью
   модели. Настоящий three, настоящий sculpt.js, настоящий кузов из body.glb.

   Запуск: sh tests/run_rope.sh   (или node tests/rope_edit.mjs после mkharness.sh) */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from '../suspension/vendor/three.module.js';
import { initSculpt } from './.harness/sculpt_real.mjs';
import { buildTopology, checkMesh } from '../suspension/meshops.js';
import { cleanNormals } from '../suspension/ropes.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const U = 5.8824;
const HTML = fs.readFileSync(path.join(HERE, '../suspension/index.html'), 'utf8');
const raw = JSON.parse(fs.readFileSync(path.join(HERE, 'body.json'), 'utf8'));

/* ---------- стенд ---------- */
const els = {};
const mk = (id) => {
  const e = { id, value: '', style: {}, hidden: false, files: [], checked: false, _html: '', _text: '',
    classList: { s: new Set(), add(c) { this.s.add(c); }, remove(c) { this.s.delete(c); },
      toggle(c, v) { v ? this.s.add(c) : this.s.delete(c); }, contains(c) { return this.s.has(c); } },
    addEventListener(t, f) { ((this._ev ||= {})[t] ||= []).push(f); },
    fire(t, e = {}) { ((this._ev || {})[t] || []).forEach(f => f(e)); },
    click() { this.fire('click'); } };
  Object.defineProperty(e, 'innerHTML', { get() { return this._html; }, set(v) { this._html = v; this._text = ''; } });
  Object.defineProperty(e, 'textContent', { get() { return this._text || this._html.replace(/<[^>]+>/g, ''); }, set(v) { this._text = v || ''; this._html = ''; } });
  return (els[id] = e);
};
[...HTML.matchAll(/id="([a-z0-9-]+)"/g)].map(m => m[1]).forEach(mk);
els['sc-brush'].value = '1.2'; els['sc-depth'].value = '0.6'; els['sc-amt'].value = '25';
const scRows = Object.keys(els).filter(id => id.endsWith('row')).map(id => els[id]);
const canvas = { style: {}, _ev: {}, addEventListener(t, f) { (this._ev[t] ||= []).push(f); },
  setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture() { return true; } };
globalThis.document = { getElementById: (id) => els[id] || null,
  querySelectorAll: (s) => (s === '.sc-row' ? scRows : []), body: { appendChild() {} },
  createElement: () => ({ style: {}, click() {}, remove() {}, setAttribute() {} }) };
globalThis.innerWidth = 1200; globalThis.innerHeight = 800;
globalThis.URL = { createObjectURL: () => 'blob:x', revokeObjectURL() {} };
globalThis.Blob = class {};
const keys = [];
globalThis.addEventListener = (t, f) => { if (t === 'keydown') keys.push(f); };
globalThis.removeEventListener = () => {};

const geo = new THREE.BufferGeometry();
geo.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(raw.pos.flat()), 3));
geo.setIndex(new THREE.BufferAttribute(Uint32Array.from(raw.idx), 1));
geo.computeVertexNormals();
const material = new THREE.MeshStandardMaterial({ color: 0xb9c6d4 });
const mesh = new THREE.Mesh(geo, material);
const scene = new THREE.Scene(); scene.add(mesh); scene.updateMatrixWorld(true);
const camera = new THREE.PerspectiveCamera(36, innerWidth / innerHeight, 5, 9000);
camera.position.set(760, 250, 640); camera.lookAt(220, 40, 120); camera.updateMatrixWorld(true);
const sculpt = initSculpt({ mesh, material, camera, renderer: { domElement: canvas, localClippingEnabled: false },
  controls: { target: new THREE.Vector3(0, 125, 0) }, U });

/* ---------- помощники ---------- */
let n = 0, bad = 0;
const it = (name, cond, note = '') => { if (!cond) bad++; n++;
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${note ? ' — ' + note : ''}`); };
const info = () => (els['sc-info'].innerHTML || els['sc-info'].textContent || '').replace(/<[^>]+>/g, '');
const P = () => geo.attributes.position.array;
const I = () => geo.index.array;
const f0 = I().length / 3;
const chk = () => checkMesh(buildTopology(Float32Array.from(P()), Uint32Array.from(I())),
  Uint32Array.from(I()), Float32Array.from(P()), U);
const snap = () => Float32Array.from(P());
const maxDiff = (a, b) => { let m = 0; for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); if (d > m) m = d; } return m; };
const ev = (x, y, shift = false) => ({ button: 0, clientX: x, clientY: y, pointerId: 1, shiftKey: shift, preventDefault() {} });
const scr = (x, y, z) => { const v = new THREE.Vector3(x, y, z); mesh.localToWorld(v); v.project(camera);
  return [(v.x * 0.5 + 0.5) * innerWidth, (-v.y * 0.5 + 0.5) * innerHeight]; };
const down = (x, z) => { const r = new THREE.Raycaster(new THREE.Vector3(x, 600, z), new THREE.Vector3(0, -1, 0), 0, 4000);
  const h = r.intersectObject(mesh, false); if (!h.length) throw new Error('мимо кузова: ' + x + ',' + z); return h[0].point.toArray(); };
const strokeSurface = (x0, z0, x1, z1, cnt = 20, stopAtEdge = false) => {
  const pts = [];
  for (let i = 0; i <= cnt; i++) {
    const t = i / cnt;
    let p;
    try { p = down(x0 + (x1 - x0) * t, z0 + (z1 - z0) * t); } catch (e) { if (stopAtEdge) break; throw e; }
    pts.push(p);
  }
  if (pts.length < 3) throw new Error('штрих не лёг на кузов');
  const sp = pts.map(p => scr(...p));
  (canvas._ev.pointerdown || []).forEach(f => f(ev(sp[0][0], sp[0][1])));
  for (let i = 1; i < sp.length - 1; i++) (canvas._ev.pointermove || []).forEach(f => f(ev(sp[i][0], sp[i][1])));
  (canvas._ev.pointerup || []).forEach(f => f(ev(sp[sp.length - 1][0], sp[sp.length - 1][1])));
};
const tool = (t) => { sculpt.setTool(null); if (t) sculpt.setTool(t); };
const reset = () => {
  els['sc-clear'].click(); sculpt.setTool(null);
  while (sculpt.ropeCount) sculpt.removeRope();      // канаты прошлых блоков стенда не мешают
};
const key = (k, mods = {}) => keys.forEach(f => f({ key: k, target: { tagName: 'BODY' }, ctrlKey: false, metaKey: false,
  altKey: false, shiftKey: false, preventDefault() {}, ...mods }));

/* объём замкнутой сетки (теорема о дивергенции) и «закрытость» */
const volume = (pos, idx) => {
  let v = 0;
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
    v += (pos[a] * (pos[b + 1] * pos[c + 2] - pos[b + 2] * pos[c + 1])
        - pos[a + 1] * (pos[b] * pos[c + 2] - pos[b + 2] * pos[c])
        + pos[a + 2] * (pos[b] * pos[c + 1] - pos[b + 1] * pos[c])) / 6;
  }
  return v;
};

/* «Правка каната»: ② по двум точкам, удлинение конца и сдвиг отдельной части.
   Всё — настоящими событиями мыши на настоящем кузове; кузов при этом
   не должен меняться ни на единицу (канат живёт отдельным объектом). */
const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const clickAt = (p) => {
  const s = scr(...p);
  (canvas._ev.pointerdown || []).forEach(f => f(ev(s[0], s[1])));
  (canvas._ev.pointerup || []).forEach(f => f(ev(s[0], s[1])));
};
const dragTo = (from, to, steps = 8) => {
  const s0 = scr(...from), s1 = scr(...to);
  (canvas._ev.pointerdown || []).forEach(f => f(ev(s0[0], s0[1])));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    (canvas._ev.pointermove || []).forEach(f => f(ev(s0[0] + (s1[0] - s0[0]) * t, s0[1] + (s1[1] - s0[1]) * t)));
  }
  (canvas._ev.pointerup || []).forEach(f => f(ev(s1[0], s1[1])));
};
/* расстояние от точки до поверхности кузова: сетка по граням + точное
   расстояние до треугольника (независимая проверка «канат лежит на гранях») */
const surfDist = (() => {
  const pos = P(), idx = I();
  const nf = idx.length / 3, cell = 3 * 14.706;
  const grid = new Map();
  const key = (a, b, c) => a + ',' + b + ',' + c;
  const cen = new Float32Array(nf * 3);
  for (let f = 0; f < nf; f++) {
    for (let k = 0; k < 3; k++) cen[f * 3 + k] = (pos[idx[f * 3] * 3 + k] + pos[idx[f * 3 + 1] * 3 + k] + pos[idx[f * 3 + 2] * 3 + k]) / 3;
    const k2 = key(Math.floor(cen[f * 3] / cell), Math.floor(cen[f * 3 + 1] / cell), Math.floor(cen[f * 3 + 2] / cell));
    const arr = grid.get(k2); if (arr) arr.push(f); else grid.set(k2, [f]);
  }
  const tri = (p, f) => {
    const ia = idx[f * 3] * 3, ib = idx[f * 3 + 1] * 3, ic = idx[f * 3 + 2] * 3;
    const ax = pos[ia], ay = pos[ia + 1], az = pos[ia + 2];
    const abx = pos[ib] - ax, aby = pos[ib + 1] - ay, abz = pos[ib + 2] - az;
    const acx = pos[ic] - ax, acy = pos[ic + 1] - ay, acz = pos[ic + 2] - az;
    const apx = p[0] - ax, apy = p[1] - ay, apz = p[2] - az;
    const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
    let qx, qy, qz;
    if (d1 <= 0 && d2 <= 0) { qx = ax; qy = ay; qz = az; }
    else {
      const bpx = p[0] - pos[ib], bpy = p[1] - pos[ib + 1], bpz = p[2] - pos[ib + 2];
      const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
      if (d3 >= 0 && d4 <= d3) { qx = pos[ib]; qy = pos[ib + 1]; qz = pos[ib + 2]; }
      else {
        const vc = d1 * d4 - d3 * d2;
        if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); qx = ax + abx * v; qy = ay + aby * v; qz = az + abz * v; }
        else {
          const cpx = p[0] - pos[ic], cpy = p[1] - pos[ic + 1], cpz = p[2] - pos[ic + 2];
          const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
          if (d6 >= 0 && d5 <= d6) { qx = pos[ic]; qy = pos[ic + 1]; qz = pos[ic + 2]; }
          else {
            const vb = d5 * d2 - d1 * d6;
            if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); qx = ax + acx * w; qy = ay + acy * w; qz = az + acz * w; }
            else {
              const va = d3 * d6 - d5 * d4;
              if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
                const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
                qx = pos[ib] + (pos[ic] - pos[ib]) * w; qy = pos[ib + 1] + (pos[ic + 1] - pos[ib + 1]) * w;
                qz = pos[ib + 2] + (pos[ic + 2] - pos[ib + 2]) * w;
              } else {
                const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
                qx = ax + abx * v + acx * w; qy = ay + aby * v + acy * w; qz = az + abz * v + acz * w;
              }
            }
          }
        }
      }
    }
    return Math.hypot(p[0] - qx, p[1] - qy, p[2] - qz);
  };
  return (p) => {
    const gx = Math.floor(p[0] / cell), gy = Math.floor(p[1] / cell), gz = Math.floor(p[2] / cell);
    let best = Infinity;
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) {
      const arr = grid.get(key(gx + a, gy + b, gz + c));
      if (!arr) continue;
      for (const f of arr) { const d = tri(p, f); if (d < best) best = d; }
    }
    return best;
  };
})();
const onSurface = (rp) => {
  const path = sculpt.ropePath(rp);
  let okN = 0, worst = 0;
  for (const p of path) {
    const e = surfDist(p);
    if (e / U <= 0.05) okN++;
    if (e > worst) worst = e;
  }
  return { share: okN / path.length, worst: worst / U };
};

reset(); tool('rope');
const posBefore = snap();
const fBefore = I().length / 3;

/* ---------- 1. канат по двум точкам ---------- */
{
  sculpt.setRope2Mode(true);
  const A = down(-120, 300), B = down(-20, 300);
  clickAt(A);
  clickAt(B);
  const list = sculpt.ropeList();
  const rp = list.length ? list[0] : null;
  it('1. по 2 точкам: канат построен', !!rp && rp.len > 0, rp ? `${(rp.len / U).toFixed(1)} мм, точек ${sculpt.ropePath(0).length}` : 'нет каната');
  if (rp) {
    const path = sculpt.ropePath(0);
    const e0 = near(path[0], A) / U, e1 = near(path[path.length - 1], B) / U;
    const chord = near(A, B) / U;
    it('2. концы встали в нажатые точки', e0 < 1.5 && e1 < 1.5,
      `отклонение ${e0.toFixed(2)} / ${e1.toFixed(2)} мм`);
    it('3. путь лёг по граням, а не по хорде', Math.abs(rp.len / U - chord) < chord * 0.35,
      `длина ${(rp.len / U).toFixed(1)} мм против хорды ${chord.toFixed(1)} мм`);
    const os = onSurface(0);
    it('4. все точки каната на поверхности кузова', os.share > 0.99,
      `на гранях ${(os.share * 100).toFixed(0)} %, худшая ${os.worst.toFixed(3)} мм`);
    it('5. кузов не тронут', I().length / 3 === fBefore && maxDiff(posBefore, P()) === 0,
      `граней ${I().length / 3}, сдвиг ${maxDiff(posBefore, P())}`);
  }
  sculpt.setRope2Mode(false);
}

/* ---------- 2. удлинить конец ---------- */
{
  const path0 = sculpt.ropePath(0).map(q => q.slice());
  const len0 = sculpt.ropeLength ? sculpt.ropeLength(0) : path0.reduce((a, q, i) => i ? a + near(q, path0[i - 1]) : 0, 0);
  const endP = path0[path0.length - 1];
  const startP = path0[0];
  const target = down(60, 230);
  sculpt.setRopeEditMode(true);
  const handles = sculpt.ropeHandles();
  it('6. ручки правки: начало, середина, конец', !!handles && handles.length === 3 &&
    near(handles[0], startP) < 6 * U && near(handles[2], endP) < 6 * U && near(handles[1], startP) > 2 * U,
    handles ? `три ручки над канатом (${handles.map(h => near(h, startP) / U).map(x => x.toFixed(1)).join(' / ')} мм от начала)` : 'ручек нет');
  dragTo(endP, target, 10);
  const after = sculpt.ropePath(0);
  const len1 = after.reduce((a, q, i) => i ? a + near(q, after[i - 1]) : 0, 0);
  const endNew = after[after.length - 1];
  it('7. конец удлинил канат', len1 / U > len0 / U + 15,
    `${(len0 / U).toFixed(1)} → ${(len1 / U).toFixed(1)} мм`);
  it('8. удлинённый конец дошёл до цели', near(endNew, target) / U < 3,
    `мимо цели ${(near(endNew, target) / U).toFixed(2)} мм`);
  it('9. начало каната не съехало', near(after[0], startP) / U < 0.5,
    `сдвиг ${(near(after[0], startP) / U).toFixed(3)} мм`);
  const os = onSurface(0);
  it('10. удлинённый канат весь на гранях', os.share > 0.99, `на гранях ${(os.share * 100).toFixed(0)} %, худшая ${os.worst.toFixed(3)} мм`);
  it('11. кузов по-прежнему не тронут', I().length / 3 === fBefore && maxDiff(posBefore, P()) === 0,
    `граней ${I().length / 3}`);
}

/* ---------- 3. сдвинуть отдельную часть ---------- */
{
  const path0 = sculpt.ropePath(0).map(q => q.slice());
  const n = path0.length;
  const mid = path0[n >> 1];
  const nrm = sculpt.ropeNormals(0)[n >> 1];
  const len0 = path0.reduce((a, q, i) => i ? a + near(q, path0[i - 1]) : 0, 0);
  /* тянем середину вбок: поперёк каната, вдоль поверхности */
  const dir = (() => {
    const a = path0[n >> 1], b = path0[(n >> 1) + 3] || path0[n - 1];
    let t = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const tl = Math.hypot(...t); t = t.map(x => x / (tl || 1));
    const d = t[0] * nrm[0] + t[1] * nrm[1] + t[2] * nrm[2];
    let s = [t[0] - nrm[0] * d, t[1] - nrm[1] * d, t[2] - nrm[2] * d];
    const sl = Math.hypot(...s); s = s.map(x => x / (sl || 1));
    /* поворот на 90° в плоскости поверхности */
    return [s[1] * nrm[2] - s[2] * nrm[1], s[2] * nrm[0] - s[0] * nrm[2], s[0] * nrm[1] - s[1] * nrm[0]];
  })();
  const shift = 9 * U;
  const target = [mid[0] + dir[0] * shift, mid[1] + dir[1] * shift, mid[2] + dir[2] * shift];
  dragTo(mid, target, 10);
  const after = sculpt.ropePath(0);
  let toTarget = Infinity;
  for (const q of after) toTarget = Math.min(toTarget, near(q, target));
  const len1 = after.reduce((a, q, i) => i ? a + near(q, after[i - 1]) : 0, 0);
  it('12. часть пути ушла за курсором', toTarget / U < 4 && near(after[after.length >> 1], mid) / U > 2,
    `до курсора ${(toTarget / U).toFixed(2)} мм, середина сдвинута на ${(near(after[after.length >> 1], mid) / U).toFixed(1)} мм`);
  it('13. концы при этом на месте', near(after[0], path0[0]) / U < 0.5 &&
    near(after[after.length - 1], path0[n - 1]) / U < 0.5,
    `начало ${(near(after[0], path0[0]) / U).toFixed(3)} мм, конец ${(near(after[after.length - 1], path0[n - 1]) / U).toFixed(3)} мм`);
  it('14. длина изменилась умеренно', Math.abs(len1 - len0) / len0 < 0.25,
    `${(len0 / U).toFixed(1)} → ${(len1 / U).toFixed(1)} мм`);
  const os = onSurface(0);
  it('15. сдвинутая часть снова на гранях', os.share > 0.99, `на гранях ${(os.share * 100).toFixed(0)} %, худшая ${os.worst.toFixed(3)} мм`);
  it('16. кузов не изменился', I().length / 3 === fBefore && maxDiff(posBefore, P()) === 0,
    `граней ${I().length / 3}`);
}

/* ---------- 4. режимы не спорят друг с другом ---------- */
{
  sculpt.setRopeMoveMode(false); sculpt.setRopeEditMode(false); sculpt.setRope2Mode(false);
  sculpt.setRope2Mode(true);
  const s1 = sculpt.rope2Mode && !sculpt.ropeEditMode && !sculpt.ropeMoveMode;
  sculpt.setRopeEditMode(true);
  const s2 = sculpt.ropeEditMode && !sculpt.rope2Mode && !sculpt.ropeMoveMode;
  sculpt.setRopeMoveMode(true);
  const s3 = sculpt.ropeMoveMode && !sculpt.rope2Mode && !sculpt.ropeEditMode;
  sculpt.setRopeMoveMode(false); sculpt.setRopeEditMode(false); sculpt.setRope2Mode(false);
  it('17. режимы каната взаимоисключающие', s1 && s2 && s3,
    '2 точки / правка / двигать включаются строго по одному');
}

/* ---------- 5. короткий отрезок по 2 точкам отклоняется честно ---------- */
{
  reset(); tool('rope');
  sculpt.setRope2Mode(true);
  const A = down(-120, 300), B = down(-119, 300);
  clickAt(A); clickAt(B);
  it('18. слишком близкие точки — отказ', sculpt.ropeCount === 0, info().slice(0, 90));
  sculpt.setRope2Mode(false);
}

/* ---------- 6. кнопки панели включают режимы и сам инструмент ---------- */
{
  reset();
  els['sc-rope-2pt'].click();
  const b1 = sculpt.rope2Mode && sculpt.tool === 'rope';
  els['sc-rope-part'].click();
  const b2 = sculpt.ropeEditMode && !sculpt.rope2Mode && sculpt.tool === 'rope';
  els['sc-rope-move'].click();
  const b3 = sculpt.ropeMoveMode && !sculpt.ropeEditMode;
  els['sc-rope-move'].click();
  sculpt.setRope2Mode(false); sculpt.setRopeEditMode(false);
  it('19. кнопки «② По 2 точкам» и «✥ Правка» включают инструмент каната', b1 && b2 && b3,
    'нажатие кнопки включает нужный режим и сам канат');
}

console.log(`\nИТОГ «правка каната»: ${n - bad} из ${n} проверок зелёные, провалов ${bad}`);
if (bad) process.exit(1);
