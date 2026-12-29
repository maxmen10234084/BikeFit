import * as F from './fit.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v, digits = 0) => v.toFixed(digits).replace('.', ',').replace(/^-/, '−');
const chosen = (name) => document.querySelector(`input[name=${name}]:checked`).value;

// ---------- Speicher ----------
const KEY = 'bikefit';
let store = { setup: {}, entries: [], knees: [], baseline: false };
try { store = { ...store, ...JSON.parse(localStorage.getItem(KEY)) }; } catch { /* privater Modus: ohne Speicher weiter */ }
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(store)); return true; } catch { return false; }
}

// ---------- Navigation ----------
function show(view) {
  if (view !== 'measure') { closeLive(); if (pairing) { stopPairing(); panel('choose'); } }
  for (const s of document.querySelectorAll('main > section')) s.hidden = s.id !== view;
  for (const b of document.querySelectorAll('nav button')) b.toggleAttribute('aria-current', b.dataset.view === view);
  if (view === 'log') renderLog();
  if (view === 'measure') { renderRound(); getDetector(); } // schon laden, während du aufbaust
  scrollTo(0, 0);
}
document.addEventListener('click', (e) => { const v = e.target.closest?.('[data-view]')?.dataset.view; if (v) show(v); });
function panel(name) {
  for (const id of ['choose', 'pair', 'live', 'busy', 'check', 'result']) $(id).hidden = id !== name;
}
function renderRound() {
  const front = chosen('angle') === 'front';
  $('round').textContent = front || store.baseline ? ''
    : store.knees.length ? 'Jetzt die zweite Messung, ohne vorher etwas zu verstellen.'
      : 'Zum Start misst du zweimal, ohne etwas zu verstellen. So sehen wir, ob der Aufbau zuverlässig ist.';
}
document.querySelectorAll('input[name=angle]').forEach((i) => i.addEventListener('change', renderRound));
document.querySelectorAll('input[name=style]').forEach((i) => {
  i.checked = i.value === (store.style ?? 'komfort');
  i.addEventListener('change', () => { store.style = i.value; save(); });
});

// ---------- Display wach halten ----------
let wakeLock = null;
async function keepAwake() {
  if (document.hidden || (wakeLock && !wakeLock.released) || ($('measure').hidden && $('phone').hidden)) return;
  wakeLock = await navigator.wakeLock?.request('screen').catch(() => null) ?? null;
}
document.addEventListener('click', keepAwake);
document.addEventListener('visibilitychange', keepAwake); // iOS beendet die Sperre beim Verlassen der Seite
const visible = () => new Promise((resolve) => {
  if (!document.hidden) { resolve(); return; }
  document.addEventListener('visibilitychange', resolve, { once: true });
});

// ---------- Erkennung ----------
let detectorPromise;
/** Liefert null, wenn die Erkennung auf diesem Gerät nicht läuft. */
function getDetector() {
  detectorPromise ??= (async () => {
    const { FilesetResolver, PoseLandmarker } = await import('./vendor/vision_bundle.mjs');
    const files = await FilesetResolver.forVisionTasks(new URL('vendor/wasm', document.baseURI).href);
    return PoseLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: 'vendor/pose_landmarker_full.task', delegate: 'CPU' },
      canvas: document.createElement('canvas'), // sonst OffscreenCanvas, das nicht jedes WebKit mit WebGL anbietet
      runningMode: 'IMAGE', numPoses: 1, // VIDEO verfolgt Punkte von Bild zu Bild und driftet am schnellen Bein um bis zu 15°
    });
  })();
  return detectorPromise.catch((error) => {
    console.error(error);
    detectorPromise = undefined; // nächster Versuch darf neu laden
    return null;
  });
}
function detect(detector, source) {
  const result = detector.detect(source);
  const lm = result.landmarks[0];
  result.close?.();
  return lm ? lm.map((p) => ({ x: p.x * source.width, y: p.y * source.height, visibility: p.visibility })) : null;
}

// ---------- Video ----------
const clip = $('clip');
const picture = el('canvas');
let cancelled = false;
const once = (target, good, ms) => new Promise((resolve, reject) => {
  const done = (fn, v) => () => { clearTimeout(timer); target.removeEventListener(good, ok); target.removeEventListener('error', bad); fn(v); };
  const ok = done(resolve);
  const bad = done(reject, new Error('video'));
  const timer = setTimeout(bad, ms);
  target.addEventListener(good, ok);
  target.addEventListener('error', bad);
});
async function openClip(blob) {
  if (clip.src) URL.revokeObjectURL(clip.src);
  const ready = once(clip, 'loadeddata', 20000);
  clip.src = URL.createObjectURL(blob);
  clip.load();
  clip.play().then(() => clip.pause(), () => {}); // Safari liefert Bilder erst nach play()
  await ready;
  clip.pause();
  if (!Number.isFinite(clip.duration)) { // Aufnahmen aus dem Browser kennen ihre Länge oft nicht
    const known = once(clip, 'durationchange', 10000);
    clip.currentTime = 1e7;
    await known;
  }
  if (!clip.videoWidth || !Number.isFinite(clip.duration)) throw new Error('video');
}
async function seekTo(t) {
  const ready = once(clip, 'seeked', 8000);
  clip.currentTime = t;
  await ready;
}
async function drawAt(t, canvas) {
  await visible(); // im Hintergrund liefert Safari keine Bilder
  t = Math.min(Math.max(0, t), Math.max(0, clip.duration - 0.05));
  if (Math.abs(clip.currentTime - t) > 0.001 || clip.seeking) {
    await seekTo(t).catch(() => seekTo(t));
  }
  const scale = Math.min(1, 1280 / Math.max(clip.videoWidth, clip.videoHeight));
  canvas.width = Math.round(clip.videoWidth * scale);
  canvas.height = Math.round(clip.videoHeight * scale);
  canvas.getContext('2d').drawImage(clip, 0, 0, canvas.width, canvas.height);
}

const ERRORS = {
  person: 'Die App hat dich im Video nicht zuverlässig erkannt. Ganzer Körper im Bild, helles Licht, keine zweite Person?',
  cycles: 'Zu wenige gleichmäßige Kurbelumdrehungen erkannt. Bitte 30 Sekunden am Stück treten und das Handy fest hinstellen.',
  spread: 'Die Werte schwanken zu stark. Handy fest hinstellen, ruhig und gleichmäßig treten, enge Kleidung tragen.',
};
const WARNINGS = {
  hidden: 'Hüfte, Knie oder Knöchel sind zum Teil verdeckt. Prüfe die Punkte besonders genau.',
  oblique: 'Die Kamera steht vermutlich schräg. Stell sie genau seitlich zum Rad, sonst sind die Winkel falsch.',
};
const MANUAL = ' Du kannst neu filmen oder unten von Hand messen: Bild suchen und Punkte selbst setzen.';

let lastVideo = null;
async function analyze(blob, angle) {
  lastVideo = blob;
  $('again').hidden = false;
  $('message').textContent = '';
  cancelled = false;
  panel('busy');
  $('progress').value = 0;
  $('busy-text').textContent = 'Video und Erkennung werden geladen';
  try {
    await openClip(blob);
  } catch {
    panel('choose');
    $('message').textContent = 'Dieses Video lässt sich nicht öffnen. Schalte den Stromsparmodus aus und tippe auf „Letztes Video noch einmal auswerten“. Hilft das nicht, nimm neu auf.';
    return;
  }
  try {
    const detector = await getDetector();
    let result = { error: 'model' };
    if (detector) {
      const run = angle === 'side' ? F.analyzeSide : F.analyzeFront;
      const start = Math.max(0, clip.duration / 2 - 5);
      const count = Math.floor(Math.min(20, clip.duration - start) * 30);
      const enough = 180; // 6 s reichen meist; sonst weitersuchen, bis 10 s am Stück brauchbar sind
      let frames = [];
      for (let i = 0; i < count; i++) {
        if (cancelled) { panel('choose'); return; }
        const t = start + i / 30;
        await drawAt(t, picture);
        frames.push({ t, lm: detect(detector, picture) });
        const total = i < enough ? Math.min(enough, count) : count;
        $('progress').value = (i + 1) / total;
        $('busy-text').textContent = i < enough ? `Analyse läuft: ${Math.round(((i + 1) / total) * 100)} %` : 'Noch nicht eindeutig, ich prüfe mehr vom Video';
        if (i + 1 >= enough && (i + 1) % 30 === 0) {
          frames = frames.slice(-300);
          result = run(frames, 6);
          if (!result.error) break;
        }
        if (i % 5 === 0) await wait(0); // Abbrechen muss ankommen
      }
      if (result.error) result = run(frames);
    }
    if (cancelled) { panel('choose'); return; }
    await openCheck(result, angle, detector);
  } catch (error) {
    console.error(error);
    await openCheck({ error: 'model' }, angle, null).catch(() => {
      panel('choose');
      $('message').textContent = 'Die Analyse ist fehlgeschlagen. Bitte lade die Seite neu und versuche es mit einem neuen Video.';
    });
  }
}
$('again').addEventListener('click', () => analyze(lastVideo, chosen('angle')));
$('cancel').addEventListener('click', () => {
  cancelled = true;
  if (remoteAngle) { closeLive(); panel('choose'); }
});
$('file').addEventListener('change', (e) => {
  const [file] = e.target.files;
  e.target.value = '';
  if (file) analyze(file, chosen('angle'));
});

// ---------- Punkte prüfen ----------
const NAMES = {
  shoulder: 'Schulter', elbow: 'Ellbogen', wrist: 'Handgelenk', hip: 'Hüfte', knee: 'Knie', ankle: 'Knöchel',
  kneeFront: 'Knie vorn, unter der Kniescheibe', pedal: 'Pedalachse',
};
const TEMPLATE = { // Anteile des Bildes, wenn nichts erkannt wurde
  bottom: { shoulder: [0.6, 0.2], elbow: [0.68, 0.32], wrist: [0.75, 0.4], hip: [0.4, 0.38], knee: [0.52, 0.58], ankle: [0.48, 0.8] },
  forward: { kneeFront: [0.6, 0.5], pedal: [0.6, 0.72] },
  left: { knee: [0.6, 0.5], ankle: [0.6, 0.75] },
  right: { knee: [0.4, 0.5], ankle: [0.4, 0.75] },
};
const LINES = [['wrist', 'elbow'], ['elbow', 'shoulder'], ['shoulder', 'hip'], ['hip', 'knee'], ['knee', 'ankle']];
let session;

function shotPoints(kind, lm) {
  if (kind === 'left' || kind === 'right') {
    const o = kind === 'left' ? 0 : 1;
    return { knee: lm[25 + o], ankle: lm[27 + o] };
  }
  return F.sidePoints(lm, session.auto?.dir ?? F.direction(lm))[kind];
}

async function openCheck(result, angle, detector) {
  const auto = result.error ? null : result;
  session = { angle, auto, detector, shots: {} };
  $('message').textContent = result.error
    ? (ERRORS[result.error] ?? 'Die automatische Erkennung läuft auf diesem Gerät gerade nicht.') + MANUAL
    : result.warnings.map((w) => WARNINGS[w]).join(' ');
  $('shots').replaceChildren();
  $('check-message').textContent = '';
  for (const box of $('complaints').querySelectorAll('input')) box.checked = false;
  panel('check');
  const middle = clip.duration / 2;
  const list = angle === 'side'
    ? [['bottom', 'Pedal ganz unten', 'Vorderes Bein: Pedal am tiefsten Punkt', auto?.bottomT],
      ['forward', 'Pedal ganz vorn', 'Kurbel waagerecht nach vorn. Ein Punkt vorn unter die Kniescheibe, einer auf die Pedalachse', auto?.forwardT]]
    : [['left', 'Linkes Bein', 'Dein linkes Bein in der Abwärtsbewegung, Pedal auf halber Höhe', auto?.leftT],
      ['right', 'Rechtes Bein', 'Dein rechtes Bein in der Abwärtsbewegung, Pedal auf halber Höhe', auto?.rightT]];
  for (const [kind, title, help, t] of list) await buildShot(kind, title, help, t ?? middle);
}

async function buildShot(kind, title, help, t) {
  const shot = { kind, t, points: {}, manual: !session.auto, crop: null, unset: new Set() };
  session.shots[kind] = shot;
  const source = el('canvas');
  const view = el('canvas', { className: 'picture' });
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const loupe = el('canvas', { className: 'loupe', width: 220, height: 220, hidden: true });
  const frame = el('div', { className: 'frame' }, view, svg, loupe);
  const reading = el('p', { className: 'reading' });
  const slider = el('input', { type: 'range', min: 0, max: clip.duration, step: 0.01, value: t });
  slider.setAttribute('aria-label', `Bild wählen: ${title}`);
  const buttons = {};
  let active = Object.keys(TEMPLATE[kind])[0];

  const place = () => {
    const c = shot.crop;
    for (const [name, b] of Object.entries(buttons)) {
      const p = shot.points[name];
      b.style.left = `${((p.x - c.x) / c.w) * 100}%`;
      b.style.top = `${((p.y - c.y) / c.h) * 100}%`;
      b.classList.toggle('active', name === active);
    }
    svg.setAttribute('viewBox', `${c.x} ${c.y} ${c.w} ${c.h}`);
    svg.replaceChildren(...LINES.filter(([a, b]) => shot.points[a] && shot.points[b]).map(([a, b]) => {
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      for (const [k, v] of Object.entries({ x1: shot.points[a].x, y1: shot.points[a].y, x2: shot.points[b].x, y2: shot.points[b].y })) line.setAttribute(k, v);
      return line;
    }));
    reading.textContent = shot.unset.size ? `Noch setzen: ${[...shot.unset].map((n) => NAMES[n]).join('; ')}` : shotText(shot);
  };
  const move = (name, dx, dy) => {
    const p = shot.points[name];
    shot.unset.delete(name);
    shot.points[name] = { x: Math.max(0, Math.min(source.width, p.x + dx)), y: Math.max(0, Math.min(source.height, p.y + dy)) };
    place();
  };
  const magnify = (name) => {
    const p = shot.points[name];
    const r = shot.crop.w * 0.07;
    const c = loupe.getContext('2d');
    c.fillRect(0, 0, 220, 220);
    c.drawImage(source, p.x - r, p.y - r, 2 * r, 2 * r, 0, 0, 220, 220);
    c.strokeStyle = '#ff5a36'; c.lineWidth = 3;
    c.strokeRect(109, 80, 2, 60); c.strokeRect(80, 109, 60, 2);
    const left = p.x > shot.crop.x + shot.crop.w / 2;
    loupe.style.left = left ? '4px' : 'auto';
    loupe.style.right = left ? 'auto' : '4px';
  };
  for (const name of Object.keys(TEMPLATE[kind])) {
    const b = el('button', { type: 'button', className: 'point', title: NAMES[name] });
    b.setAttribute('aria-label', `${NAMES[name]}, mit Pfeiltasten verschieben`);
    let last = null;
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      b.focus({ preventScroll: true });
      b.setPointerCapture(e.pointerId);
      last = e; active = name; loupe.hidden = false; place(); magnify(name);
    });
    b.addEventListener('pointermove', (e) => {
      if (!last) return;
      const k = shot.crop.w / view.clientWidth;
      move(name, (e.clientX - last.clientX) * k, (e.clientY - last.clientY) * k);
      last = e; magnify(name);
    });
    for (const end of ['pointerup', 'pointercancel']) b.addEventListener(end, () => { last = null; loupe.hidden = true; });
    b.addEventListener('focus', () => { active = name; place(); });
    b.addEventListener('keydown', (e) => {
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (d) { e.preventDefault(); move(name, ...d); }
    });
    buttons[name] = b;
    frame.append(b);
  }

  const load = async (time) => {
    await drawAt(time, source);
    shot.t = time;
    const lm = session.detector && detect(session.detector, source);
    if (lm) { shot.points = shotPoints(kind, lm); shot.unset.clear(); }
    else if (!shot.points[active]) {
      shot.points = Object.fromEntries(Object.entries(TEMPLATE[kind]).map(([n, [x, y]]) => [n, { x: x * source.width, y: y * source.height }]));
      shot.unset = new Set(Object.keys(shot.points)); // Vorlage, noch kein Messwert
    }
    shot.outward = lm ? F.outwardOf(lm, kind) : (kind === 'left' ? 1 : -1);
    shot.auto = { ...shot.points };
    // Auf den Körper zoomen, damit ein Fingertipp genau genug ist.
    const all = Object.values(shot.points);
    const span = (k) => Math.max(...all.map((p) => p[k])) - Math.min(...all.map((p) => p[k]));
    const size = lm ? Math.max(span('x'), span('y'), 60) * (kind === 'bottom' ? 1.4 : 2) : Infinity;
    const w = Math.min(source.width, size);
    const h = Math.min(source.height, size);
    const at = (k, len, max) => Math.max(0, Math.min(max - len, Math.min(...all.map((p) => p[k])) + span(k) / 2 - len / 2));
    shot.crop = { x: at('x', w, source.width), y: at('y', h, source.height), w, h };
    view.width = 1000; view.height = Math.round((1000 * h) / w);
    view.getContext('2d').drawImage(source, shot.crop.x, shot.crop.y, w, h, 0, 0, view.width, view.height);
    place();
  };
  // Bilder nacheinander laden: beide Standbilder teilen sich ein Video.
  const seek = (time) => {
    shot.manual = true;
    slider.value = time;
    queue = queue.then(() => load(Number(slider.value))).catch(() => { $('check-message').textContent = 'Dieses Bild lässt sich nicht laden. Bitte ein anderes wählen.'; });
  };
  slider.addEventListener('change', () => seek(slider.value));
  const step = (d, label) => { const b = el('button', { type: 'button', textContent: d < 0 ? '‹' : '›', onclick: () => seek(Number(slider.value) + d / 30) }); b.setAttribute('aria-label', label); return b; };
  const nudge = [['←', -1, 0, 'links'], ['↑', 0, -1, 'oben'], ['↓', 0, 1, 'unten'], ['→', 1, 0, 'rechts']].map(([textContent, dx, dy, word]) => {
    const b = el('button', { type: 'button', textContent, onclick: () => move(active, dx, dy) });
    b.setAttribute('aria-label', `Punkt nach ${word}`);
    return b;
  });
  $('shots').append(el('div', { className: 'shot' }, el('h4', { textContent: title }), el('p', { className: 'hint', textContent: help }),
    frame, reading, el('div', { className: 'nudge' }, ...nudge),
    el('p', { className: 'hint', textContent: 'Falsches Bild? Hier ein anderes suchen (zählt dann als Handmessung):' }),
    el('div', { className: 'time' }, step(-1, 'Ein Bild zurück'), slider, step(1, 'Ein Bild vor'))));
  await load(t);
}
let queue = Promise.resolve();

/** Wert eines Standbilds; automatisch gemessen gilt der Median plus deine Korrektur. */
function shotValues(shot) {
  const { auto } = session;
  const measure = (p) => {
    if (shot.kind === 'bottom') return F.bottomAngles(p);
    if (shot.kind === 'forward') {
      const b = session.shots.bottom.points;
      const dir = auto?.dir ?? (b.shoulder.x >= b.hip.x ? 1 : -1);
      return { kops: F.kneeOverPedal(p, dir, auto?.shank ?? Math.hypot(b.knee.x - b.ankle.x, b.knee.y - b.ankle.y)) };
    }
    return { [shot.kind]: F.lean(p.knee, p.ankle, shot.outward) };
  };
  const now = measure(shot.points);
  if (shot.manual) return now;
  const before = measure(shot.auto);
  return Object.fromEntries(Object.keys(now).map((k) => [k, auto[k] + now[k] - before[k]]));
}
const kopsText = (v) => (Math.abs(v) <= F.KOPS ? 'im Lot' : v > 0 ? 'Knie davor' : 'Knie dahinter');
const leanText = (v) => (Math.abs(v) < 0.5 ? 'gerade' : `${num(Math.abs(v))}° ${v > 0 ? 'außen' : 'innen'}`);
function shotText(shot) {
  const v = shotValues(shot);
  if (shot.kind === 'bottom') return `Knie ${num(v.knee)}° · Rumpf ${num(v.trunk)}° · Ellbogen ${num(v.elbow)}°`;
  if (shot.kind === 'forward') return `Knie zur Pedalachse: ${kopsText(v.kops)}`;
  return `Unterschenkel: ${leanText(v[shot.kind])}`;
}

// ---------- Ergebnis ----------
function valueCards(m, style) {
  const card = (label, text, ok, target) => el('div', {}, label,
    el('strong', { textContent: text, className: ok === null ? '' : ok ? 'good' : 'bad' }),
    el('small', { textContent: ok === null ? target : `${ok ? '✓ passt' : '✗ außerhalb'} · ${target}` }));
  const range = (label, v, [lo, hi]) => card(label, Number.isFinite(v) ? `${num(v)}°` : '–', Number.isFinite(v) ? v >= lo && v <= hi : null, `Ziel ${lo}–${hi}°`);
  if ('left' in m) {
    return [['Linkes Knie', m.left], ['Rechtes Knie', m.right]].map(([l, v]) => card(l, Number.isFinite(v) ? leanText(v) : '–', Number.isFinite(v) ? Math.abs(v) <= F.LEAN : null, `Faustregel bis ${F.LEAN}°`));
  }
  const cards = [range('Knie, Pedal unten', m.knee, F.KNEE), range('Rumpf', m.trunk, F.TRUNK[style]), range('Ellbogen', m.elbow, F.ELBOW)];
  if ('kops' in m) cards.push(card('Knie über Pedal', kopsText(m.kops), Math.abs(m.kops) <= F.KOPS, 'grober Startwert'));
  return cards;
}

$('complaints').addEventListener('change', (e) => {
  if (!e.target.checked) return;
  for (const b of $('complaints').querySelectorAll('input')) {
    if (e.target.value === 'keine' ? b !== e.target : b.value === 'keine') b.checked = false;
  }
});
$('evaluate').addEventListener('click', () => {
  const ticked = [...$('complaints').querySelectorAll('input:checked')].map((b) => b.value);
  if (!ticked.length) { $('check-message').textContent = 'Bitte gib noch an, ob du Beschwerden hast.'; return; }
  const shots = Object.values(session.shots);
  if (shots.some((s) => s.unset.size)) { $('check-message').textContent = 'Bitte setze erst alle Punkte auf die Gelenke. Unter jedem Bild steht, welche noch fehlen.'; return; }
  const m = Object.assign({}, ...shots.map(shotValues));
  if (!Object.values(m).every(Number.isFinite)) { $('check-message').textContent = 'Zwei Punkte liegen aufeinander. Bitte setze alle Punkte.'; return; }
  const severe = ticked.includes('severe');
  const complaints = ticked.filter((c) => c !== 'severe' && c !== 'keine');
  const style = chosen('style');
  const manual = shots.some((s) => s.manual);
  let rec;
  const oblique = session.auto?.warnings.includes('oblique') && !session.shots.bottom.manual;
  if (session.angle === 'front') rec = F.recommendFront(m, { severe });
  else if (oblique && !severe) rec = { id: 'oblique', evidence: '', title: 'Kamera gerade stellen, dann neu messen', why: 'Das Handy stand schräg zum Rad. Die Winkel wären falsch, deshalb gibt es keine Einstell-Empfehlung. Steht es sicher genau seitlich? Dann verschiebe beim nächsten Prüfen unter „Pedal ganz unten“ den Regler zum tiefsten Pedalpunkt, das zählt als Handmessung.' };
  else {
    rec = F.recommendSide(m, { style, complaints, severe });
    if (!store.baseline && !oblique) {
      store.knees.push(m.knee);
      const state = F.repeatState(store.knees);
      if (state === 'ok') store.baseline = true;
      else if (!severe) {
        rec = state === 'again'
          ? { id: 'again', evidence: '', title: 'Noch einmal messen, nichts verstellen', why: 'Stimmen beide Messungen überein, bekommst du die erste Empfehlung.' }
          : { id: 'differs', evidence: '', title: 'Messung noch nicht zuverlässig', why: `Die letzten beiden Kniewinkel liegen ${num(Math.abs(store.knees.at(-1) - store.knees.at(-2)))}° auseinander, erlaubt sind 3°. Steht das Handy fest, waagerecht und genau seitlich? Sitzen die Punkte auf den Gelenken? Dann miss noch einmal, ohne etwas zu verstellen.` };
      }
    }
  }
  const previous = store.entries.find((e) => e.angle === session.angle);
  store.entries.unshift({ date: new Date().toISOString(), angle: session.angle, m, style, manual, complaints, severe, setup: { ...store.setup }, advice: rec.title });
  const stored = save();

  const advice = $('advice');
  advice.replaceChildren(el('h3', { textContent: rec.title }), el('p', { textContent: rec.why }));
  if (rec.evidence) advice.append(el('p', { className: 'hint', textContent: `Grundlage: ${rec.evidence}.` }));
  if (manual) advice.append(el('p', { className: 'hint', textContent: 'Handmessung an einem Einzelbild, daher ungenauer.' }));
  if (rec.id.startsWith('saddle') || rec.id.startsWith('bar')) advice.append(el('p', { textContent: `Nur diese eine Sache ändern, dann neu messen. ${rec.change ? '„Erledigt“ passt dein eingetragenes Maß an.' : 'Neues Maß im Protokoll eintragen.'} Mindesteinstecktiefe und Drehmoment beachten.` }));
  if (rec.change) {
    advice.append(el('button', { type: 'button', className: 'primary', textContent: 'Erledigt – neu messen', onclick: () => {
      for (const [key, mm] of Object.entries(rec.change)) if (store.setup[key]) store.setup[key] = String(Number(store.setup[key]) + mm);
      save();
      fillSetup();
      restart();
    } }));
  }
  if (rec.id !== 'stop') for (const tip of F.complaintTips(complaints)) advice.append(el('p', { textContent: tip }));
  if (!stored) advice.append(el('p', { className: 'bad', textContent: 'Speichern nicht möglich (privater Modus?). Notiere dir die Werte.' }));
  $('result-values').replaceChildren(...valueCards(m, style));
  $('compare').replaceChildren(...(previous ? [compareTable(previous.m, m)] : []));
  $('message').textContent = '';
  if (rec.id === 'ok' && session.angle === 'side') document.querySelector('input[name=angle][value=front]').checked = true;
  if (rec.id === 'front') document.querySelector('input[name=angle][value=side]').checked = true;
  session = null;
  panel('result');
  scrollTo(0, 0);
  advice.focus();
});
const LABELS = { knee: 'Knie', trunk: 'Rumpf', elbow: 'Ellbogen', kops: 'Knie über Pedal', left: 'Linkes Knie', right: 'Rechtes Knie' };
const valueText = (k, v) => (k === 'kops' ? kopsText(v) : k === 'left' || k === 'right' ? leanText(v) : `${num(v)}°`);
function compareTable(before, now) {
  return el('table', {}, el('tr', {}, el('th', { textContent: 'Vergleich' }), el('th', { textContent: 'Vorher' }), el('th', { textContent: 'Jetzt' })),
    ...Object.keys(now).map((k) => el('tr', {}, el('td', { textContent: LABELS[k] }), el('td', { textContent: valueText(k, before[k]) }), el('td', { textContent: valueText(k, now[k]) }))));
}
const restart = () => { $('message').textContent = ''; session = null; panel('choose'); renderRound(); scrollTo(0, 0); };
$('next').addEventListener('click', restart);
$('discard').addEventListener('click', restart);

// ---------- Live-Kamera ----------
const camera = $('camera');
let stream = null;
let facing = 'environment';
let wide = false;
let liveId = 0; // jede neue Live-Sitzung macht alte Schleifen ungültig
let recording = false;
let audio = null;
let link = null; // Verbindung zum iPhone, bleibt über mehrere Messungen offen
let remoteAngle = null; // Ansicht der Aufnahme, auf deren Video wir vom iPhone warten

/** wide: Ultraweitwinkel der Rückkamera. media.wide sagt, ob das Gerät eines hat. */
async function getCamera(facingMode, wide = false) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('unsupported');
  const open = (which) => navigator.mediaDevices.getUserMedia({ audio: false, video: { ...which, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } });
  const media = await open({ facingMode });
  if (!wide) return media;
  // Die Namen der Kameras gibt es erst nach der Freigabe. Safari führt das Ultraweitwinkel als eigene Kamera.
  const ultra = (await navigator.mediaDevices.enumerateDevices())
    .find((d) => d.kind === 'videoinput' && /ultra/i.test(d.label) && !/front|vorder/i.test(d.label));
  if (ultra) {
    stopCamera(media); // iOS öffnet nur eine Kamera gleichzeitig
    try {
      return Object.assign(await open({ deviceId: { exact: ultra.deviceId } }), { wide: true });
    } catch (error) {
      console.error(error);
      return open({ facingMode });
    }
  }
  const [track] = media.getVideoTracks();
  const min = track.getCapabilities?.().zoom?.min;
  if (min < track.getSettings().zoom) media.wide = await track.applyConstraints({ advanced: [{ zoom: min }] }).then(() => true, () => false);
  return media;
}
/** state: true = Weitwinkel an, false = aus, null = nicht vorhanden */
const zoomLabel = (state) => (state === null ? 'Rauszoomen geht mit dieser Kamera nicht' : state ? 'Normal (1×)' : 'Rauszoomen (0,5×)');
const stopCamera = (media) => media?.getTracks().forEach((t) => t.stop());
const cameraError = (error, other) => (error.name === 'NotAllowedError'
  ? 'Die Kamera ist nicht erlaubt. In Safari links in der Adresszeile auf das Seitenmenü tippen, dann Website-Einstellungen, Kamera, Erlauben. Danach erneut versuchen.'
  : other);

let level = null;
/** Wasserwaage; iOS fragt nur direkt nach einem Fingertipp um Erlaubnis. Ohne Erlaubnis bleibt sie aus. */
async function startLevel() {
  if (level) return;
  try {
    if (await window.DeviceMotionEvent?.requestPermission?.() === 'denied') return;
  } catch { return; }
  if (level) return;
  level = { roll: 0, pitch: 0, text: '' };
  addEventListener('devicemotion', ({ accelerationIncludingGravity: g }) => {
    if (g?.x == null) return;
    const now = F.tilt(g);
    for (const k of ['roll', 'pitch']) level[k] = level.text ? level[k] * 0.9 + now[k] * 0.1 : now[k];
    level.text = level.roll >= 2 ? `✗ Handy ist ${num(level.roll)}° seitlich gekippt` : level.pitch >= 4 ? `✗ Handy ist ${num(level.pitch)}° nach vorn oder hinten geneigt` : '✓ Handy steht gerade';
  });
}
setInterval(() => {
  if (!level?.text) return;
  if (phone?.channel) { $('phone-level').textContent = level.text; phone.channel.send({ level: level.text }); } else if (!link) $('live-level').textContent = level.text;
}, 500);

function closeLive() {
  liveId++;
  recording = false;
  if (remoteAngle) { remoteAngle = null; link?.send({ cmd: 'cancel' }); }
  if (stream !== link?.stream) stopCamera(stream);
  stream = null;
  camera.srcObject = null;
  $('live').classList.remove('recording');
  $('countdown').textContent = '';
  if (!$('live').hidden) { panel('choose'); renderRound(); }
}
async function openLive() {
  closeLive();
  const id = liveId;
  $('message').textContent = '';
  $('live-values').replaceChildren();
  const last = store.entries[0];
  $('live-advice').textContent = last ? `Zuletzt empfohlen: ${last.advice}` : '';
  $('live-start').disabled = true;
  try {
    const media = link?.stream ?? await getCamera(facing, wide);
    if (id !== liveId) { if (media !== link?.stream) stopCamera(media); return; }
    stream = media;
    if (!link) { $('zoom').textContent = zoomLabel(wide && !media.wide ? null : wide); wide = !!media.wide; }
    if (media !== link?.stream) {
      stream.getVideoTracks()[0].addEventListener('ended', () => {
        if (id !== liveId) return;
        closeLive();
        $('message').textContent = 'Die Kamera wurde unterbrochen. Bitte öffne sie erneut.';
      });
    }
    camera.srcObject = stream;
    panel('live');
    $('live').scrollIntoView();
    $('record').disabled = false;
    $('flip').disabled = false;
    $('zoom').disabled = false;
    await camera.play();
  } catch (error) {
    if (id !== liveId) return;
    closeLive();
    $('message').textContent = cameraError(error, 'Die Live-Kamera läuft hier nicht. Nimm das Video mit der Kamera-App auf und wähle es aus.');
    return;
  } finally {
    $('live-start').disabled = false;
  }
  $('live-status').textContent = 'Erkennung wird geladen …';
  const detector = await getDetector();
  if (id !== liveId) return;
  if (!detector) { $('live-status').textContent = 'Live-Winkel laufen auf diesem Gerät nicht. Die Aufnahme geht trotzdem, danach setzt du die Punkte selbst.'; return; }
  liveLoop(id, detector, chosen('angle')).catch((error) => {
    console.error(error);
    if (id === liveId) $('live-status').textContent = 'Live-Winkel sind ausgefallen. Die Aufnahme geht trotzdem.';
  });
}
async function liveLoop(id, detector, angle) {
  const canvas = $('live-canvas');
  const input = el('canvas');
  let frames = [];
  let shown = 0;
  while (id === liveId) {
    await new Promise((r) => requestAnimationFrame(r));
    if (recording || camera.readyState < 2 || document.hidden) { frames = []; if (recording) await wait(200); continue; }
    const scale = 640 / Math.max(camera.videoWidth, camera.videoHeight);
    input.width = Math.round(camera.videoWidth * scale);
    input.height = Math.round(camera.videoHeight * scale);
    input.getContext('2d').drawImage(camera, 0, 0, input.width, input.height);
    const now = performance.now();
    const lm = detect(detector, input);
    frames.push({ t: now / 1000, lm });
    frames = frames.filter((f) => f.t > now / 1000 - 5);
    canvas.width = input.width; canvas.height = input.height;
    drawLive(canvas, lm, angle);
    if (now - shown < 300) continue;
    shown = now;
    const m = angle === 'side' ? F.analyzeSide(frames, 2) : F.analyzeFront(frames, 2);
    const p = lm && F.sidePoints(lm, F.direction(lm)).bottom;
    // Rumpf und Ellbogen gelten sofort, der Kniewert erst nach zwei Umdrehungen.
    const values = angle === 'front' ? { left: m.left, right: m.right }
      : { knee: m.knee, trunk: m.trunk ?? (p && F.bottomAngles(p).trunk), elbow: m.elbow ?? (p && F.bottomAngles(p).elbow) };
    $('live-values').replaceChildren(...valueCards(values, chosen('style')));
    const fps = frames.length / Math.max(1, now / 1000 - frames[0].t);
    if (!remoteAngle) $('live-status').textContent = !lm ? 'Niemand erkannt. Ganzer Körper im Bild?'
      : m.error ? 'Erkannt. Tritt gleichmäßig für den Kniewert.'
        : m.warnings.includes('oblique') ? WARNINGS.oblique
          : fps < 12 ? 'Live-Bild ist langsam: Kniewert nur grob. Die Aufnahme bleibt genau.' : 'Erkannt. Du kannst die Messung starten.';
  }
}
function drawLive(canvas, lm, angle) {
  const c = canvas.getContext('2d');
  const { width: w, height: h } = canvas;
  c.strokeStyle = 'rgba(255,255,255,.35)';
  c.lineWidth = 1;
  for (const f of [1 / 3, 2 / 3]) { c.strokeRect(-1, h * f, w + 2, 0); c.strokeRect(w * f, -1, 0, h + 2); }
  if (!lm) return;
  const chains = angle === 'front' ? [[lm[25], lm[27]], [lm[26], lm[28]]]
    : [(({ wrist, elbow, shoulder, hip, knee, ankle }) => [wrist, elbow, shoulder, hip, knee, ankle])(F.sidePoints(lm, F.direction(lm)).bottom)];
  c.strokeStyle = '#ffd400'; c.fillStyle = '#ffd400'; c.lineWidth = 3;
  for (const chain of chains) {
    c.beginPath();
    chain.forEach((p) => c.lineTo(p.x, p.y));
    c.stroke();
    for (const p of chain) { c.beginPath(); c.arc(p.x, p.y, 5, 0, 7); c.fill(); }
  }
  if (angle === 'side') {
    const [, , , hip, knee, ankle] = chains[0];
    const text = `${Math.round(F.flexion(hip, knee, ankle))}°`;
    c.font = 'bold 26px system-ui'; c.lineWidth = 5; c.strokeStyle = '#000';
    c.strokeText(text, knee.x + 12, knee.y); c.fillText(text, knee.x + 12, knee.y);
  }
}
function beep(times = 1) {
  if (!audio) return;
  for (let i = 0; i < times; i++) {
    const o = audio.createOscillator();
    o.frequency.value = 880;
    o.connect(audio.destination);
    o.start(audio.currentTime + i * 0.3);
    o.stop(audio.currentTime + i * 0.3 + 0.15);
  }
}
function wakeAudio() { // geht in Safari nur direkt nach einem Fingertipp
  audio ??= window.AudioContext ? new AudioContext() : null;
  audio?.resume().catch(() => {});
}
/** 15 s Countdown, 30 s Aufnahme. Liefert null nach Abbruch und wirft, wenn die Aufnahme scheitert. */
async function capture(media, alive, tick) {
  for (let s = 15; s > 0; s--) {
    tick('countdown', s);
    if (s <= 3) beep();
    await wait(1000);
    if (!alive()) return null;
  }
  const chunks = [];
  const mimeType = ['video/mp4', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
  const recorder = new MediaRecorder(media, { mimeType, videoBitsPerSecond: 8e6 });
  recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  recorder.start();
  beep(2);
  for (let s = 30; s > 0; s--) {
    tick('recording', s);
    await wait(1000);
    if (!alive()) { if (recorder.state !== 'inactive') recorder.stop(); return null; }
  }
  const stopped = once(recorder, 'stop', 10000);
  recorder.stop();
  await stopped;
  beep(3);
  const blob = new Blob(chunks, { type: recorder.mimeType });
  if (!blob.size) throw new Error('empty');
  return blob;
}
function showTick(state, s) {
  const running = state === 'recording';
  $('live').classList.toggle('recording', running);
  $('countdown').textContent = running ? `● ${s}` : s;
  if (running && s === 30) $('live-status').textContent = 'Aufnahme läuft. Gleichmäßig weitertreten.';
}
async function record() {
  const id = liveId;
  const angle = chosen('angle');
  $('record').disabled = true;
  $('flip').disabled = true;
  $('zoom').disabled = true;
  if (link) { remoteAngle = angle; link.send({ cmd: 'record' }); return; }
  wakeAudio();
  let blob;
  try {
    // Die Erkennung pausiert, damit sie der Aufnahme keine Bilder kostet.
    blob = await capture(stream, () => id === liveId, (state, s) => { recording = state === 'recording'; showTick(state, s); });
  } catch (error) {
    console.error(error);
    if (id !== liveId) return;
    closeLive();
    $('message').textContent = 'Die Aufnahme ist fehlgeschlagen. Bitte nutze die Kamera-App.';
    return;
  }
  if (!blob || id !== liveId) return;
  closeLive();
  await analyze(blob, angle);
}
$('live-start').addEventListener('click', async () => { if (!link) await startLevel(); openLive(); });
$('live-stop').addEventListener('click', closeLive);
$('record').addEventListener('click', record);
$('flip').addEventListener('click', () => {
  if (link) { link.send({ cmd: 'flip' }); return; }
  facing = facing === 'environment' ? 'user' : 'environment';
  wide = false;
  openLive();
});
$('zoom').addEventListener('click', () => {
  if (link) { link.send({ cmd: 'zoom' }); return; }
  wide = !wide;
  if (wide) facing = 'environment';
  openLive();
});

// ---------- iPad: iPhone verbinden ----------
let pairing = null; // { media, link }
let scanFacing = 'user';
function renderLink() {
  $('live-start').textContent = link ? 'Live-Bild vom iPhone öffnen' : 'Live-Kamera öffnen';
  $('pair-start').textContent = link ? 'iPhone trennen' : 'iPhone als Kamera, hier am iPad ansehen';
}
function stopPairing(keep) {
  if (!pairing) return;
  const { media, link: open } = pairing;
  pairing = null;
  stopCamera(media);
  $('pair-camera').srcObject = null;
  if (!keep) open?.close();
}
function linkLost() {
  link = null;
  $('live-level').textContent = '';
  const waiting = remoteAngle || !$('live').hidden;
  remoteAngle = null;
  if (waiting) {
    closeLive();
    panel('choose');
    $('message').textContent = 'Die Verbindung zum iPhone ist abgebrochen. Bitte verbinde es neu und lass sein Display an.';
  }
  renderLink();
}
async function startPairing() {
  stopPairing();
  closeLive();
  const own = pairing = { media: null, link: null };
  const active = () => pairing === own;
  $('message').textContent = '';
  $('pair-status').textContent = 'Bitte die Kamera erlauben. Sie liest nur den Code vom iPhone.';
  $('pair-code').width = 0;
  panel('pair');
  try {
    const { openScreen, drawQr, scanQr } = await import('./link.js');
    const media = await getCamera(scanFacing);
    if (!active()) { stopCamera(media); return; }
    own.media = media;
    $('pair-camera').srcObject = media;
    await $('pair-camera').play();
    // Erst nach der Kamera-Freigabe nennt Safari die echte WLAN-Adresse; das verbindet zuverlässiger.
    const opened = await openScreen({
      stream: () => {
        if (!active()) return;
        link = opened;
        stopPairing(true);
        renderLink();
        openLive();
      },
      message: remoteMessage,
      progress: (p) => {
        if (!remoteAngle) return;
        if ($('busy').hidden) { panel('busy'); $('busy-text').textContent = 'Video kommt vom iPhone'; }
        $('progress').value = p;
      },
      blob: (blob) => {
        const angle = remoteAngle;
        if (!angle) return;
        remoteAngle = null;
        closeLive();
        analyze(blob, angle);
      },
      close: () => {
        if (link === opened) linkLost();
        else if (active()) { stopPairing(); panel('choose'); $('message').textContent = 'Die Verbindung kam nicht zustande. Bitte versuche es erneut.'; }
      },
    });
    if (!active()) { opened.close(); return; }
    own.link = opened;
    await drawQr($('pair-code'), `${location.origin}${location.pathname}#k=${encodeURIComponent(opened.code)}`);
    $('pair-status').textContent = 'Bereit. Scanne den Code mit dem iPhone.';
    await scanQr($('pair-camera'), active, async (text) => {
      const answer = await opened.accept(text);
      if (answer === 'old') $('pair-status').textContent = 'Dieser Code ist veraltet. Scanne zuerst den Code hier neu mit dem iPhone.';
      if (answer !== 'ok') return false;
      $('pair-status').textContent = 'Code gelesen, Verbindung wird aufgebaut …';
      setTimeout(() => {
        if (active()) $('pair-status').textContent = 'Die Geräte finden sich nicht. Sind beide im gleichen WLAN, kein Gastnetz, VPN aus? Sonst „Abbrechen“ und neu versuchen, oder das Video per AirDrop schicken.';
      }, 20000);
      return true;
    });
  } catch (error) {
    console.error(error);
    if (!active()) return;
    stopPairing();
    panel('choose');
    $('message').textContent = error.message === 'network' ? 'Kein WLAN gefunden. Bitte verbinde beide Geräte mit demselben WLAN.'
      : cameraError(error, 'Das Verbinden klappt auf diesem Gerät nicht. Schick das Video per AirDrop und wähle es hier aus.');
  }
}
function remoteMessage(m) {
  if (m.level) { $('live-level').textContent = m.level; return; }
  if ('zoom' in m) { $('zoom').textContent = zoomLabel(m.zoom); return; }
  if (m.state === 'countdown' || m.state === 'recording') { if (remoteAngle) showTick(m.state, m.s); return; }
  const text = {
    hidden: 'Das iPhone zeigt gerade etwas anderes oder ist gesperrt. Öffne dort wieder diese Seite.',
    failed: 'Die Aufnahme auf dem iPhone ist fehlgeschlagen. Bitte versuche es noch einmal.',
  }[m.state];
  if (!text || (!remoteAngle && $('live').hidden)) return;
  remoteAngle = null;
  closeLive();
  panel('choose');
  $('message').textContent = text;
}
$('pair-start').addEventListener('click', () => { if (link) link.close(); else startPairing(); });
$('pair-stop').addEventListener('click', () => { stopPairing(); panel('choose'); });
$('pair-flip').addEventListener('click', () => { scanFacing = scanFacing === 'user' ? 'environment' : 'user'; startPairing(); });

// ---------- iPhone: nur Kamera ----------
let phone = null;
let phoneFacing = 'environment';
let phoneWide = false;
const phoneCode = () => { try { return decodeURIComponent(location.hash.match(/^#k=(.+)/)?.[1] ?? ''); } catch { return ''; } };
function phoneReset(text) {
  const old = phone;
  phone = null;
  stopCamera(old?.media);
  old?.link?.close();
  for (const id of ['phone-code', 'phone-stage', 'phone-flip', 'phone-zoom']) $(id).hidden = true;
  $('phone-count').textContent = '';
  $('phone-level').textContent = '';
  $('phone-start').hidden = false;
  if (text) $('phone-status').textContent = text;
}
async function startPhone() {
  phoneReset();
  const own = phone = { media: null, link: null, take: 0, busy: false };
  const active = () => phone === own;
  $('phone-start').hidden = true;
  $('phone-status').textContent = 'Kamera wird gestartet …';
  wakeAudio();
  await startLevel();
  if (!active()) return;
  try {
    const { openCamera, drawQr } = await import('./link.js');
    const media = await getCamera(phoneFacing, phoneWide);
    if (!active()) { stopCamera(media); return; }
    own.media = media;
    $('phone-camera').srcObject = media;
    $('phone-camera').play().catch(() => {});
    const opened = await openCamera(phoneCode(), media, {
      ready: (channel) => {
        own.channel = channel;
        $('phone-code').hidden = true;
        $('phone-stage').hidden = false;
        $('phone-flip').hidden = false;
        $('phone-zoom').hidden = false;
        showPhoneZoom(own, phoneWide);
        $('phone-status').textContent = 'Verbunden. Stell das iPhone jetzt fest auf. Alles Weitere siehst du auf dem iPad. Display anlassen.';
      },
      message: (m) => phoneCommand(own, m),
      close: () => { if (active()) phoneReset('Verbindung beendet. Zum Neuverbinden am iPad „iPhone als Kamera“ tippen und den neuen Code scannen.'); },
    });
    if (!active()) { opened.close(); return; }
    own.link = opened;
    await drawQr($('phone-code'), opened.code);
    if (own.channel) return;
    $('phone-code').hidden = false;
    $('phone-status').textContent = 'Halte diesen Code vor die Kamera des iPads.';
  } catch (error) {
    console.error(error);
    if (!active()) return;
    phoneReset(error.message === 'code' ? 'Dieser Code ist ungültig. Bitte scanne den Code am iPad erneut.'
      : error.message === 'network' ? 'Kein WLAN gefunden. Bitte verbinde beide Geräte mit demselben WLAN.'
        : cameraError(error, 'Die Kamera läuft hier nicht. Filme mit der Kamera-App und schick das Video per AirDrop ans iPad.'));
  }
}
async function phoneCommand(own, { cmd }) {
  if (cmd === 'cancel') { own.take++; own.busy = false; $('phone-count').textContent = ''; }
  if (cmd === 'flip') flipPhone(own);
  if (cmd === 'zoom') zoomPhone(own);
  if (cmd !== 'record' || own.busy) return;
  const take = ++own.take;
  const alive = () => phone === own && own.take === take;
  own.busy = true;
  try {
    const blob = await capture(own.media, alive, (state, s) => {
      $('phone-count').textContent = state === 'recording' ? `● ${s}` : s;
      own.channel.send({ state, s });
    });
    if (blob && alive()) { $('phone-count').textContent = '…'; await own.channel.sendBlob(blob, alive); }
  } catch (error) {
    console.error(error);
    if (alive()) own.channel.send({ state: 'failed' });
  }
  if (alive()) { own.busy = false; $('phone-count').textContent = ''; }
}
function showPhoneZoom(own, state) {
  $('phone-zoom').textContent = zoomLabel(state);
  own.channel.send({ zoom: state });
}
const flipPhone = (own) => switchPhone(own, phoneFacing === 'environment' ? 'user' : 'environment', false);
const zoomPhone = (own) => switchPhone(own, phoneWide ? phoneFacing : 'environment', !phoneWide);
async function switchPhone(own, next, nextWide) {
  if (own.busy || !own.channel) return;
  own.busy = true;
  try {
    stopCamera(own.media); // iOS öffnet nur eine Kamera gleichzeitig
    own.media = await getCamera(next, nextWide);
    phoneFacing = next;
    phoneWide = !!own.media.wide;
    if (phone !== own) { stopCamera(own.media); return; }
    $('phone-camera').srcObject = own.media;
    $('phone-camera').play().catch(() => {});
    await own.link.replaceTrack(own.media.getVideoTracks()[0]);
    showPhoneZoom(own, nextWide && !phoneWide ? null : phoneWide);
    own.busy = false;
  } catch (error) {
    phoneReset(cameraError(error, 'Der Kamerawechsel hat nicht geklappt. Bitte verbinde neu.'));
  }
}
$('phone-start').addEventListener('click', startPhone);
$('phone-flip').addEventListener('click', () => phone && flipPhone(phone));
$('phone-zoom').addEventListener('click', () => phone && zoomPhone(phone));
document.addEventListener('visibilitychange', () => {
  if (!phone?.channel) return;
  if (document.hidden) { phone.take++; phone.busy = false; $('phone-count').textContent = ''; phone.channel.send({ state: 'hidden' }); }
});
addEventListener('hashchange', () => { if (phoneCode()) { phoneReset('Neuer Code. Tippe auf „Kamera starten“.'); show('phone'); } });

// ---------- Vorbereiten und Protokoll ----------
const inseam = $('inseam');
function renderStart() {
  const value = F.startHeight(inseam.valueAsNumber);
  const current = Number(store.setup.saddleHeight);
  if (!inseam.value && !inseam.validity.badInput) { $('start-height').textContent = ''; return; }
  if (!value) { $('start-height').textContent = 'Bitte einen Wert zwischen 60 und 105 cm eingeben.'; return; }
  let text = `Startwert: ${value} mm von Mitte Tretlager bis Satteloberkante. Das ist nur eine Faustformel, am Ende zählt der gemessene Kniewinkel.`;
  if (current && Math.abs(value - current) > 10) text += ` Du bist gerade ${Math.abs(Math.round(value - current))} mm ${value > current ? 'darunter' : 'darüber'}. Geh in Schritten von höchstens 10 mm und fahr dazwischen kurz.`;
  $('start-height').textContent = text;
}
inseam.value = store.inseam ?? '';
inseam.addEventListener('input', () => { store.inseam = inseam.value; save(); renderStart(); });
renderStart();

const SETUP = { saddleHeight: 'Sattelhöhe', setback: 'Sattel hinter Tretlager', tilt: 'Sattelneigung', barHeight: 'Lenkerhöhe', reach: 'Sattelspitze bis Lenker' };
const COMPLAINTS = { knie: 'Knie', ruecken: 'Rücken/Nacken', haende: 'Hände', sitz: 'Sitzbereich' };
const fillSetup = () => { for (const input of $('setup').elements) input.value = store.setup[input.name] ?? ''; };
fillSetup();
for (const input of $('setup').elements) {
  input.addEventListener('input', () => {
    store.setup[input.name] = input.value;
    $('log-message').textContent = save() ? 'Gespeichert.' : 'Speichern nicht möglich (privater Modus?).';
    renderStart();
  });
}
$('setup').addEventListener('submit', (e) => e.preventDefault());
function entryLines(e) {
  const setup = Object.entries(SETUP).filter(([k]) => e.setup[k]).map(([k, label]) => `${label} ${e.setup[k]}${k === 'tilt' ? '°' : ' mm'}`);
  const pains = [...e.complaints.map((c) => COMPLAINTS[c]), ...(e.severe ? ['Taubheit/starke Schmerzen'] : [])];
  return [
    `${new Date(e.date).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })} – ${e.angle === 'side' ? 'Seite' : 'Von vorn'}${e.manual ? ' (Handmessung)' : ''}`,
    Object.entries(e.m).map(([k, v]) => `${LABELS[k]} ${valueText(k, v)}`).join(', '),
    `Maße: ${setup.join(', ') || 'keine eingetragen'}`,
    `Beschwerden: ${pains.join(', ') || 'keine'}`,
    `Empfehlung: ${e.advice}`,
  ];
}
function renderLog() {
  $('log-message').textContent = '';
  $('entries').replaceChildren(...(store.entries.length ? store.entries.map((e) => {
    const [head, ...rest] = entryLines(e);
    return el('div', { className: 'card' }, el('strong', { textContent: head }), ...rest.map((textContent) => el('div', { textContent })));
  }) : [el('p', { textContent: 'Noch keine Messungen.' })]));
  $('share').disabled = !store.entries.length;
}
$('share').addEventListener('click', async () => {
  const text = `BikeFit-Protokoll\n\n${store.entries.map((e) => entryLines(e).join('\n')).join('\n\n')}`;
  try {
    if (navigator.share) await navigator.share({ text });
    else { await navigator.clipboard.writeText(text); $('log-message').textContent = 'In die Zwischenablage kopiert.'; }
  } catch (error) {
    if (error.name !== 'AbortError') $('log-message').textContent = 'Teilen hat nicht geklappt.';
  }
});
$('new-baseline').addEventListener('click', () => {
  store.baseline = false; store.knees = []; save();
  $('log-message').textContent = 'Die nächsten zwei Seitenmessungen prüfen wieder den Aufbau.';
});
$('clear').addEventListener('click', () => {
  if (!confirm('Alle Messungen und Maße löschen?')) return;
  store = { setup: {}, entries: [], knees: [], baseline: false };
  save();
  fillSetup();
  inseam.value = '';
  renderStart();
  renderLog();
});

show(phoneCode() ? 'phone' : store.entries.length ? 'measure' : 'prepare');
panel('choose');
