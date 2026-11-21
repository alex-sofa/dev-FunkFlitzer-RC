// Access token handling for the browser pages (lobby, cockpit, splitscreen).
//   * ?token=... in the address is accepted and remembered in a cookie ("cockpit_token", one year)
//   * without a token in the address the cookie is used, so links do not have to carry the secret
//   * if the server refuses the token (or none was given and the server needs one) the page shows a prompt;
//     the entered token is stored in the cookie and the page reloads
// The server decides whether a token is needed, so nothing is asked while the relay runs without a token.
(function (root) {
  'use strict';

  const NAME = 'cockpit_token';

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

  const api = { NAME, parseCookie };
  if (typeof document === 'undefined') {            // Node: tests only
    if (typeof module !== 'undefined') module.exports = api;
    return;
  }

  const stored = () => parseCookie(document.cookie, NAME);
  function save(value) {
    document.cookie = `${NAME}=${encodeURIComponent(value)}; Max-Age=31536000; Path=/; SameSite=Lax` +
      (location.protocol === 'https:' ? '; Secure' : '');
  }

  /** The token to use: from the address (and then remembered) or from the cookie; '' if there is none. */
  function current() {
    const fromUrl = new URLSearchParams(location.search).get('token');
    if (fromUrl) { save(fromUrl); return fromUrl; }
    return stored();
  }

  /** Cookie holds this token, so links do not need to carry it. */
  const persisted = (token) => !!token && stored() === token;

  /** Link to another page; the token goes into the address only when the cookie could not be stored. */
  function url(page, extra, token) {
    const q = new URLSearchParams();
    if (token && !persisted(token)) q.set('token', token);
    for (const [k, v] of Object.entries(extra || {})) q.set(k, v);
    const s = q.toString();
    return page + (s ? '?' + s : '');
  }

  let open = false;
  /**
   * Ask for the token. `missing` = none was given, otherwise the given one was refused.
   * Shows one dialog, stores the entry in the cookie and reloads without ?token= in the address.
   */
  function prompt(opts) {
    if (open) return;
    open = true;
    const missing = !!(opts && opts.missing);

    const wrap = document.createElement('div');
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-labelledby', 'tokTitle');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:1000;display:grid;place-items:center;background:rgba(3,5,8,.82);' +
      'font:15px/1.5 Bahnschrift,"Segoe UI",system-ui,sans-serif;color:#e8edf5';
    wrap.innerHTML =
      '<form style="width:min(440px,92vw);padding:24px 26px;background:#10141a;border:1px solid #333b45;border-left:6px solid #ffa800;' +
      'box-shadow:0 12px 40px rgba(0,0,0,.6)">' +
      '<h2 id="tokTitle" style="margin:0 0 6px;font-size:22px;font-style:italic;letter-spacing:.04em;text-transform:uppercase"></h2>' +
      '<p id="tokText" style="margin:0 0 14px;color:#9aa4b2"></p>' +
      '<input id="tokInput" type="password" autocomplete="off" spellcheck="false" aria-label="Access token" placeholder="Access token" ' +
      'style="width:100%;padding:10px 12px;font:inherit;background:#06080b;color:inherit;border:1px solid #4a525d;border-radius:4px">' +
      '<div style="display:flex;justify-content:flex-end;margin-top:14px">' +
      '<button type="submit" style="padding:9px 26px;border:0;font:inherit;font-weight:800;font-style:italic;background:#ffa800;color:#170c00;cursor:pointer">SAVE</button></div>' +
      '</form>';
    document.body.appendChild(wrap);
    wrap.querySelector('#tokTitle').textContent = missing ? 'Access token missing' : 'Access token not accepted';
    wrap.querySelector('#tokText').textContent = missing
      ? 'This server needs an access token. Enter it once; this browser remembers it.'
      : 'The server refused the token. Enter the right one; this browser remembers it.';
    const input = wrap.querySelector('#tokInput');
    input.focus();
    wrap.querySelector('form').onsubmit = (e) => {
      e.preventDefault();
      const v = input.value.trim();
      if (!v) { input.focus(); return; }
      save(v);
      const u = new URL(location.href);
      u.searchParams.delete('token');
      location.replace(u.toString());
    };
  }

  Object.assign(api, { current, persisted, url, prompt });
  root.CockpitToken = api;
})(typeof window !== 'undefined' ? window : globalThis);
