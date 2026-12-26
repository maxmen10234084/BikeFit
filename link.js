// Direkte Verbindung iPhone (Kamera) → iPad (Bildschirm) im selben WLAN, ohne fremden Server.
// Die zwei QR-Codes tauschen nur aus, was WebRTC zum Finden und Verschlüsseln braucht.

const CHUNK = 16384;
const b64 = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const unb64 = (text) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));

/** Nur Adressen aus dem eigenen Netz: ein untergeschobener Code kann die Kamera so nicht ins Internet lenken. */
const isLocal = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)[\d.]+$/.test(ip) || /^[\w-]+\.local$/.test(ip);

/** SDP der reinen Datenverbindung auf das Nötigste kürzen, damit der QR-Code grob und gut lesbar bleibt. */
export function encode(sdp) {
  const field = (name) => sdp.match(new RegExp(`^a=${name}:(\\S+)`, 'm'))[1];
  const print = sdp.match(/^a=fingerprint:sha-256 (\S+)/im)[1].split(':').map((h) => parseInt(h, 16));
  const hosts = [...sdp.matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ host/gim)]
    .filter(([, ip]) => isLocal(ip)).slice(0, 4).map(([, ip, port]) => `${ip}_${port}`);
  if (!hosts.length) throw new Error('network');
  return [field('ice-ufrag'), field('ice-pwd'), b64(print), ...hosts].join('~');
}

/** Baut aus dem Code wieder eine SDP; null, wenn der Code ungültig ist. */
export function decode(code, type) {
  const [ufrag, pwd, print, ...hosts] = code.split('~');
  const ice = /^[A-Za-z0-9+/]{4,256}$/;
  const parsed = hosts.map((h) => h.match(/^(.+)_(\d{1,5})$/));
  if (!ice.test(ufrag) || !ice.test(pwd ?? '') || !/^[\w-]{43}$/.test(print ?? '')) return null;
  if (!parsed.length || parsed.length > 4 || !parsed.every((m) => m && isLocal(m[1]))) return null;
  const hex = [...unb64(print)].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
  return {
    type,
    sdp: `${[
      'v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
      ...parsed.map(([, ip, port], i) => `a=candidate:${i + 1} 1 udp ${2122260223 - i * 256} ${ip} ${port} typ host`),
      `a=ice-ufrag:${ufrag}`, `a=ice-pwd:${pwd}`, `a=fingerprint:sha-256 ${hex}`,
      `a=setup:${type === 'offer' ? 'actpass' : 'active'}`, 'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144',
    ].join('\r\n')}\r\n`,
  };
}
const tag = (code) => code.split('~')[0];

async function gathered(pc) {
  if (pc.iceGatheringState !== 'complete') {
    await new Promise((resolve) => {
      setTimeout(resolve, 4000);
      pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') resolve(); });
    });
  }
  return encode(pc.localDescription.sdp);
}

/** Gemeinsamer Teil. on: { open, message, stream, progress, blob, close } */
function wire(pc, channel, on) {
  let incoming = null;
  let closed = false;
  const link = {
    stream: null,
    send(data) { if (channel.readyState === 'open') channel.send(JSON.stringify(data)); },
    async sendBlob(blob, alive) {
      link.send({ blob: blob.size, mime: blob.type });
      channel.bufferedAmountLowThreshold = 1 << 20;
      for (let at = 0; at < blob.size; at += CHUNK) {
        if (!alive() || channel.readyState !== 'open') return;
        if (channel.bufferedAmount > 4 << 20) {
          await new Promise((resolve) => {
            channel.addEventListener('bufferedamountlow', resolve, { once: true });
            channel.addEventListener('close', resolve, { once: true });
          });
          if (channel.readyState !== 'open') return;
        }
        channel.send(await blob.slice(at, at + CHUNK).arrayBuffer());
      }
    },
    close() {
      if (closed) return;
      closed = true;
      channel.close();
      pc.close();
      on.close?.();
    },
  };
  channel.binaryType = 'arraybuffer';
  channel.addEventListener('open', () => on.open?.());
  channel.addEventListener('close', () => link.close());
  channel.addEventListener('message', async ({ data }) => {
    if (typeof data !== 'string') {
      if (!incoming) return;
      incoming.parts.push(data);
      incoming.got += data.byteLength;
      on.progress?.(incoming.got / incoming.size);
      if (incoming.got >= incoming.size) {
        const blob = new Blob(incoming.parts, { type: incoming.mime });
        incoming = null;
        on.blob?.(blob);
      }
      return;
    }
    const m = JSON.parse(data);
    if (m.blob) incoming = { size: m.blob, mime: m.mime, got: 0, parts: [] };
    else if (m.sdp) {
      await pc.setRemoteDescription(m.sdp);
      if (m.sdp.type === 'offer') {
        await pc.setLocalDescription(await pc.createAnswer());
        link.send({ sdp: pc.localDescription });
      }
    } else on.message?.(m);
  });
  pc.addEventListener('track', ({ track }) => { link.stream = new MediaStream([track]); on.stream?.(link.stream); });
  // "failed" zählt erst nach geglückter Verbindung: vorher wartet das iPhone noch auf den Scan.
  let connected = false;
  pc.addEventListener('connectionstatechange', () => {
    if (pc.connectionState === 'connected') connected = true;
    if (pc.connectionState === 'failed' && connected) link.close();
  });
  return link;
}

/** iPad: liefert den Code für das iPhone; accept() nimmt dessen Antwort an. */
export async function openScreen(on) {
  const pc = new RTCPeerConnection();
  const link = wire(pc, pc.createDataChannel('bikefit'), on);
  await pc.setLocalDescription(await pc.createOffer());
  try { link.code = await gathered(pc); } catch (error) { on.close = null; link.close(); throw error; }
  let accepted = false;
  /** 'ok', 'old' (Antwort auf einen früheren Code), 'foreign' (anderer QR-Code) */
  link.accept = async (text) => {
    if (accepted) return 'ok';
    const [, offerTag, code] = text.match(/^BIKEFIT:([^:]+):(.+)$/) ?? [];
    const answer = code && decode(code, 'answer');
    if (!answer) return 'foreign';
    if (offerTag !== tag(link.code)) return 'old';
    accepted = true;
    await pc.setRemoteDescription(answer);
    return 'ok';
  };
  return link;
}

/** iPhone: nimmt den Code des iPads und liefert die Antwort als link.code. */
export async function openCamera(code, stream, on) {
  const offer = decode(code, 'offer');
  if (!offer) throw new Error('code');
  const pc = new RTCPeerConnection();
  let link;
  let sender;
  const answer = await new Promise((resolve, reject) => {
    pc.addEventListener('datachannel', (e) => {
      // Erst jetzt kommt das Bild dazu: mit Video wäre die SDP zu groß für einen QR-Code.
      link = wire(pc, e.channel, on);
      const start = async () => {
        sender = pc.addTrack(stream.getVideoTracks()[0], stream);
        await pc.setLocalDescription(await pc.createOffer());
        link.send({ sdp: pc.localDescription });
        on.ready?.(link);
      };
      if (e.channel.readyState === 'open') start(); else e.channel.addEventListener('open', start, { once: true });
    });
    pc.setRemoteDescription(offer).then(async () => {
      await pc.setLocalDescription(await pc.createAnswer());
      resolve(await gathered(pc));
    }).catch(reject);
  });
  return {
    code: `BIKEFIT:${tag(code)}:${answer}`,
    replaceTrack: (track) => sender?.replaceTrack(track),
    close: () => { if (link) link.close(); else pc.close(); },
  };
}

// ---------- QR-Codes ----------
export async function drawQr(canvas, text) {
  const { default: qrcode } = await import('./vendor/qrcode/qrcode.mjs');
  const qr = qrcode(0, 'L');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const cell = Math.ceil(800 / (n + 8));
  canvas.width = canvas.height = cell * (n + 8);
  const c = canvas.getContext('2d');
  c.fillStyle = '#fff';
  c.fillRect(0, 0, canvas.width, canvas.height);
  c.fillStyle = '#000';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) c.fillRect((x + 4) * cell, (y + 4) * cell, cell, cell);
}

/** Liest Codes aus dem Kamerabild, solange found() nicht true liefert und active() gilt. */
export async function scanQr(video, active, found) {
  await import('./vendor/jsqr/jsQR.js');
  const canvas = document.createElement('canvas');
  const c = canvas.getContext('2d', { willReadFrequently: true });
  while (active()) {
    if (video.readyState >= 2) {
      const scale = Math.min(1, 960 / video.videoWidth);
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      c.drawImage(video, 0, 0, canvas.width, canvas.height);
      const image = c.getImageData(0, 0, canvas.width, canvas.height);
      const hit = self.jsQR(image.data, canvas.width, canvas.height, { inversionAttempts: 'dontInvert' });
      if (hit?.data && await found(hit.data)) return;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
}
