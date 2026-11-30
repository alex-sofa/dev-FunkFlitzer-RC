// One signaling connection + one RTCPeerConnection to a sender room (a car, or a rear-view phone).
// Shared by cockpit.html and split.html.
//
//   const link = CockpitLink.createLink('car1', {
//     onStatus(text)            human readable state
//     onError(reason)           the relay refused us (e.g. 'receiver already connected', 'bad password', 'unknown lobby')
//     onTeardown(link)          connection to the sender ended (also called before a new offer)
//     onTrack(event, link)      a remote track arrived
//     onDataChannel(channel)    the sender opened a data channel ("control", "telemetry")
//     onKind(kind)              'mjpeg' when the car is a Wi-Fi camera (ESPPilot), back to 'webrtc' when it leaves
//     onFrame(arrayBuffer)      Wi-Fi camera only: one JPEG frame
//   }, { auth, name, viewer });   viewer: join as a spectator (Wi-Fi cameras only; link.setRate(fps) thins the frames); name: player name (string or function), shown in the minimap legend; link.setName() re-sends it
(function (root) {
  'use strict';

  function createLink(room, hooks, opts) {
    const auth = (opts && opts.auth) || {};   // { lobby, password } from CockpitLogin.current(); empty lobby = the relay's default
    // opts.name: the player name or a function returning it (read again on every (re)connect)
    const currentName = () => { const n = opts && opts.name; return typeof n === 'function' ? n() : (n || ''); };
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const link = { pc: null, room: room || 'default', closed: false, kind: 'webrtc' };
    let ws = null;
    const viewer = !!(opts && opts.viewer);   // spectator: sees a Wi-Fi camera's frames, cannot control, does not take the driver's slot
    let rate = null;

    // A Wi-Fi camera has no data channel: control frames and its status text travel over this signaling socket.
    // The object looks like an RTCDataChannel to control.js, so the same controller drives both kinds of car.
    const camChannel = {
      label: 'control', binaryType: 'arraybuffer', onmessage: null, onclose: null,
      get readyState() { return link.kind === 'mjpeg' && ws && ws.readyState === 1 ? 'open' : 'closed'; },
      get bufferedAmount() { return ws ? ws.bufferedAmount : 0; },
      send(data) { if (ws && ws.readyState === 1) ws.send(data); },
    };
    let retry = null;
    let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }]; // replaced by the relay's list on join

    const q = new URLSearchParams();
    if (room) q.set('room', room);
    if (auth.lobby) q.set('lobby', auth.lobby);
    if (auth.password) q.set('password', auth.password);
    const url = `${proto}://${location.host}/` + (q.toString() ? `?${q}` : '');

    function teardown() {
      hooks.onTeardown(link);
      if (link.pc) { link.pc.close(); link.pc = null; }
      if (link.kind === 'mjpeg') {
        link.kind = 'webrtc';
        if (camChannel.onclose) camChannel.onclose();
        if (hooks.onKind) hooks.onKind('webrtc');
      }
    }

    function connect() {
      if (link.closed) return;
      ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => ws.send(JSON.stringify(viewer ? { type: 'join', role: 'viewer' } : { type: 'join', role: 'receiver', name: currentName() }));
      ws.onclose = () => {
        if (link.closed) return;
        hooks.onStatus('signaling closed, retrying…');
        teardown();
        retry = setTimeout(connect, 2000);
      };
      ws.onmessage = async (ev) => {
        if (typeof ev.data !== 'string') {                      // a JPEG frame of a Wi-Fi camera
          if (hooks.onFrame) hooks.onFrame(ev.data);
          return;
        }
        const msg = JSON.parse(ev.data);
        switch (msg.type) {
          case 'sender-info':                                   // the car is a Wi-Fi camera: frames instead of WebRTC
            link.kind = msg.kind === 'mjpeg' ? 'mjpeg' : 'webrtc';
            if (hooks.onKind) hooks.onKind(link.kind);
            if (link.kind === 'mjpeg') {
              hooks.onStatus('Wi-Fi camera connected');
              if (hooks.onDataChannel && !viewer) hooks.onDataChannel(camChannel);   // a spectator has no control
            }
            break;
          case 'status':                                        // status line of a Wi-Fi camera (shown by control.js)
            if (camChannel.onmessage) camChannel.onmessage({ data: msg.text });
            break;
          case 'joined':
            if (Array.isArray(msg.iceServers)) iceServers = msg.iceServers;
            hooks.onStatus(`room ${msg.room}: waiting for sender…`);
            if (viewer && rate !== null) ws.send(JSON.stringify({ type: 'rate', fps: rate }));
            break;
          case 'error':
            hooks.onStatus('server: ' + msg.reason);
            if (msg.reason === 'bad password' || msg.reason === 'unknown lobby') link.closed = true;   // retrying with the same login cannot help
            if (hooks.onError) hooks.onError(msg.reason);
            break;
          case 'peer-left': hooks.onStatus('sender left, waiting…'); teardown(); break;
          case 'offer': await onOffer(msg); break;
          case 'candidate':
            if (link.pc) try { await link.pc.addIceCandidate({ candidate: msg.candidate, sdpMid: msg.sdpMid, sdpMLineIndex: msg.sdpMLineIndex }); } catch (e) { console.warn(e); }
            break;
        }
      };
    }

    async function onOffer(msg) {
      teardown();
      const pc = new RTCPeerConnection({ iceServers });
      link.pc = pc;
      pc.onicecandidate = (e) => {
        if (e.candidate) ws.send(JSON.stringify({
          type: 'candidate', candidate: e.candidate.candidate,
          sdpMid: e.candidate.sdpMid, sdpMLineIndex: e.candidate.sdpMLineIndex }));
      };
      pc.onconnectionstatechange = () => hooks.onStatus('peer: ' + pc.connectionState);
      pc.oniceconnectionstatechange = () => { if (pc.iceConnectionState === 'failed') hooks.onStatus('peer: ICE failed (this browser cannot reach the relay media port)'); };
      pc.ondatachannel = (e) => { if (hooks.onDataChannel) hooks.onDataChannel(e.channel); };
      pc.ontrack = (e) => hooks.onTrack(e, link);
      await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      ws.send(JSON.stringify({ type: 'answer', sdp: answer.sdp }));
    }

    /** Spectator only: ask the relay for at most `fps` frames per second (0 = all). Kept across reconnects. */
    link.setRate = (fps) => {
      rate = fps;
      if (viewer && ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'rate', fps }));
    };

    /** Tell the relay a new player name (the minimap legend shows it). */
    link.setName = () => { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'name', name: currentName() })); };

    /** Leave the room for good (frees the receiver slot for the next player). */
    link.close = () => {
      link.closed = true;
      clearTimeout(retry);
      if (ws) { ws.onclose = null; ws.close(); }
      teardown();
    };

    connect();
    return link;
  }

  root.CockpitLink = { createLink };
})(typeof window !== 'undefined' ? window : globalThis);
