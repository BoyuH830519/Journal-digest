/* Journal digest - light or dark page.
   Loaded before the stylesheet and not deferred, so the colours are right at the first paint.
   Puts data-theme="light" or "dark" on <html>: the reader's own choice (設定 > 外觀, kept in
   this browser only), or the system's setting when no choice was made. style.css has the
   colours for both; app.js draws the three buttons and calls JDTheme.set(). */
(function () {
  'use strict';

  var KEY = 'jd.theme';  // 'light' | 'dark'; no entry = follow the system
  var memory = null;     // the choice when localStorage is unavailable
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function choice() {
    var v = memory;
    try { var s = window.localStorage.getItem(KEY); if (s !== null) v = s; } catch (e) { /* unavailable */ }
    return v === 'light' || v === 'dark' ? v : 'system';
  }

  function apply() {
    var c = choice();
    var dark = c === 'dark' || (c === 'system' && !!(mq && mq.matches));
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  }

  /** c: 'light' | 'dark' | anything else = follow the system. */
  function set(c) {
    var own = c === 'light' || c === 'dark';
    memory = own ? c : null;
    try {
      if (own) window.localStorage.setItem(KEY, c);
      else window.localStorage.removeItem(KEY);
    } catch (e) { /* unavailable: the choice lasts until the page is closed */ }
    apply();
  }

  apply();
  // The system switches between light and dark (for example at sunset): follow it when no choice was made.
  if (mq) {
    if (mq.addEventListener) mq.addEventListener('change', apply);
    else if (mq.addListener) mq.addListener(apply);
  }

  window.JDTheme = { choice: choice, set: set };
})();
