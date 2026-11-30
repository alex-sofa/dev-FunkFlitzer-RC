'use strict';
// The relay's answer to an offer shaped like the Android app's (libwebrtc: H.264 first on the main camera, VP8 first on the rear camera, many other codecs behind).
// Not a media test: checks which codec the relay picks per m-line.   node test-phone-offer.js
const assert = require('assert');
const WebSocket = require('ws');
delete process.env.LOBBIES;
const sfuLib = require('./sfu');
if (!sfuLib.available()) { console.log('skipped: werift is not installed'); process.exit(0); }
const { server, sfu } = require('./server');

const FP = 'a=fingerprint:sha-256 ' + Array.from({ length: 32 }, (_, i) => (i * 7 % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');
const common = (mid) => [
  'c=IN IP4 0.0.0.0', 'a=rtcp:9 IN IP4 0.0.0.0', 'a=ice-ufrag:abcd', 'a=ice-pwd:0123456789012345678901234', 'a=ice-options:trickle renomination', FP, 'a=setup:actpass',
  `a=mid:${mid}`, 'a=extmap:1 urn:ietf:params:rtp-hdrext:toffset', 'a=sendonly', 'a=rtcp-mux', 'a=rtcp-rsize'];
const fb = (pt) => [`a=rtcp-fb:${pt} goog-remb`, `a=rtcp-fb:${pt} transport-cc`, `a=rtcp-fb:${pt} ccm fir`, `a=rtcp-fb:${pt} nack`, `a=rtcp-fb:${pt} nack pli`];
function mline(mid, order, msid, ssrc) {
  const codecs = {
    96: ['VP8/90000'], 97: ['rtx/90000', 'apt=96'],
    127: ['H264/90000', 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f'], 125: ['H264/90000', 'level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42001f'],
    108: ['H264/90000', 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f'], 124: ['H264/90000', 'level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f'],
    123: ['H264/90000', 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f'], 35: ['H264/90000', 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c1f'],
    98: ['VP9/90000', 'profile-id=0'], 45: ['AV1/90000'], 100: ['red/90000'], 101: ['ulpfec/90000'],
  };
  const l = [`m=video 9 UDP/TLS/RTP/SAVPF ${order.join(' ')}`, ...common(mid)];
  for (const pt of order) {
    const [name, fmtp] = codecs[pt];
    l.push(`a=rtpmap:${pt} ${name}`);
    if (!/^(red|ulpfec|rtx)/.test(name)) l.push(...fb(pt));
    if (fmtp) l.push(`a=fmtp:${pt} ${fmtp}`);
  }
  l.push(`a=msid:${msid}`, `a=ssrc:${ssrc} cname:phone`, `a=ssrc:${ssrc} msid:${msid}`);
  return l.join('\r\n');
}
const sdp = ['v=0', 'o=- 4611731400430051336 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0 1', 'a=extmap-allow-mixed', 'a=msid-semantic: WMS main rear',
  mline('0', [127, 125, 108, 124, 123, 35, 96, 97, 98, 45, 100, 101], 'main video0', 111111),
  mline('1', [96, 97, 127, 125, 108, 124, 123, 35, 98, 45, 100, 101], 'rear rear0', 222222), ''].join('\r\n');

(async () => {
  await new Promise((r) => server.listen(0, r));
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/?room=phone`);
  await new Promise((r) => ws.on('open', r));
  const got = new Promise((res) => ws.on('message', (raw) => { const m = JSON.parse(raw.toString()); if (m.type === 'answer') res(m.sdp); }));
  ws.send(JSON.stringify({ type: 'join', role: 'sender', sfu: true }));
  ws.send(JSON.stringify({ type: 'offer', sdp }));
  const answer = await Promise.race([got, new Promise((_, rej) => setTimeout(() => rej(new Error('no answer')), 6000))]);
  const sections = answer.split(/\r?\nm=/).slice(1).map((s) => 'm=' + s);
  assert.strictEqual(sections.length, 2, 'two m-lines in the answer');
  const names = (s) => [...s.matchAll(/^a=rtpmap:\d+ ([A-Za-z0-9]+)\//gm)].map((m) => m[1].toLowerCase());
  console.log('main answer:', names(sections[0]).join(','), '| rear answer:', names(sections[1]).join(','));
  assert.strictEqual(names(sections[0])[0], 'h264', 'main camera answered with H.264 first');
  assert.strictEqual(names(sections[1])[0], 'vp8', 'rear camera answered with VP8 first');
  assert(!/^m=video 0 /m.test(answer), 'no m-line rejected');
  console.log('ok  the relay accepts the app-shaped offer: main H.264, rear VP8');
  ws.close(); sfu.closeAll(); server.close();
  setTimeout(() => process.exit(0), 100);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
