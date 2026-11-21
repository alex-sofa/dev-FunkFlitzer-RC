// Lobby login for the browser pages (lobby page, cockpit, splitscreen).
//   * A lobby is a named group of cars on the relay ("Default" is the standard). Players pick one and may need its password; the default lobby has none.
//   * ?lobby=Name&password=... in the address is accepted and remembered in cookies ("cockpit_lobby", "cockpit_password", one year)
//   * without them in the address the cookies are used, so links do not have to carry the password; with neither, the relay's default lobby applies
//   * the lobby page asks once (user name, lobby drop-down, optional password) and again whenever the relay refuses ("bad password", "unknown lobby")
(function (root) {
  'use strict';

  const LOBBY_COOKIE = 'cockpit_lobby';
  const PASSWORD_COOKIE = 'cockpit_password';

  /** Value of cookie `name` in a document.cookie style string, or ''. */
  function parseCookie(header, name) {
    for (const part of String(header || '').split(';')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      if (part.slice(0, i).trim() === name) {
        try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; }
      }
    }
    return '';
  }

  /** '?lobby=..&password=..' for an {lobby, password} object (only what is set), or ''. */
  function query(auth) {
    const q = new URLSearchParams();
    if (auth && auth.lobby) q.set('lobby', auth.lobby);
    if (auth && auth.password) q.set('password', auth.password);
    const s = q.toString();
    return s ? '?' + s : '';
  }

  const api = { LOBBY_COOKIE, PASSWORD_COOKIE, parseCookie, query };
  if (typeof document === 'undefined') {            // Node: tests only
    if (typeof module !== 'undefined') module.exports = api;
    return;
  }

  const stored = () => ({ lobby: parseCookie(document.cookie, LOBBY_COOKIE), password: parseCookie(document.cookie, PASSWORD_COOKIE) });
  function setCookie(name, value) {
    document.cookie = `${name}=${encodeURIComponent(value)}; Max-Age=${value ? 31536000 : 0}; Path=/; SameSite=Lax` +
      (location.protocol === 'https:' ? '; Secure' : '');
  }
  function save(auth) {
    setCookie(LOBBY_COOKIE, auth.lobby || '');
    setCookie(PASSWORD_COOKIE, auth.password || '');
  }

  /** The lobby and password to use: from the address (and then remembered) or from the cookies. Empty lobby = the relay's default lobby. */
  function current() {
    const p = new URLSearchParams(location.search);
    if (p.get('lobby') || p.get('password')) {
      const auth = { lobby: p.get('lobby') || '', password: p.get('password') || '' };
      save(auth);
      return auth;
    }
    return stored();
  }

  /** This browser has chosen a lobby before (the lobby page asks until it has). */
  const isChosen = () => !!stored().lobby;

  /** The cookies hold exactly this login, so links do not need to carry it. */
  const persisted = (auth) => { const s = stored(); return !!auth && (auth.lobby || '') === s.lobby && (auth.password || '') === s.password; };

  /** Link to another page; the lobby and password go into the address only when the cookies could not be stored. */
  function url(page, extra, auth) {
    const q = new URLSearchParams();
    if (auth && !persisted(auth)) {
      if (auth.lobby) q.set('lobby', auth.lobby);
      if (auth.password) q.set('password', auth.password);
    }
    for (const [k, v] of Object.entries(extra || {})) q.set(k, v);
    const s = q.toString();
    return page + (s ? '?' + s : '');
  }

  let open = false;
  /**
   * The login dialog: user name, lobby (drop-down of the relay's lobbies), optional password.
   * opts.reason: 'first' (nothing chosen yet), 'bad password', 'unknown lobby', 'change' (the player wants another lobby).
   * Stores the choice in the cookies (and the name in the player-name slot 1) and reloads without lobby / password in the address.
   */
  async function prompt(opts) {
    if (open) return;
    open = true;
    const reason = (opts && opts.reason) || 'first';
    const cur = stored();
    let lobbies = [{ name: 'Default', protected: false }], preferred = 'Default';
    try {
      const r = await fetch('/api/lobbies', { cache: 'no-store' });
      const j = await r.json();
      if (Array.isArray(j.lobbies) && j.lobbies.length) { lobbies = j.lobbies; preferred = j.default || lobbies[0].name; }
    } catch { /* relay not reachable: the field still offers the default */ }
    const initial = lobbies.some((l) => l.name === cur.lobby) ? cur.lobby : preferred;

    const wrap = document.createElement('div');
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-labelledby', 'lgTitle');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:1000;display:grid;place-items:center;background:rgba(3,5,8,.82);' +
      'font:15px/1.5 Bahnschrift,"Segoe UI",system-ui,sans-serif;color:#e8edf5';
    const field = 'width:100%;padding:10px 12px;font:inherit;background:#06080b;color:inherit;border:1px solid #4a525d;border-radius:4px';
    const label = 'display:block;margin:12px 0 4px;font-size:12px;letter-spacing:.16em;text-transform:uppercase;color:#9aa4b2';
    wrap.innerHTML =
      '<form style="width:min(440px,92vw);padding:24px 26px;background:#10141a;border:1px solid #333b45;border-left:6px solid #ffa800;' +
      'box-shadow:0 12px 40px rgba(0,0,0,.6)">' +
      '<h2 id="lgTitle" style="margin:0 0 6px;font-size:22px;font-style:italic;letter-spacing:.04em;text-transform:uppercase"></h2>' +
      '<p id="lgText" style="margin:0 0 6px;color:#9aa4b2"></p>' +
      `<label for="lgName" style="${label}">Username</label>` +
      `<input id="lgName" maxlength="5" autocomplete="off" spellcheck="false" placeholder="NAME" style="${field};text-transform:uppercase;letter-spacing:.12em">` +
      `<label for="lgLobby" style="${label}">Lobby</label>` +
      `<select id="lgLobby" style="${field}"></select>` +
      `<label for="lgPw" style="${label}">Password (optional)</label>` +
      `<input id="lgPw" type="password" autocomplete="off" spellcheck="false" placeholder="only if the lobby needs one" style="${field}">` +
      '<div style="display:flex;justify-content:flex-end;margin-top:16px">' +
      '<button type="submit" style="padding:9px 26px;border:0;font:inherit;font-weight:800;font-style:italic;background:#ffa800;color:#170c00;cursor:pointer">JOIN</button></div>' +
      '</form>';
    document.body.appendChild(wrap);
    const title = { first: 'Join a lobby', change: 'Change lobby', 'bad password': 'Password not accepted', 'unknown lobby': 'Lobby not found' }[reason] || 'Join a lobby';
    const text = {
      first: 'Enter your name and choose the lobby you want to play in. Most lobbies need no password.',
      change: 'Choose another lobby. Most lobbies need no password.',
      'bad password': 'This lobby needs a password, and the one given was not accepted. Enter the right one, or choose another lobby.',
      'unknown lobby': 'The relay has no lobby with that name any more. Choose one from the list.',
    }[reason] || '';
    wrap.querySelector('#lgTitle').textContent = title;
    wrap.querySelector('#lgText').textContent = text;
    const sel = wrap.querySelector('#lgLobby');
    for (const l of lobbies) {
      const o = document.createElement('option');
      o.value = l.name;
      o.textContent = l.name + (l.protected ? '  (password)' : '');
      sel.appendChild(o);
    }
    sel.value = initial;
    const nameInput = wrap.querySelector('#lgName');
    if (root.PlayerName) {
      nameInput.value = root.PlayerName.get(1);
      nameInput.addEventListener('input', () => { nameInput.value = root.PlayerName.clean(nameInput.value); });
    }
    const pw = wrap.querySelector('#lgPw');
    (nameInput.value ? sel : nameInput).focus();
    wrap.querySelector('form').onsubmit = (e) => {
      e.preventDefault();
      if (root.PlayerName) root.PlayerName.set(1, nameInput.value);
      save({ lobby: sel.value, password: pw.value });
      const u = new URL(location.href);
      u.searchParams.delete('lobby');
      u.searchParams.delete('password');
      location.replace(u.toString());
    };
  }

  Object.assign(api, { current, isChosen, persisted, url, prompt });
  root.CockpitLogin = api;
})(typeof window !== 'undefined' ? window : globalThis);
