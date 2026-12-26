import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode, decode } from './link.js';

const print = Array.from({ length: 32 }, (_, i) => (i * 7).toString(16).padStart(2, '0').toUpperCase()).join(':');
const sdp = (...hosts) => ['v=0', ...hosts.map(([ip, proto = 'udp']) => `a=candidate:1 1 ${proto} 2113937151 ${ip} 54321 typ host generation 0`),
  'a=ice-ufrag:aB+/', 'a=ice-pwd:abcdefghijklmnopqrstuv12', `a=fingerprint:sha-256 ${print}`].join('\r\n');

test('Code hin und zurück, nur lokale UDP-Adressen', () => {
  const code = encode(sdp(['192.168.1.7'], ['8.8.8.8'], ['10.0.0.2', 'tcp'], ['1f2e-ab.local'], ['fe80::1']));
  assert.ok(code.length < 160, code.length);
  const back = decode(code, 'answer').sdp;
  for (const part of ['a=ice-ufrag:aB+/', 'a=ice-pwd:abcdefghijklmnopqrstuv12', print, ' 192.168.1.7 54321 typ host', ' 1f2e-ab.local 54321', 'a=setup:active']) assert.ok(back.includes(part), part);
  assert.ok(!back.includes('8.8.8.8') && !back.includes('10.0.0.2') && !back.includes('fe80'));
  assert.equal(encode(back), code);
  assert.throws(() => encode(sdp(['8.8.8.8'])), /network/);
});

test('Fremde und manipulierte Codes werden abgelehnt', () => {
  const code = encode(sdp(['192.168.1.7']));
  for (const bad of ['', 'x', 'https://example.com', code.replace('192.168.1.7', '8.8.8.8'), code.replace('192.168.1.7', '192.168.1.7.example.com'),
    code.replace('aB+/', 'aB\r\na=x'), code.replace('_54321', ''), code.split('~').slice(0, 3).join('~')]) assert.equal(decode(bad, 'offer'), null, bad);
});
