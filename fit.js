// Reine Rechenlogik. Punkte sind {x, y} in Bildpixeln (y nach unten), Zeiten in Sekunden.

export const KNEE = [33, 43]; // dynamisch, Pedal unten: doi.org/10.1249/JSR.0000000000000665
export const TRUNK = { komfort: [45, 55], sportlich: [30, 45] };
export const ELBOW = [10, 30];
export const KOPS = 0.06; // Anteil der Unterschenkellänge, etwa 2,5 cm; Faustregel
export const LEAN = 8; // Grad Unterschenkel-Neigung von vorn; Faustregel
export const LEAN_DIFF = 5;
const MIN_CYCLES = 5;

export const quantile = (list, q) => {
  const s = [...list].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  return s[Math.floor(i)] + (s[Math.ceil(i)] - s[Math.floor(i)]) * (i % 1);
};
export const median = (list) => quantile(list, 0.5);
const deg = (rad) => (rad * 180) / Math.PI;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/** Beugung am Punkt b: 0° = gestreckt. */
export function flexion(a, b, c) {
  const cos = ((a.x - b.x) * (c.x - b.x) + (a.y - b.y) * (c.y - b.y)) / (dist(a, b) * dist(b, c));
  return 180 - deg(Math.acos(Math.max(-1, Math.min(1, cos))));
}

/** Winkel aus den Punkten des Standbilds "Pedal unten". */
export const bottomAngles = (p) => ({
  knee: flexion(p.hip, p.knee, p.ankle),
  trunk: deg(Math.atan2(p.hip.y - p.shoulder.y, Math.abs(p.shoulder.x - p.hip.x))),
  elbow: flexion(p.shoulder, p.elbow, p.wrist),
});

/** Knie vor (+) oder hinter (−) der Pedalachse, als Anteil der Unterschenkellänge. */
export const kneeOverPedal = (p, dir, shank) => (dir * (p.kneeFront.x - p.pedal.x)) / shank;

/** Unterschenkel-Neigung von vorn in Grad: + = Knie außen, − = Knie innen. */
export const lean = (knee, ankle, outward) => deg(Math.atan2(outward * (knee.x - ankle.x), Math.abs(ankle.y - knee.y)));

const JOINTS = {
  left: { shoulder: 11, elbow: 13, wrist: 15, hip: 23, knee: 25, ankle: 27, heel: 29, foot: 31 },
  right: { shoulder: 12, elbow: 14, wrist: 16, hip: 24, knee: 26, ankle: 28, heel: 30, foot: 32 },
};
const pick = (lm, side) => Object.fromEntries(Object.entries(JOINTS[side]).map(([k, i]) => [k, lm[i]]));
const mid = (a, b, f = 0.5) => ({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f });

/** Fährt die Person im Bild nach rechts (+1) oder links (−1)? */
export const direction = (lm) => (lm[11].x + lm[12].x > lm[23].x + lm[24].x ? 1 : -1);
/** Wer nach rechts fährt, zeigt der Kamera die rechte Seite. */
const nearSide = (dir) => (dir > 0 ? 'right' : 'left');

export function sidePoints(lm, dir) {
  const { shoulder, elbow, wrist, hip, knee, ankle, heel, foot } = pick(lm, nearSide(dir));
  const shank = dist(knee, ankle);
  return {
    bottom: { shoulder, elbow, wrist, hip, knee, ankle },
    // Startvorschläge: Knievorderkante vor der Gelenkmitte, Pedalachse unter dem Fußballen.
    forward: { kneeFront: { x: knee.x + dir * 0.11 * shank, y: knee.y + 0.1 * shank }, pedal: mid(foot, heel, 0.25) },
  };
}

/**
 * Index des Höchstpunkts je Umdrehung, auch zwischen zwei Bildern (x,5). Nimmt die Mitte des oberen Bereichs statt des größten
 * Einzelwerts, weil der Fuß dort kaum steigt und Messrauschen den Höchstwert verschiebt.
 */
export function peaks(values, minTravel) {
  const known = values.filter((v) => v !== null);
  if (known.length < 5) return [];
  const lo = quantile(known, 0.05);
  const range = quantile(known, 0.95) - lo;
  if (range < minTravel) return [];
  const found = [];
  let top = [];
  let last = 0;
  const close = () => {
    const first = top[0];
    const end = top.at(-1);
    const whole = top.length && first > 0 && end < values.length - 1 && !values.slice(first - 1, end + 2).includes(null);
    if (whole) found.push((first + end) / 2);
    top = [];
  };
  values.forEach((v, i) => {
    if (v === null) return;
    if (v < lo + 0.4 * range) { if (top.length) close(); } else if (v > lo + 0.8 * range) top.push(i);
    last = i;
  });
  if (top.length && values[last] < lo + 0.8 * range) close();
  return found;
}

/** Einzelne fehlende Bilder aus den Nachbarn ergänzen. */
const fillGaps = (frames) => frames.map((f, i) => {
  const a = frames[i - 1]?.lm;
  const b = frames[i + 1]?.lm;
  return f.lm || !a || !b ? f : { t: f.t, lm: a.map((p, n) => ({ ...mid(p, b[n]), visibility: 0 })) };
});
const between = (value) => (i) => (value(Math.floor(i)) + value(Math.ceil(i))) / 2;
const closest = (idx, value, target) => idx.reduce((a, b) => (Math.abs(value(b) - target) < Math.abs(value(a) - target) ? b : a));

/** frames: [{t, lm}] mit lm = 33 MediaPipe-Punkte in Pixeln oder null. */
export function analyzeSide(frames, minCycles = MIN_CYCLES) {
  const seen = frames.filter((f) => f.lm);
  if (seen.length < frames.length * 0.6 || !seen.length) return { error: 'person' };
  frames = fillGaps(frames);
  const dir = Math.sign(seen.reduce((s, f) => s + direction(f.lm), 0)) || 1;
  const joints = frames.map((f) => f.lm && pick(f.lm, nearSide(dir)));
  const shank = median(joints.filter(Boolean).map((j) => dist(j.knee, j.ankle)));
  const travel = 0.4 * shank;
  const bottoms = peaks(joints.map((j) => j && (j.foot.y + j.heel.y) / 2), travel);
  const fronts = peaks(joints.map((j) => j && dir * (j.foot.x + j.heel.x) / 2), travel);
  if (bottoms.length < minCycles || fronts.length < minCycles) return { error: 'cycles', cycles: bottoms.length };

  const kneeAt = (i) => bottomAngles(joints[i]).knee;
  const kopsAt = (i) => kneeOverPedal(sidePoints(frames[i].lm, dir).forward, dir, shank);
  const knees = bottoms.map(between(kneeAt));
  const all = seen.map((f) => bottomAngles(pick(f.lm, nearSide(dir))));
  const knee = median(knees);
  const spread = median(knees.map((k) => Math.abs(k - knee)));
  if (spread > 4) return { error: 'spread' };
  const kopsMid = median(fronts.map(between(kopsAt)));
  const step = (frames.at(-1).t - frames[0].t) / (frames.length - 1);
  const warnings = [];
  if (median(seen.map((f) => Math.min(...['hip', 'knee', 'ankle'].map((k) => pick(f.lm, nearSide(dir))[k].visibility ?? 1)))) < 0.5) warnings.push('hidden');
  if (median(seen.map(({ lm }) => (Math.abs(lm[11].x - lm[12].x) + Math.abs(lm[23].x - lm[24].x)) / 2 / dist(lm[11], lm[23]))) > 0.3) warnings.push('oblique');
  return {
    dir, shank, knee, warnings,
    trunk: median(all.map((a) => a.trunk)),
    elbow: median(all.map((a) => a.elbow)),
    kops: kopsMid,
    cycles: bottoms.length,
    cadence: Math.round(60 / median(bottoms.slice(1).map((b, i) => (b - bottoms[i]) * step))),
    bottomT: frames[closest(bottoms.map(Math.floor), kneeAt, knee)].t,
    forwardT: frames[closest(fronts.map(Math.floor), kopsAt, kopsMid)].t,
  };
}

export const outwardOf = (lm, side) => (Math.sign(lm[27].x - lm[28].x) || 1) * (side === 'left' ? 1 : -1);

export function analyzeFront(frames, minCycles = MIN_CYCLES) {
  const seen = frames.filter((f) => f.lm);
  if (seen.length < frames.length * 0.6 || !seen.length) return { error: 'person' };
  frames = fillGaps(frames);
  const legs = {};
  for (const side of ['left', 'right']) {
    const joints = frames.map((f) => f.lm && pick(f.lm, side));
    const shank = median(joints.filter(Boolean).map((j) => dist(j.knee, j.ankle)));
    const y = joints.map((j) => j && j.ankle.y);
    const bottoms = peaks(y, 0.3 * shank);
    if (bottoms.length < minCycles) return { error: 'cycles', cycles: bottoms.length };
    const known = y.filter((v) => v !== null);
    const lo = quantile(known, 0.05);
    const range = quantile(known, 0.95) - lo;
    // Mitte der Abwärtsbewegung: Fuß sinkt und ist auf halber Höhe.
    const down = y.map((_, i) => i).filter((i) => i > 0 && y[i] !== null && y[i - 1] !== null && y[i] > y[i - 1]
      && Math.abs((y[i] - lo) / range - 0.5) < 0.25);
    if (down.length < minCycles) return { error: 'cycles', cycles: down.length };
    const value = (i) => lean(joints[i].knee, joints[i].ankle, outwardOf(frames[i].lm, side));
    const values = down.map(value);
    const angle = median(values);
    if (median(values.map((v) => Math.abs(v - angle))) > 5) return { error: 'spread' };
    legs[side] = { angle, t: frames[closest(down, value, angle)].t };
  }
  return { left: legs.left.angle, right: legs.right.angle, leftT: legs.left.t, rightT: legs.right.t, warnings: [] };
}

/** Startwert Tretlagermitte bis Satteloberkante (Faustformel), Schrittlänge in cm, Ergebnis in mm. */
export const startHeight = (inseamCm) => (inseamCm >= 60 && inseamCm <= 105 ? Math.round(inseamCm * 8.83) : null);

/** Schräglage des Handys in Grad aus der Schwerkraft, egal ob hoch oder quer: roll = seitlich gekippt, pitch = nach vorn/hinten. */
export const tilt = ({ x, y, z }) => ({
  roll: deg(Math.atan2(Math.min(Math.abs(x), Math.abs(y)), Math.max(Math.abs(x), Math.abs(y)))),
  pitch: deg(Math.atan2(Math.abs(z), Math.hypot(x, y))),
});

/** Zwei Messungen ohne Umbau dazwischen müssen auf 3° übereinstimmen. */
export function repeatState(knees) {
  if (knees.length < 2) return 'again';
  return Math.abs(knees.at(-1) - knees.at(-2)) <= 3 ? 'ok' : 'differs';
}

const GOOD = 'Gut belegt';
const RULE = 'Erfahrungswert';

/** Genau eine Empfehlung. complaints: Teilmenge von knie, ruecken, haende, sitz. */
export function recommendSide(m, { style = 'komfort', complaints = [], severe = false } = {}) {
  if (severe) return STOP;
  const has = (c) => complaints.includes(c);
  const relief = has('ruecken') || has('haende');
  const off = Math.max(KNEE[0] - m.knee, m.knee - KNEE[1]);
  if (off > 0) {
    const up = m.knee > KNEE[1];
    const step = off > 6 ? 10 : 5;
    return {
      change: { saddleHeight: up ? step : -step },
      id: up ? 'saddle-up' : 'saddle-down', evidence: GOOD,
      title: `Sattel ${step} mm ${up ? 'höher' : 'tiefer'}`,
      why: up ? 'Dein Knie ist unten noch zu stark gebeugt.' : 'Dein Bein ist unten zu gestreckt.',
    };
  }
  if (Math.abs(m.kops) > KOPS && !(m.kops > 0 && has('ruecken'))) {
    const back = m.kops > 0;
    return {
      change: { setback: back ? 5 : -5 },
      id: back ? 'saddle-back' : 'saddle-forward', evidence: 'Nur Startwert, nicht wissenschaftlich gesichert',
      title: `Sattel 5 mm nach ${back ? 'hinten' : 'vorn'}`,
      why: `Dein Knie steht deutlich ${back ? 'vor' : 'hinter'} der Pedalachse. Danach prüft die App die Sattelhöhe erneut.`,
    };
  }
  const [low, high] = TRUNK[style];
  const higher = (why) => ({ id: 'bar-up', evidence: RULE, title: 'Lenker 5–10 mm höher', why: `${why} Geht das nicht, hilft ein kürzerer oder steilerer Vorbau.` });
  const nearer = (why) => ({ id: 'bar-near', evidence: RULE, title: 'Lenker näher: Vorbau 10 mm kürzer', why });
  if (m.trunk < low) return higher('Dein Oberkörper ist tiefer als für diese Haltung vorgesehen.');
  if (m.elbow < ELBOW[0]) return nearer('Deine Arme sind fast gestreckt.');
  if (relief && m.trunk < TRUNK.komfort[1]) return higher('Die Winkel passen, aber eine aufrechtere Haltung entlastet Rücken, Nacken und Hände.');
  if (relief) {
    return { id: 'check', evidence: RULE, title: 'Nichts verstellen', why: 'Du sitzt schon aufrecht. Bleiben die Beschwerden, lass die Position von Fachleuten ansehen.' };
  }
  if (m.trunk > high) return { id: 'bar-down', evidence: RULE, title: 'Lenker 5 mm tiefer – nur wenn du sportlicher sitzen willst', why: 'Du sitzt aufrechter als für diese Haltung üblich. Fühlt es sich gut an, lass es so.' };
  if (m.elbow > ELBOW[1]) return { id: 'bar-far', evidence: RULE, title: 'Lenker weiter weg: Vorbau 10 mm länger – nur wenn du dich eingeengt fühlst', why: 'Deine Arme sind stark gebeugt. Lockere Ellbogen sind gut, zu viel deutet auf wenig Platz hin.' };
  return { id: 'ok', evidence: GOOD, title: 'Seitenansicht passt', why: 'Alle Werte liegen im Zielbereich. Weiter mit der Frontansicht.' };
}

export const STOP = {
  id: 'stop', evidence: '', title: 'Heute nichts mehr verstellen',
  why: 'Bei Taubheit, starken oder anhaltenden Schmerzen brich ab und lass es ärztlich abklären.',
};

export function recommendFront(m, { severe = false } = {}) {
  if (severe) return STOP;
  const evidence = 'Faustregel, keine gesicherten Grenzwerte';
  const notes = [];
  for (const [key, name] of [['left', 'Linkes'], ['right', 'Rechtes']]) {
    if (Math.abs(m[key]) > LEAN) notes.push(`${name} Knie läuft nach ${m[key] < 0 ? 'innen' : 'außen'}.`);
  }
  if (Math.abs(m.left - m.right) > LEAN_DIFF) notes.push('Links und rechts unterscheiden sich deutlich.');
  if (!notes.length) return { id: 'ok', evidence, title: 'Frontansicht unauffällig', why: 'Beide Knie laufen ruhig über den Füßen.' };
  return { id: 'front', evidence, title: 'Schuhplatten prüfen', why: `${notes.join(' ')} Vergleiche Position und Drehung beider Schuhplatten, sitz mittig und miss danach die Sattelhöhe erneut.` };
}

/** Zusätzliche Prüfpunkte zu den angegebenen Beschwerden. */
export function complaintTips(complaints) {
  const tips = {
    knie: 'Knie: erst die Sattelhöhe klären, danach die Schuhplatten.',
    ruecken: 'Rücken/Nacken: Lenker nicht tiefer oder weiter weg stellen.',
    haende: 'Hände: Prüfe, dass die Sattelnase nicht nach unten zeigt. Ellbogen locker lassen, Griffposition wechseln.',
    sitz: 'Sitzbereich: Sattel waagerecht stellen. Bleibt der Druck bei passender Höhe, liegt es oft an Sattelform oder -breite.',
  };
  return complaints.map((c) => tips[c]);
}
