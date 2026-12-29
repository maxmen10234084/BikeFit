import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as F from './fit.js';

// Künstliche Person: Hüfte fest, Fuß auf der Kurbel, Knie per Kosinussatz.
const THIGH = 420, SHANK = 420, CRANK = 170;
function sideFrames({ dir = 1, kneeBottom = 38, rpm = 80, seconds = 10, fps = 30, drop = () => false } = {}) {
  const reach = Math.sqrt(THIGH ** 2 + SHANK ** 2 + 2 * THIGH * SHANK * Math.cos((kneeBottom * Math.PI) / 180));
  return Array.from({ length: seconds * fps }, (_, i) => {
    const t = i / fps;
    if (drop(i)) return { t, lm: null };
    const a = (t * rpm * 2 * Math.PI) / 60;
    const hip = { x: 0, y: 0 };
    const ankle = { x: 180 + CRANK * Math.cos(a), y: Math.sqrt(reach ** 2 - 180 ** 2) - CRANK + CRANK * Math.sin(a) };
    const d = Math.hypot(ankle.x, ankle.y);
    const bend = Math.acos(Math.min(1, d / (2 * THIGH)));
    const dirAngle = Math.atan2(ankle.y, ankle.x) - bend;
    const knee = { x: THIGH * Math.cos(dirAngle), y: THIGH * Math.sin(dirAngle) };
    const base = {
      hip, knee, ankle, shoulder: { x: 350, y: -350 }, elbow: { x: 560, y: -170 }, wrist: { x: 800, y: -60 },
      heel: { x: ankle.x - 40, y: ankle.y + 50 }, foot: { x: ankle.x + 140, y: ankle.y + 80 },
    };
    const lm = Array.from({ length: 33 }, () => ({ x: 1000, y: 500 }));
    const idx = { shoulder: 11, elbow: 13, wrist: 15, hip: 23, knee: 25, ankle: 27, heel: 29, foot: 31 };
    for (const [k, n] of Object.entries(idx)) {
      const p = { x: 1000 + dir * base[k].x, y: 500 + base[k].y, visibility: 1 };
      const near = dir > 0 ? n + 1 : n;
      const far = dir > 0 ? n : n + 1;
      lm[near] = p;
      // Fernes Bein absichtlich falsch: darf das Ergebnis nicht beeinflussen.
      lm[far] = ['shoulder', 'hip'].includes(k) ? p : { x: p.x + 90, y: p.y - 60, visibility: 1 };
    }
    return { t, lm };
  });
}

test('Winkel', () => {
  assert.equal(Math.round(F.flexion({ x: 0, y: 0 }, { x: 0, y: 1 }, { x: 0, y: 2 })), 0);
  assert.equal(Math.round(F.flexion({ x: 0, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 })), 90);
});

for (const dir of [1, -1]) for (const kneeBottom of [25, 38, 50]) {
  test(`Seite: Richtung ${dir}, Knie ${kneeBottom}°`, () => {
    const r = F.analyzeSide(sideFrames({ dir, kneeBottom }));
    assert.equal(r.error, undefined);
    assert.equal(r.dir, dir);
    assert.ok(Math.abs(r.knee - kneeBottom) < 1.5, `Knie ${r.knee}`);
    assert.ok(Math.abs(r.trunk - 45) < 0.1);
    assert.ok(Math.abs(r.cadence - 80) <= 2, `Kadenz ${r.cadence}`);
    assert.ok(r.cycles >= 12);
    assert.deepEqual(r.warnings, []);
  });
}

test('Aussetzer, zu wenig Umdrehungen, Stillstand, keine Person', () => {
  const gaps = F.analyzeSide(sideFrames({ drop: (i) => i % 11 === 0 }));
  assert.ok(Math.abs(gaps.knee - 38) < 2);
  assert.equal(F.analyzeSide(sideFrames({ seconds: 2 })).error, 'cycles');
  assert.equal(F.analyzeSide(sideFrames({ rpm: 0 })).error, 'cycles');
  assert.equal(F.analyzeSide(sideFrames({ drop: () => true })).error, 'person');
  assert.equal(F.analyzeSide([]).error, 'person');
});

function frontFrames(leftLean, rightLean, seconds = 10) {
  return Array.from({ length: seconds * 30 }, (_, i) => {
    const a = (i / 30) * 8;
    const lm = Array.from({ length: 33 }, () => ({ x: 500, y: 100 }));
    const leg = (kneeI, ankleI, x, out, leanDeg, phase) => {
      const y = 800 + 170 * Math.sin(a + phase);
      lm[ankleI] = { x, y };
      lm[kneeI] = { x: x + out * 400 * Math.tan((leanDeg * Math.PI) / 180), y: y - 400 };
    };
    leg(25, 27, 600, 1, leftLean, 0); // linkes Bein ist von vorn rechts im Bild
    leg(26, 28, 400, -1, rightLean, Math.PI);
    return { t: i / 30, lm };
  });
}

test('Frontansicht: gerade, innen, außen, einseitig', () => {
  const run = (l, r) => { const m = F.analyzeFront(frontFrames(l, r)); return { m, rec: F.recommendFront(m) }; };
  assert.equal(run(0, 0).rec.id, 'ok');
  const inner = run(-12, -12);
  assert.ok(Math.abs(inner.m.left + 12) < 0.1 && Math.abs(inner.m.right + 12) < 0.1);
  assert.match(inner.rec.why, /Linkes Knie läuft nach innen.*Rechtes Knie läuft nach innen/);
  assert.match(run(12, 12).rec.why, /außen/);
  assert.match(run(6, 0).rec.why, /unterscheiden/);
  assert.equal(F.analyzeFront(frontFrames(0, 0, 2)).error, 'cycles');
});

const good = { knee: 38, kops: 0, trunk: 50, elbow: 20 };
const id = (m, o) => F.recommendSide({ ...good, ...m }, o).id;

test('Empfehlung: Richtung, Schritt, Reihenfolge, Grenzwerte', () => {
  assert.equal(id({}), 'ok');
  assert.equal(id({ knee: 33 }), 'ok');
  assert.equal(id({ knee: 43 }), 'ok');
  assert.match(F.recommendSide({ ...good, knee: 45 }).title, /5 mm höher/);
  assert.match(F.recommendSide({ ...good, knee: 50 }).title, /10 mm höher/);
  assert.match(F.recommendSide({ ...good, knee: 30 }).title, /5 mm tiefer/);
  assert.equal(id({ knee: 50, kops: 0.2, trunk: 10, elbow: 0 }), 'saddle-up');
  assert.equal(id({ kops: 0.1, trunk: 10 }), 'saddle-back');
  assert.equal(id({ kops: -0.1 }), 'saddle-forward');
  assert.equal(id({ trunk: 40 }), 'bar-up');
  assert.equal(id({ trunk: 40 }, { style: 'sportlich' }), 'ok');
  assert.equal(id({ trunk: 60 }), 'bar-down');
  assert.equal(id({ elbow: 5 }), 'bar-near');
  assert.equal(id({ elbow: 40 }), 'bar-far');
});

test('Beschwerden: nie Lenker tiefer oder weiter weg, Stopp hat Vorrang', () => {
  for (const c of ['ruecken', 'haende']) for (const style of ['komfort', 'sportlich'])
    for (let trunk = 10; trunk <= 80; trunk += 5) for (let elbow = 0; elbow <= 60; elbow += 5) for (const kops of [-0.1, 0, 0.1]) {
      const r = id({ trunk, elbow, kops }, { style, complaints: [c] });
      assert.ok(!['bar-down', 'bar-far', 'ok'].includes(r), r);
      if (c === 'ruecken') assert.notEqual(r, 'saddle-back');
    }
  assert.equal(id({ knee: 60 }, { severe: true }), 'stop');
  assert.equal(F.recommendFront({ left: 20, right: 0 }, { severe: true }).id, 'stop');
  assert.equal(F.complaintTips(['knie', 'ruecken', 'haende', 'sitz']).filter(Boolean).length, 4);
});

test('Maßänderung passt zur Empfehlung', () => {
  const change = (m) => F.recommendSide({ ...good, ...m }).change;
  assert.deepEqual(change({ knee: 45 }), { saddleHeight: 5 });
  assert.deepEqual(change({ knee: 20 }), { saddleHeight: -10 });
  assert.deepEqual(change({ kops: 0.1 }), { setback: 5 });
  assert.deepEqual(change({ kops: -0.1 }), { setback: -5 });
  assert.equal(change({ trunk: 40 }), undefined);
});

test('Schräglage des Handys, hoch und quer', () => {
  for (const g of [{ x: 0, y: -9.8, z: 0 }, { x: 9.8, y: 0, z: 0 }]) assert.deepEqual(F.tilt(g), { roll: 0, pitch: 0 });
  assert.equal(Math.round(F.tilt({ x: 9.77, y: 0.85, z: 0 }).roll), 5);
  assert.equal(Math.round(F.tilt({ x: 9.77, y: 0, z: -0.85 }).pitch), 5);
});

test('Startwert und Wiederholung', () => {
  assert.equal(F.startHeight(85), 751);
  assert.equal(F.startHeight(850), null);
  assert.equal(F.startHeight(NaN), null);
  assert.equal(F.repeatState([38]), 'again');
  assert.equal(F.repeatState([38, 41]), 'ok');
  assert.equal(F.repeatState([38, 42]), 'differs');
  assert.equal(F.repeatState([20, 38, 39]), 'ok');
});
