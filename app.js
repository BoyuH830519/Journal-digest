/* Journal digest page.
 *
 * Reads data.json + heartbeat.json (written by build_page.py) and renders one
 * card per article. "存進Zotero" writes a journalArticle item + child note straight
 * to the Zotero Web API v3 from the browser; Zotero is the only store.
 *
 * Safety: every piece of article-derived text reaches the DOM through
 * textContent only. Links are built solely by doiUrl() / pmidUrl().
 * The API key lives in localStorage and is never written to the page.
 */
(function () {
  'use strict';

  var API_BASE = 'https://api.zotero.org';
  var KEPT_TAG = 'jd-kept';
  var COLLECTION_NAME = 'Journal digest';
  var STALE_HOURS = 36;
  var NO_SUMMARY = '（此篇沒有摘要）';
  var IPHONE_HINT = '若在 iPhone 上使用，請從主畫面圖示開啟本頁（Safari 分頁與主畫面 App 的儲存空間是分開的）。';

  /* ------------------------------------------------------------------ */
  /* Pure logic (exported for node tests)                                */
  /* ------------------------------------------------------------------ */

  function str(v) {
    return v === null || v === undefined ? '' : String(v);
  }

  function escapeHtml(s) {
    return str(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function stripDoiPrefix(doi) {
    return str(doi).trim()
      .replace(/^(?:https?:\/\/)?(?:dx\.)?doi\.org\//i, '')
      .replace(/^doi:\s*/i, '');
  }

  /** Lower-cased bare DOI, used for every comparison. */
  function normalizeDoi(doi) {
    return stripDoiPrefix(doi).toLowerCase();
  }

  function encodeSegment(seg) {
    // encodeURIComponent leaves ! ' ( ) * alone; encode those too.
    return encodeURIComponent(seg).replace(/[!'()*]/g, function (c) {
      return '%' + c.charCodeAt(0).toString(16).toUpperCase();
    });
  }

  /** https://doi.org/<encoded DOI>, or '' when the value is not a DOI. */
  function doiUrl(doi) {
    var d = stripDoiPrefix(doi);
    if (!/^10\.[^/\s]+\/\S/.test(d)) return '';
    return 'https://doi.org/' + d.split('/').map(encodeSegment).join('/');
  }

  /** PubMed URL only for an all-digit PMID. */
  function pmidUrl(pmid) {
    var p = str(pmid).trim();
    return /^\d+$/.test(p) ? 'https://pubmed.ncbi.nlm.nih.gov/' + p + '/' : '';
  }

  /** Zotero creators from authors_struct, else from flat author strings. */
  function buildCreators(article) {
    var out = [];
    var structs = article && article.authors_struct;
    if (Array.isArray(structs) && structs.length) {
      structs.forEach(function (p) {
        if (!p || typeof p !== 'object') return;
        var name = str(p.name).trim();
        var family = str(p.family).trim();
        var given = str(p.given).trim();
        if (name) {
          out.push({ creatorType: 'author', name: name });
        } else if (family && given) {
          out.push({ creatorType: 'author', firstName: given, lastName: family });
        } else if (family || given) {
          out.push({ creatorType: 'author', name: family || given });
        }
      });
      return out;
    }
    (article && article.authors || []).forEach(function (s) {
      var n = str(s).trim();
      if (n) out.push({ creatorType: 'author', name: n });
    });
    return out;
  }

  /** Zotero journalArticle item; field names match /items/new?itemType=journalArticle. */
  function buildItem(article, issue, collectionKey) {
    var a = article || {};
    var iss = issue || {};
    var tags = [{ tag: KEPT_TAG }];
    (a.tags || []).forEach(function (t) {
      var s = str(t).trim();
      if (s) tags.push({ tag: s, type: 1 });
    });
    var item = {
      itemType: 'journalArticle',
      title: str(a.title),
      creators: buildCreators(a),
      publicationTitle: str(iss.journal),
      volume: str(iss.volume),
      issue: str(iss.issue),
      pages: str(a.page),
      date: str(a.date || a.published),
      DOI: stripDoiPrefix(a.doi),
      ISSN: str(iss.issn),
      url: /^https?:\/\//i.test(str(a.url).trim()) ? str(a.url).trim() : doiUrl(a.doi),
      tags: tags,
      collections: collectionKey ? [collectionKey] : []
    };
    var pmid = str(a.pmid).trim();
    if (/^\d+$/.test(pmid)) item.PMID = pmid;  // native journalArticle field (not a "PMID: n" line in extra)
    return item;
  }

  /** Lower-case, whitespace collapsed, trimmed. */
  function normalizeTitle(title) {
    return str(title).toLowerCase().replace(/\s+/g, ' ').trim();
  }

  /** All-digit PMID of an article, or ''. */
  function articlePmid(article) {
    var p = str(article && article.pmid).trim();
    return /^\d+$/.test(p) ? p : '';
  }

  /**
   * Title-fallback identity: journal + volume + issue + normalised title
   * (only used for records with neither DOI nor all-digit PMID).
   */
  function titleKey(journal, volume, issue, title) {
    var t = normalizeTitle(title);
    if (!t) return '';
    return JSON.stringify([normalizeTitle(journal), normalizeTitle(volume), normalizeTitle(issue), t]);
  }

  /**
   * Stable identity of an article: DOI, else all-digit PMID, else
   * journal/volume/issue/title (taken from `issue`, the data.json issue object).
   */
  function articleId(article, issue) {
    var d = normalizeDoi(article && article.doi);
    if (d) return 'doi:' + d;
    var p = articlePmid(article);
    if (p) return 'pmid:' + p;
    var iss = issue || {};
    return 'title:' + titleKey(iss.journal, iss.volume, iss.issue, article && article.title);
  }

  /**
   * Index of Zotero items (as returned by GET .../items/top?tag=jd-kept):
   * {doi: {}, pmid: {}, title: {}} each mapping identifier -> item key.
   * PMID comes from data.PMID when it holds digits, else from "PMID: n" in data.extra.
   * Only items with neither DOI nor PMID go into the title index, keyed by
   * publicationTitle/volume/issue/title.
   */
  function buildKeptIndex(items) {
    var idx = { doi: {}, pmid: {}, title: {} };
    (items || []).forEach(function (it) {
      var d = (it && it.data) || {};
      var key = str((it && it.key) || d.key);
      if (!key) return;
      var doi = normalizeDoi(d.DOI);
      if (doi) idx.doi[doi] = key;
      var m = /\d+/.exec(str(d.PMID));
      var pmid = m ? m[0] : '';
      if (!pmid) {
        var em = /^\s*PMID:\s*(\d+)\s*$/im.exec(str(d.extra));
        pmid = em ? em[1] : '';
      }
      if (pmid) idx.pmid[pmid] = key;
      if (!doi && !pmid) {
        var t = titleKey(d.publicationTitle, d.volume, d.issue, d.title);
        if (t) idx.title[t] = key;
      }
    });
    return idx;
  }

  function hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

  /**
   * Item key of the kept Zotero item matching `article` (in data.json `issue`), or null.
   * DOI if the article has one; else all-digit PMID; else journal/volume/issue/title.
   */
  function findKept(index, article, issue) {
    if (!index) return null;
    var doi = normalizeDoi(article && article.doi);
    if (doi) return hasOwn(index.doi, doi) ? index.doi[doi] : null;
    var pmid = articlePmid(article);
    if (pmid) return hasOwn(index.pmid, pmid) ? index.pmid[pmid] : null;
    var iss = issue || {};
    var t = titleKey(iss.journal, iss.volume, iss.issue, article && article.title);
    return t && hasOwn(index.title, t) ? index.title[t] : null;
  }

  /**
   * Pending notes are stored as JSON {"<userId>": {"<articleId>": "<itemKey>"}}.
   * Returns the map for `userId` (invalid entries and the old flat format ignored).
   */
  function pendingNotesFor(raw, userId) {
    var out = {};
    if (!userId) return out;
    var all;
    try { all = JSON.parse(raw || '{}'); } catch (e) { return out; }
    var mine = all && typeof all === 'object' && !Array.isArray(all) ? all[String(userId)] : null;
    if (!mine || typeof mine !== 'object' || Array.isArray(mine)) return out;
    Object.keys(mine).forEach(function (id) {
      var k = mine[id];
      if (typeof k === 'string' && /^[A-Za-z0-9]+$/.test(k)) out[id] = k;
    });
    return out;
  }

  /** New stored JSON with `articleId` set to `itemKey` (or removed) for `userId`; '' when empty. */
  function updatePendingNotes(raw, userId, articleId, itemKey) {
    var all;
    try { all = JSON.parse(raw || '{}'); } catch (e) { all = {}; }
    if (!all || typeof all !== 'object' || Array.isArray(all)) all = {};
    var next = {};
    Object.keys(all).forEach(function (uid) {  // keep valid per-user maps, drop old flat entries
      var m = pendingNotesFor(raw, uid);
      if (Object.keys(m).length) next[uid] = m;
    });
    if (userId) {
      var u = String(userId);
      var mine = next[u] || {};
      if (itemKey) mine[articleId] = itemKey; else delete mine[articleId];
      if (Object.keys(mine).length) next[u] = mine; else delete next[u];
    }
    return Object.keys(next).length ? JSON.stringify(next) : '';
  }

  /** Child-note HTML; every text piece escaped. '' when there is nothing to note. */
  function buildNoteHtml(article) {
    var a = article || {};
    var tldr = str(a.tldr).trim();
    var findings = (a.key_findings || []).map(str).filter(function (f) { return f.trim(); });
    if (!tldr && !findings.length) return '';
    var html = '<h2>TL;DR</h2><p>' + escapeHtml(tldr || NO_SUMMARY) + '</p>';
    if (findings.length) {
      html += '<h3>Key findings</h3><ul>' + findings.map(function (f) {
        return '<li>' + escapeHtml(f) + '</li>';
      }).join('') + '</ul>';
    }
    return html;
  }

  /** Zotero write response -> {ok, key, code, message} for object `index`. */
  function parseWriteResponse(body, index) {
    var i = String(index || 0);
    var obj = body;
    if (typeof body === 'string') {
      try { obj = JSON.parse(body); } catch (e) {
        return { ok: false, key: null, code: null, message: '回應不是 JSON：' + body.slice(0, 200) };
      }
    }
    if (!obj || typeof obj !== 'object') {
      return { ok: false, key: null, code: null, message: '回應是空的' };
    }
    if (obj.failed && obj.failed[i]) {
      var f = obj.failed[i];
      return { ok: false, key: null, code: f.code === undefined ? null : f.code, message: str(f.message) };
    }
    var key = (obj.success && obj.success[i]) ||
      (obj.successful && obj.successful[i] && obj.successful[i].key) ||
      (obj.unchanged && obj.unchanged[i]);
    if (key) return { ok: true, key: str(key), code: null, message: '' };
    return { ok: false, key: null, code: null, message: '回應中沒有這筆的成功紀錄' };
  }

  /**
   * issues: data.json issues. opts: {journals: array of keys (empty = all),
   * hideKept: bool, kept: index from buildKeptIndex, isKept: optional
   * function(article, issue) overriding the index lookup, query: string}.
   * Returns [{issue, articles}] with empty issues dropped.
   */
  function filterArticles(issues, opts) {
    var o = opts || {};
    var journals = o.journals && o.journals.length ? o.journals : null;
    var isKept = o.isKept || function (a, iss) { return !!findKept(o.kept, a, iss); };
    var terms = str(o.query).toLowerCase().split(/\s+/).filter(Boolean);
    var out = [];
    (issues || []).forEach(function (issue) {
      if (journals && journals.indexOf(issue.key) === -1) return;
      var arts = (issue.articles || []).filter(function (a) {
        if (o.hideKept && isKept(a, issue)) return false;
        if (!terms.length) return true;
        var hay = [str(a.title), (a.tags || []).map(str).join(' '), str(a.tldr)].join(' ').toLowerCase();
        return terms.every(function (t) { return hay.indexOf(t) !== -1; });
      });
      if (arts.length) out.push({ issue: issue, articles: arts });
    });
    return out;
  }

  function formatAuthors(article) {
    var list = (article.authors || []).map(str).filter(Boolean);
    if (!list.length && Array.isArray(article.authors_struct)) {
      list = article.authors_struct.map(function (p) {
        return p ? (str(p.name) || (str(p.given) + ' ' + str(p.family)).trim()) : '';
      }).filter(Boolean);
    }
    if (!list.length) return '';
    var s = list.slice(0, 5).join(', ');
    if (list.length > 5) s += ', et al. (' + list.length + ' authors)';
    return s;
  }

  /** ISO timestamp -> 'YYYY-MM-DD HH:mm' in Asia/Taipei (UTC+8). */
  function formatTaipei(iso) {
    var t = Date.parse(iso);
    if (isNaN(t)) return str(iso);
    var d = new Date(t + 8 * 3600 * 1000);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
      ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
  }

  var Logic = {
    normalizeDoi: normalizeDoi,
    doiUrl: doiUrl,
    pmidUrl: pmidUrl,
    buildCreators: buildCreators,
    buildItem: buildItem,
    buildNoteHtml: buildNoteHtml,
    escapeHtml: escapeHtml,
    parseWriteResponse: parseWriteResponse,
    filterArticles: filterArticles,
    normalizeTitle: normalizeTitle,
    titleKey: titleKey,
    pendingNotesFor: pendingNotesFor,
    updatePendingNotes: updatePendingNotes,
    articleId: articleId,
    buildKeptIndex: buildKeptIndex,
    findKept: findKept,
    formatAuthors: formatAuthors,
    formatTaipei: formatTaipei
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = Logic;
  if (typeof document === 'undefined') return;

  /* ------------------------------------------------------------------ */
  /* Storage (every access guarded)                                      */
  /* ------------------------------------------------------------------ */

  var LS_KEY = 'jd.apiKey';
  var LS_UID = 'jd.userId';
  var LS_COLL = 'jd.collectionKey';
  var memory = {};      // fallback when localStorage is unavailable
  var memSession = {};  // fallback when sessionStorage is unavailable

  function lsGet(k) {
    try { var v = window.localStorage.getItem(k); if (v !== null) return v; } catch (e) { /* unavailable */ }
    return Object.prototype.hasOwnProperty.call(memory, k) ? memory[k] : null;
  }
  function lsSet(k, v) {
    memory[k] = v;
    try { window.localStorage.setItem(k, v); return true; } catch (e) { return false; }
  }
  function lsDel(k) {
    delete memory[k];
    try { window.localStorage.removeItem(k); } catch (e) { /* unavailable */ }
  }
  function ssGet(k) {
    try { var v = window.sessionStorage.getItem(k); if (v !== null) return v; } catch (e) { /* unavailable */ }
    return Object.prototype.hasOwnProperty.call(memSession, k) ? memSession[k] : null;
  }
  function ssSet(k, v) {
    memSession[k] = v;
    try { window.sessionStorage.setItem(k, v); } catch (e) { /* unavailable */ }
  }
  function ssDel(k) {
    delete memSession[k];
    try { window.sessionStorage.removeItem(k); } catch (e) { /* unavailable */ }
  }

  function creds() {
    var key = lsGet(LS_KEY);
    var uid = lsGet(LS_UID);
    return key && uid ? { key: key, uid: uid } : null;
  }

  function newWriteToken() {
    var b = new Uint8Array(16);
    window.crypto.getRandomValues(b);
    return Array.prototype.map.call(b, function (x) { return (x < 16 ? '0' : '') + x.toString(16); }).join('');
  }

  function tokenFor(storeKey) {
    var t = ssGet(storeKey);
    if (!t || !/^[0-9a-f]{32}$/.test(t)) {
      t = newWriteToken();
      ssSet(storeKey, t);
    }
    return t;
  }

  /* ------------------------------------------------------------------ */
  /* DOM helpers                                                          */
  /* ------------------------------------------------------------------ */

  function $(id) { return document.getElementById(id); }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = str(text);
    return e;
  }

  function safeLink(href, text, cls) {
    var a = el('a', cls, text);
    a.href = href;  // only ever doiUrl()/pmidUrl() output
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return a;
  }

  function journalClass(key) {
    return 'j-' + str(key).toLowerCase().replace(/[^a-z0-9_-]/g, '');
  }

  /* ------------------------------------------------------------------ */
  /* State                                                                */
  /* ------------------------------------------------------------------ */

  var state = {
    issues: [],
    kept: buildKeptIndex([]),
    journals: [],
    hideKept: false,
    query: '',
    log: [],
    cards: [],      // ctx = {id, article, issue, card, btn, status}
    cardsById: {}   // articleId -> ctx of the card currently in the DOM
  };

  // Per-article transient state, keyed by articleId(); survives re-renders.
  var perArticle = {};   // id -> {noteKey, busy, msg, isError}
  var sessionKept = {};  // id -> true (412 seen but the kept list has not caught up)

  // Pending-note item keys survive reloads and 清除金鑰: localStorage per Zotero user ID
  // (memory fallback via lsGet/lsSet). Only the current user's entries are used.
  var LS_PENDING = 'jd.pendingNotes';

  function currentUid() {
    return (creds() || {}).uid || '';
  }

  function setPendingNote(id, itemKey) {
    var uid = currentUid();
    if (uid) {
      var next = updatePendingNotes(lsGet(LS_PENDING), uid, id, itemKey || null);
      if (next) lsSet(LS_PENDING, next); else lsDel(LS_PENDING);
    }
    pa(id).noteKey = itemKey || null;
  }

  function pa(id) {
    if (!hasOwn(perArticle, id)) {
      var saved = pendingNotesFor(lsGet(LS_PENDING), currentUid())[id];
      perArticle[id] = { noteKey: saved || null, busy: false, msg: '', isError: false };
    }
    return perArticle[id];
  }

  function isKept(article, issue) {
    return !!findKept(state.kept, article, issue) || hasOwn(sessionKept, articleId(article, issue));
  }

  /** For 隱藏已存進Zotero: a card still waiting for its note is not hidden. */
  function isKeptForFilter(article, issue) {
    return isKept(article, issue) && !pa(articleId(article, issue)).noteKey;
  }

  /** The ctx of the card for the same article that is in the DOM now (after any re-render). */
  function live(ctx) {
    return state.cardsById[ctx.id] || ctx;
  }

  /* ------------------------------------------------------------------ */
  /* Errors                                                               */
  /* ------------------------------------------------------------------ */

  function ApiError(kind, status, text, wait) {
    this.kind = kind;        // 'network' | 'http' | 'object' | 'busy'
    this.status = status;
    this.text = str(text);
    this.wait = wait || 0;   // seconds from Retry-After / Backoff
  }

  function errorMessage(err) {
    if (err instanceof ApiError) {
      if (err.kind === 'busy') return 'Zotero 忙線中，請 ' + err.wait + ' 秒後再試';
      if (err.kind === 'network') return '離線或無法連線到 Zotero';
      if (err.kind === 'object') return 'Zotero 拒絕此筆' + (err.status ? '（' + err.status + '）' : '') + '：' + err.text.slice(0, 200);
      if (err.status === 403) return '金鑰無效或權限不足，請到設定檢查';
      if ((err.status === 429 || err.status === 503) && err.wait > 0) return 'Zotero 忙線中，請 ' + err.wait + ' 秒後再試';
      if (err.status === 429 || err.status === 503) return 'Zotero 忙線中，請稍後再試';
      return 'HTTP ' + err.status + '：' + err.text.slice(0, 200);
    }
    return '發生錯誤：' + str(err && err.message ? err.message : err).slice(0, 200);
  }

  function showBanner(msg) {
    $('banner-text').textContent = msg;
    $('banner').hidden = false;
  }

  /* ------------------------------------------------------------------ */
  /* Zotero API                                                           */
  /* ------------------------------------------------------------------ */

  function logRequest(method, path, status) {
    state.log.push({ time: new Date(), method: method, path: path, status: status });
    if (state.log.length > 20) state.log.shift();
    renderDiag();
  }

  function renderDiag() {
    var list = $('diag');
    list.replaceChildren();
    state.log.slice().reverse().forEach(function (r) {
      var t = new Date(r.time.getTime() + 8 * 3600 * 1000).toISOString().slice(11, 19);  // Taipei HH:mm:ss
      list.appendChild(el('li', null, t + '  ' + r.method + ' ' + r.path + '  →  ' + r.status));
    });
  }

  var notBefore = 0;  // epoch ms; no request is sent before this (Retry-After / Backoff)
  var MAX_WAIT_S = 3600;

  function headerSeconds(res, name) {
    var v = parseFloat(res.headers.get(name));
    return isFinite(v) && v > 0 ? Math.min(v, MAX_WAIT_S) : 0;
  }

  /** fetch wrapper; apiKeyOverride is used by the settings check before saving. */
  function api(method, path, body, writeToken, apiKeyOverride) {
    var waitMs = notBefore - Date.now();
    if (waitMs > 0) {
      var waitS = Math.ceil(waitMs / 1000);
      logRequest(method, path, '未送出（等待 ' + waitS + ' 秒）');
      return Promise.reject(new ApiError('busy', 0, '', waitS));
    }
    var key = apiKeyOverride || (creds() || {}).key;
    var headers = { 'Zotero-API-Key': key, 'Zotero-API-Version': '3' };
    var init = {
      method: method,
      headers: headers,
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer'
    };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      if (writeToken) headers['Zotero-Write-Token'] = writeToken;
      init.body = JSON.stringify(body);
    }
    return fetch(API_BASE + path, init).then(function (res) {
      logRequest(method, path, res.status);
      var wait = Math.max(headerSeconds(res, 'Retry-After'), headerSeconds(res, 'Backoff'));
      if (wait > 0) notBefore = Math.max(notBefore, Date.now() + wait * 1000);
      return res.text().then(function (text) {
        var json = null;
        try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
        return { status: res.status, ok: res.ok, text: text, json: json, wait: Math.ceil(wait) };
      });
    }, function () {
      logRequest(method, path, '連線失敗');
      throw new ApiError('network', 0, '');
    });
  }

  function requireOk(r) {
    if (!r.ok) throw new ApiError('http', r.status, r.text, r.wait);
    return r;
  }

  /** GET every page (limit=100&start=0,100,…) until a short page; resolves to the full list. */
  function getAllPages(path) {
    var all = [];
    var start = 0;
    var sep = path.indexOf('?') === -1 ? '?' : '&';
    function page() {
      return api('GET', path + sep + 'limit=100&start=' + start).then(requireOk).then(function (r) {
        var items = Array.isArray(r.json) ? r.json : [];
        all = all.concat(items);
        if (items.length < 100 || start >= 10000) return all;
        start += 100;
        return page();
      });
    }
    return page();
  }

  function refreshKept() {
    var c = creds();
    if (!c) return Promise.resolve(state.kept);
    return getAllPages('/users/' + encodeURIComponent(c.uid) + '/items/top?tag=' + KEPT_TAG)
      .then(function (items) {
        state.kept = buildKeptIndex(items);
        syncKeptButtons();
        return state.kept;
      });
  }

  var collectionPromise = null;  // shared in-flight lookup/creation

  function ensureCollection() {
    var cached = lsGet(LS_COLL);
    if (cached) return Promise.resolve(cached);
    if (collectionPromise) return collectionPromise;
    collectionPromise = lookupOrCreateCollection().then(function (k) {
      collectionPromise = null;  // the key is cached in storage from here on
      return k;
    }, function (err) {
      collectionPromise = null;
      throw err;
    });
    return collectionPromise;
  }

  function lookupOrCreateCollection() {
    var c = creds();
    var uidPath = '/users/' + encodeURIComponent(c.uid);
    return getAllPages(uidPath + '/collections/top').then(function (list) {
      for (var i = 0; i < list.length; i++) {
        var d = list[i] && list[i].data;
        if (d && d.name === COLLECTION_NAME) {
          var k = list[i].key || d.key;
          lsSet(LS_COLL, k);
          return k;
        }
      }
      return api('POST', uidPath + '/collections', [{ name: COLLECTION_NAME }], tokenFor('jd.wt.collection'))
        .then(requireOk).then(function (w) {
          var pr = parseWriteResponse(w.json || w.text);
          if (!pr.ok) throw new ApiError('object', pr.code, pr.message);
          ssDel('jd.wt.collection');
          lsSet(LS_COLL, pr.key);
          return pr.key;
        });
    });
  }

  /* ------------------------------------------------------------------ */
  /* Keep flow                                                            */
  /* ------------------------------------------------------------------ */

  /** Paint a (possibly freshly rendered) card from the per-article state. */
  function applyCardState(ctx) {
    var s = pa(ctx.id);
    ctx.status.textContent = s.msg;
    ctx.status.classList.toggle('error', s.isError);
    if (s.noteKey) {  // the item is saved, only the note is missing
      ctx.btn.textContent = '書目已存，筆記失敗，點此重試';
      ctx.btn.disabled = s.busy;
      ctx.card.classList.add('kept');
    } else if (isKept(ctx.article, ctx.issue)) {
      ctx.btn.textContent = '已存進Zotero';
      ctx.btn.disabled = true;
      ctx.card.classList.add('kept');
    } else {
      ctx.btn.textContent = '存進Zotero';
      ctx.btn.disabled = s.busy;
      ctx.card.classList.remove('kept');
    }
  }

  function setStatus(ctx, msg, isError) {
    var s = pa(ctx.id);
    s.msg = msg;
    s.isError = !!isError;
    applyCardState(live(ctx));
  }

  function markKept(ctx, msg) {
    var s = pa(ctx.id);
    setPendingNote(ctx.id, null);  // note written / found / not needed
    s.busy = false;
    sessionKept[ctx.id] = true;  // stays kept even if the next list refresh lags
    setStatus(ctx, msg || '', false);
  }

  function syncKeptButtons() {
    state.cards.forEach(applyCardState);
  }

  function failCard(ctx, err) {
    var msg = errorMessage(err);
    pa(ctx.id).busy = false;
    setStatus(ctx, msg, true);
    showBanner(msg);
  }

  function noteFailed(ctx, itemKey, err) {
    var s = pa(ctx.id);
    setPendingNote(ctx.id, itemKey);  // persisted, so the retry survives a reload
    s.busy = false;
    var msg = '書目已存，筆記失敗：' + errorMessage(err);
    setStatus(ctx, msg, true);
    showBanner(msg);
  }

  /**
   * The item exists (already kept, 412, or a pending note retry):
   * create the note only if the item has no child note yet.
   */
  function ensureNote(ctx, itemKey) {
    var c = creds();
    if (!buildNoteHtml(ctx.article)) {
      markKept(ctx, '已存入 Zotero');
      return Promise.resolve();
    }
    return api('GET', '/users/' + encodeURIComponent(c.uid) + '/items/' + encodeURIComponent(itemKey) +
      '/children?limit=100')
      .then(requireOk)
      .then(function (r) {
        var kids = Array.isArray(r.json) ? r.json : [];
        var hasNote = kids.some(function (k) { return k && k.data && k.data.itemType === 'note'; });
        if (hasNote) {
          markKept(ctx, '已存入 Zotero');
          return null;
        }
        return postNote(ctx, itemKey);
      }, function (err) {
        if (err instanceof ApiError && err.kind === 'http' && err.status === 404) return itemGone(ctx, itemKey);
        noteFailed(ctx, itemKey, err);
      });
  }

  /** Drop every kept-index entry that points at `itemKey`. */
  function forgetItem(itemKey) {
    ['doi', 'pmid', 'title'].forEach(function (k) {
      Object.keys(state.kept[k]).forEach(function (id) {
        if (state.kept[k][id] === itemKey) delete state.kept[k][id];
      });
    });
  }

  /**
   * The item behind a pending/kept card no longer exists in Zotero (children GET -> 404).
   * Forget it and repaint from a fresh kept list. Never re-creates the item.
   */
  function itemGone(ctx, itemKey) {
    setPendingNote(ctx.id, null);
    delete sessionKept[ctx.id];
    forgetItem(itemKey);
    return refreshKept().then(function () {
      forgetItem(itemKey);  // the list may lag behind the deletion
      var other = findKept(state.kept, ctx.article, ctx.issue);
      if (other) {  // kept under a different item: make sure that one has the note
        setStatus(ctx, '確認筆記中…', false);
        return ensureNote(ctx, other);
      }
      pa(ctx.id).busy = false;
      setStatus(ctx, 'Zotero 中已找不到這筆書目，可重新存進Zotero', false);
      return null;
    }, function (err) { failCard(ctx, err); });
  }

  function postNote(ctx, itemKey) {
    var c = creds();
    var html = buildNoteHtml(ctx.article);
    if (!html) {
      markKept(ctx, '已存入 Zotero（此篇沒有摘要，未建立筆記）');
      return Promise.resolve();
    }
    var tokKey = 'jd.nt.' + itemKey;
    return api('POST', '/users/' + encodeURIComponent(c.uid) + '/items',
      [{ itemType: 'note', parentItem: itemKey, note: html }], tokenFor(tokKey))
      .then(function (r) {
        if (r.status === 412) return;  // this note write already went through
        requireOk(r);
        var pr = parseWriteResponse(r.json || r.text);
        if (!pr.ok) throw new ApiError('object', pr.code, pr.message);
      })
      .then(function () {
        ssDel(tokKey);
        markKept(ctx, '已存入 Zotero');
      }, function (err) { noteFailed(ctx, itemKey, err); });
  }

  function onKeep(ctx) {
    var c = creds();
    if (!c) {
      openSettings('尚未設定 Zotero API 金鑰，請先在這裡設定。' + IPHONE_HINT);
      return;
    }
    var s = pa(ctx.id);
    if (s.busy) return;
    s.busy = true;

    if (s.noteKey) {  // retry only the note (children check first: an earlier try may have landed)
      setStatus(ctx, '重試筆記中…', false);
      ensureNote(ctx, s.noteKey);
      return;
    }

    var tokKey = 'jd.wt.' + ctx.id;
    setStatus(ctx, '確認 Zotero 中是否已有此篇…', false);

    refreshKept()
      .then(function () {
        var already = findKept(state.kept, ctx.article, ctx.issue);
        if (already) {  // e.g. an earlier response was lost after Zotero stored the item
          setStatus(ctx, '已在 Zotero 中，確認筆記中…', false);
          return ensureNote(ctx, already);
        }
        setStatus(ctx, '寫入 Zotero 中…', false);
        return ensureCollection().then(function (collKey) {
          var item = buildItem(ctx.article, ctx.issue, collKey);
          return api('POST', '/users/' + encodeURIComponent(c.uid) + '/items', [item], tokenFor(tokKey))
            .then(function (r) {
              if (r.status === 412) {
                // Zotero stores a write token only after a SUCCESSFUL write, so an earlier
                // request with this token created the item. Never mint a new token here.
                return refreshKept().then(function () {
                  var existing = findKept(state.kept, ctx.article, ctx.issue);
                  if (existing) {
                    setStatus(ctx, '書目已存，確認筆記中…', false);
                    return ensureNote(ctx, existing);
                  }
                  markKept(ctx, '已寫入 Zotero（先前的請求已成功，清單尚未更新）');
                  return null;
                });
              }
              requireOk(r);
              var pr = parseWriteResponse(r.json || r.text);
              if (!pr.ok) {
                lsDel(LS_COLL);  // a stale cached collection is the usual per-object failure
                ssDel(tokKey);
                throw new ApiError('object', pr.code, pr.message);
              }
              ssDel(tokKey);
              sessionKept[ctx.id] = true;
              setStatus(ctx, '書目已存，寫入筆記中…', false);
              return postNote(ctx, pr.key);
            });
        });
      })
      .catch(function (err) { failCard(ctx, err); });
  }

  /* ------------------------------------------------------------------ */
  /* Settings                                                             */
  /* ------------------------------------------------------------------ */

  function openSettings(msg) {
    var m = $('settings-msg');
    m.textContent = msg || '';
    m.hidden = !msg;
    $('settings').hidden = false;
    renderKeyStatus();
    $('settings').scrollIntoView({ block: 'start' });
  }

  function renderKeyStatus(extra) {
    var c = creds();
    var s = c ? '已設定金鑰（user ID ' + c.uid + '）' : '尚未設定金鑰';
    $('key-status').textContent = extra ? s + '。' + extra : s;
  }

  function saveCredentials(key, uid) {
    var okKey = lsSet(LS_KEY, key);
    var okUid = lsSet(LS_UID, String(uid));
    var ok = okKey && okUid;
    lsDel(LS_COLL);
    $('api-key').value = '';
    perArticle = {};  // re-read this user's pending notes
    render();
    return ok ? '' : '此瀏覽器無法保存設定（只在本次開啟有效）。' + IPHONE_HINT;
  }

  function onSaveKey() {
    var key = $('api-key').value.trim();
    var manualUid = $('manual-uid').value.trim();
    if (!key) { renderKeyStatus('請先輸入金鑰'); return; }
    var btn = $('save-key');
    btn.disabled = true;
    renderKeyStatus('驗證中…');

    if (!$('manual-uid-field').hidden && manualUid) {
      if (!/^\d+$/.test(manualUid)) { btn.disabled = false; renderKeyStatus('user ID 必須是數字'); return; }
      var warn = saveCredentials(key, manualUid);
      btn.disabled = false;
      renderKeyStatus('已手動儲存（未經 /keys/current 驗證）' + (warn ? '。' + warn : ''));
      refreshKept().catch(function (err) { showBanner(errorMessage(err)); });
      return;
    }

    api('GET', '/keys/current', undefined, null, key).then(function (r) {
      if (!r.ok) throw new ApiError('http', r.status, r.text);
      var j = r.json || {};
      var user = (j.access && j.access.user) || {};
      var missing = [];
      if (!user.library) missing.push('library access');
      if (!user.write) missing.push('write access');
      if (!user.notes) missing.push('notes access');
      if (!j.userID) missing.push('userID');
      if (missing.length) {
        renderKeyStatus('金鑰缺少權限：' + missing.join('、') + '。請在 zotero.org/settings/keys 修改後再試');
        return;
      }
      var warn = saveCredentials(key, j.userID);
      renderKeyStatus('已驗證：' + str(j.username) + (warn ? '。' + warn : ''));
      $('manual-uid-field').hidden = true;
      return refreshKept().catch(function (err) { showBanner(errorMessage(err)); });
    }).catch(function (err) {
      if (err instanceof ApiError && err.kind === 'network') {
        $('manual-uid-field').hidden = false;
        renderKeyStatus('無法從瀏覽器呼叫 /keys/current（' + errorMessage(err) +
          '）。可手動輸入 user ID 後再按「驗證並儲存」');
      } else {
        renderKeyStatus(errorMessage(err));
      }
    }).then(function () { btn.disabled = false; });
  }

  function onClearKey() {
    lsDel(LS_KEY);
    lsDel(LS_UID);
    lsDel(LS_COLL);
    $('api-key').value = '';
    state.kept = buildKeptIndex([]);
    collectionPromise = null;
    sessionKept = {};       // another account must not inherit 已存進Zotero marks
    perArticle = {};        // pending notes stay stored per user ID (jd.pendingNotes)
    $('banner').hidden = true;
    $('banner-text').textContent = '';
    render();
    renderKeyStatus('已清除');
  }

  /* ------------------------------------------------------------------ */
  /* Rendering                                                            */
  /* ------------------------------------------------------------------ */

  function renderHeader(hb, hbError) {
    var u = $('updated');
    if (hbError || !hb) {
      u.textContent = '無法讀取更新狀態（heartbeat.json）';
      u.classList.add('alert');
      return;
    }
    var text = '最後更新 ' + formatTaipei(hb.run_at);
    var alert = false;
    var t = Date.parse(hb.run_at);
    if (isNaN(t) || Date.now() - t > STALE_HOURS * 3600 * 1000) {
      text += ' · 已超過 ' + STALE_HOURS + ' 小時未更新';
      alert = true;
    }
    if (hb.status !== 'OK') {
      text += ' · 狀態 ' + str(hb.status) + '：' + str(hb.detail).slice(0, 300);
      alert = true;
    }
    u.textContent = text;
    u.classList.toggle('alert', alert);
  }

  function renderChips() {
    var box = $('journal-chips');
    box.replaceChildren();
    var seen = [];
    state.issues.forEach(function (i) {
      if (seen.every(function (s) { return s.key !== i.key; })) seen.push({ key: i.key, name: i.journal || i.key });
    });
    var all = el('button', 'chip' + (state.journals.length ? '' : ' on'), '全部');
    all.type = 'button';
    all.addEventListener('click', function () { state.journals = []; renderChips(); render(); });
    box.appendChild(all);
    seen.forEach(function (j) {
      var on = state.journals.indexOf(j.key) !== -1;
      var b = el('button', 'chip ' + journalClass(j.key) + (on ? ' on' : ''), j.name);
      b.type = 'button';
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.addEventListener('click', function () {
        var idx = state.journals.indexOf(j.key);
        if (idx === -1) state.journals.push(j.key); else state.journals.splice(idx, 1);
        renderChips();
        render();
      });
      box.appendChild(b);
    });
  }

  function renderCard(article, issue) {
    var card = el('article', 'card ' + journalClass(issue.key));

    var h = el('h3', 'title');
    var href = doiUrl(article.doi);
    h.appendChild(href ? safeLink(href, article.title) : el('span', null, article.title));
    card.appendChild(h);

    var authors = formatAuthors(article);
    card.appendChild(el('p', 'authors', authors || '(authors unavailable)'));

    var meta = [];
    if (article.page) meta.push('p. ' + str(article.page));
    if (article.date || article.published) meta.push(str(article.date || article.published));
    var types = (article.publication_types || []).map(str).filter(Boolean);
    if (types.length) meta.push(types.join(', '));
    if (article.toc_section) meta.push(str(article.toc_section));
    card.appendChild(el('p', 'meta', meta.join(' · ')));

    var tags = (article.tags || []).map(str).filter(Boolean);
    if (tags.length) {
      var tagBox = el('div', 'tags');
      tags.forEach(function (t) { tagBox.appendChild(el('span', 'tag', t)); });
      card.appendChild(tagBox);
    }

    var tldr = str(article.tldr).trim();
    if (tldr) {
      var box = el('div', 'tldr');
      box.appendChild(el('div', 'label', 'TL;DR'));
      box.appendChild(el('p', null, tldr));
      card.appendChild(box);
    } else {
      card.appendChild(el('p', 'nosummary', NO_SUMMARY));
    }

    var findings = (article.key_findings || []).map(str).filter(Boolean);
    if (findings.length) {
      var fb = el('div', 'findings');
      fb.appendChild(el('div', 'label', 'Key findings'));
      var ul = el('ul');
      findings.forEach(function (f) { ul.appendChild(el('li', null, f)); });
      fb.appendChild(ul);
      card.appendChild(fb);
    }

    var links = el('p', 'links');
    var purl = pmidUrl(article.pmid);
    if (purl) {
      links.appendChild(document.createTextNode('PMID: '));
      links.appendChild(safeLink(purl, str(article.pmid).trim()));
    } else if (article.pmid) {
      links.textContent = 'PMID: ' + str(article.pmid);
    }
    if (links.childNodes.length) card.appendChild(links);

    var actions = el('div', 'actions');
    var btn = el('button', 'btn btn-primary keep', '存進Zotero');
    btn.type = 'button';
    var status = el('p', 'status');
    status.setAttribute('aria-live', 'polite');
    actions.appendChild(btn);
    actions.appendChild(status);
    card.appendChild(actions);

    var ctx = { id: articleId(article, issue), article: article, issue: issue, card: card, btn: btn, status: status };
    btn.addEventListener('click', function () { onKeep(ctx); });
    state.cards.push(ctx);
    state.cardsById[ctx.id] = ctx;
    applyCardState(ctx);
    return card;
  }

  function render() {
    var main = $('issues');
    main.replaceChildren();
    state.cards = [];
    state.cardsById = {};
    var groups = filterArticles(state.issues, {
      journals: state.journals, hideKept: state.hideKept, isKept: isKeptForFilter, query: state.query
    });
    if (!groups.length) {
      main.appendChild(el('p', 'empty', state.issues.length ? '沒有符合條件的文章' : '目前沒有資料'));
      return;
    }
    groups.forEach(function (g) {
      var sec = el('section', 'issue ' + journalClass(g.issue.key));
      var head = el('header', 'issue-head');
      head.appendChild(el('h2', null, g.issue.journal || g.issue.key));
      head.appendChild(el('p', 'issue-sub',
        'Vol ' + str(g.issue.volume) + ', Issue ' + str(g.issue.issue) + ' · ' + g.articles.length + ' 篇'));
      sec.appendChild(head);
      g.articles.forEach(function (a) { sec.appendChild(renderCard(a, g.issue)); });
      main.appendChild(sec);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Init                                                                 */
  /* ------------------------------------------------------------------ */

  function getJson(url) {
    return fetch(url, { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error(url + ' HTTP ' + r.status);
      return r.json();
    });
  }

  function init() {
    $('settings-btn').addEventListener('click', function () {
      if ($('settings').hidden) openSettings(); else $('settings').hidden = true;
    });
    $('close-settings').addEventListener('click', function () { $('settings').hidden = true; });
    $('save-key').addEventListener('click', onSaveKey);
    $('clear-key').addEventListener('click', onClearKey);
    $('banner-close').addEventListener('click', function () { $('banner').hidden = true; });
    $('hide-kept').addEventListener('change', function (e) { state.hideKept = e.target.checked; render(); });
    $('search').addEventListener('input', function (e) { state.query = e.target.value; render(); });

    getJson('heartbeat.json').then(function (hb) { renderHeader(hb, false); }, function () { renderHeader(null, true); });

    getJson('data.json').then(function (data) {
      state.issues = Array.isArray(data && data.issues) ? data.issues : [];
      renderChips();
      render();
      if (creds()) refreshKept().catch(function (err) { showBanner(errorMessage(err)); });
    }, function (err) {
      showBanner('無法載入 data.json：' + str(err && err.message));
      render();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
