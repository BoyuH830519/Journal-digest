/* Journal digest page.
 *
 * Reads data.json + heartbeat.json (written by build_page.py) and renders one
 * full-height card per article in a horizontal scroll-snap list: a swipe left or right
 * only moves to the next or previous article; 存進Zotero and 已確認 are buttons. "存進Zotero" writes a
 * journalArticle item + child note straight to the Zotero Web API v3 from the browser.
 * "已確認" hides an article for good: the confirmed ids are kept in localStorage and,
 * when a key is set, in one standalone Zotero note (tag jd-state) so every device
 * agrees. Zotero is the only remote store.
 *
 * Safety: every piece of article-derived text reaches the DOM through
 * textContent only. Links are built solely by doiUrl() / pmidUrl().
 * The API key lives in localStorage and is never written to the page.
 */
(function () {
  'use strict';

  var API_BASE = 'https://api.zotero.org';
  var API_TIMEOUT_MS = 30000;  // a Zotero request without an answer for this long counts as failed
  var KEPT_RECHECK_MS = 4000;  // a 412 for an item the kept list does not show: look again after this long
  var KEPT_TAG = 'jd-kept';
  var STATE_TAG = 'jd-state';                       // the one note that lists the 已確認 articles
  var STATE_NOTE_TITLE = 'Journal digest 已確認清單';
  var DONE_KEEP_DAYS = 180;                         // data.json only reaches back 90 days
  // Same list as ARTICLE_TYPES in enrich.py / build_page.py.
  var ARTICLE_TYPES = ['Clinical trial', 'Observational study', 'Basic / translational',
    'Review / Guideline', 'Case report', 'Letter / Commentary', 'Other'];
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

  /**
   * Journal, volume, issue, ISSN and issue year that describe `article`. In an ordinary issue they
   * are the issue's. An issue with `batch` is a weekly batch across several journals: its `volume`
   * and `issue` are the ISO year and week, so every value is the article's own, and stays empty
   * for an article that is ahead of print. `abbr` is set only for a batch.
   */
  function biblio(article, issue) {
    var a = article || {};
    var i = issue || {};
    if (i.batch) {
      return {
        journal: str(a.journal || a.journal_abbr).trim(), abbr: str(a.journal_abbr || a.journal).trim(),
        volume: str(a.volume), issue: str(a.issue), issn: str(a.issn), year: str(a.issue_year)
      };
    }
    return { journal: str(i.journal), abbr: '', volume: str(i.volume), issue: str(i.issue), issn: str(i.issn), year: str(i.issue_year) };
  }

  /** Zotero journalArticle item; field names match /items/new?itemType=journalArticle. */
  function buildItem(article, issue, collectionKey) {
    var a = article || {};
    var b = biblio(a, issue);
    var tags = [{ tag: KEPT_TAG }];
    (a.tags || []).forEach(function (t) {
      var s = str(t).trim();
      if (s) tags.push({ tag: s, type: 1 });
    });
    var item = {
      itemType: 'journalArticle',
      title: str(a.title),
      creators: buildCreators(a),
      publicationTitle: b.journal,
      volume: b.volume,
      issue: b.issue,
      pages: str(a.page),
      date: str(a.date || a.published),
      DOI: stripDoiPrefix(a.doi),
      ISSN: b.issn,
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
    var b = biblio(article, issue);
    return 'title:' + titleKey(b.journal, b.volume, b.issue, article && article.title);
  }

  /**
   * Index of Zotero items (as returned by GET .../items/top?tag=jd-kept):
   * {doi: {}, pmid: {}, title: {}} each mapping identifier -> item key, and
   * added: {} mapping item key -> data.dateAdded in ms since the epoch (items whose dateAdded
   * cannot be read are left out of it).
   * PMID comes from data.PMID when it holds digits, else from "PMID: n" in data.extra.
   * Only items with neither DOI nor PMID go into the title index, keyed by
   * publicationTitle/volume/issue/title.
   */
  function buildKeptIndex(items) {
    var idx = { doi: {}, pmid: {}, title: {}, added: {} };
    (items || []).forEach(function (it) {
      var d = (it && it.data) || {};
      var key = str((it && it.key) || d.key);
      if (!key) return;
      var added = parseUtcMs(d.dateAdded);
      if (added !== null) idx.added[key] = added;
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
   * Zotero's dateAdded ("2026-12-15T03:12:44Z", always UTC) -> ms since the epoch, or null.
   * A value without a time zone is read as UTC too, not as the browser's local time.
   */
  function parseUtcMs(v) {
    var t = str(v).trim();
    if (!/^\d{4}-\d{2}-\d{2}/.test(t)) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(t)) t += 'T00:00:00Z';
    else if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(t)) t = t.replace(' ', 'T') + 'Z';
    var ms = Date.parse(t);
    return isNaN(ms) ? null : ms;
  }

  /** When the kept item `itemKey` was added to Zotero (ms), or null when not known. */
  function keptAddedMs(index, itemKey) {
    if (!index || !index.added || !itemKey || !hasOwn(index.added, itemKey)) return null;
    return index.added[itemKey];
  }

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
    var b = biblio(article, issue);
    var t = titleKey(b.journal, b.volume, b.issue, article && article.title);
    return t && hasOwn(index.title, t) ? index.title[t] : null;
  }

  // Stored in place of an item key from the moment an item write is sent until its answer is
  // seen: Zotero may hold the item although the page never learned its key (answer lost,
  // 30 s limit, page closed). Never a real key: Zotero item keys are 8 upper-case characters.
  var ITEM_UNKNOWN = 'unknown';

  /**
   * Pending notes are stored as JSON {"<userId>": {"<articleId>": "<itemKey>"}}
   * (ITEM_UNKNOWN in place of the item key: see above).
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

  /** The article's type from data.json when it is one of ARTICLE_TYPES, else 'Other'. */
  function articleType(article) {
    var t = str(article && article.article_type);
    return ARTICLE_TYPES.indexOf(t) === -1 ? 'Other' : t;
  }

  /** {type: number of articles} over the groups returned by filterArticles (every type present). */
  function countByType(groups) {
    var n = {};
    ARTICLE_TYPES.forEach(function (t) { n[t] = 0; });
    (groups || []).forEach(function (g) {
      (g.articles || []).forEach(function (a) { n[articleType(a)] += 1; });
    });
    return n;
  }

  /** Epoch ms -> 'YYYYMMDD' in Asia/Taipei (UTC+8). */
  function taipeiYmd(ms) {
    var d = new Date(ms + 8 * 3600 * 1000);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return '' + d.getUTCFullYear() + p(d.getUTCMonth() + 1) + p(d.getUTCDate());
  }

  /**
   * When the article was saved to Zotero (ms), or null. The kept item's dateAdded wins; else
   * `sessionValue`, the moment this page's own item write succeeded (a number), for an item the
   * kept list does not show yet. Anything else (true, undefined) is not a time.
   */
  function savedTime(index, article, issue, sessionValue) {
    var t = keptAddedMs(index, findKept(index, article, issue));
    if (t !== null) return t;
    return validMs(sessionValue) ? sessionValue : null;
  }

  function validMs(ms) { return typeof ms === 'number' && isFinite(ms); }

  /** 'YYYY-MM-DD 存入' (Asia/Taipei date of a save time in ms), or '存入時間不明'. */
  function keptDayLabel(ms) {
    if (!validMs(ms)) return '存入時間不明';
    var y = taipeiYmd(ms);
    return y.slice(0, 4) + '-' + y.slice(4, 6) + '-' + y.slice(6) + ' 存入';
  }

  /** The state of a saved article on its row: '已存 12/15' (Asia/Taipei), or '已存 Zotero' when the time is not known. */
  function keptStateText(ms) {
    if (!validMs(ms)) return '已存 Zotero';
    var y = taipeiYmd(ms);
    return '已存 ' + y.slice(4, 6) + '/' + y.slice(6);
  }

  /**
   * The 已存 list's order: newest save first, articles without a time last; equal times keep
   * their order. `items` is not changed; timeOf(item) gives ms or null.
   */
  function sortByKeptTime(items, timeOf) {
    return (items || []).map(function (x, i) {
      var t = timeOf(x);
      return { x: x, i: i, t: validMs(t) ? t : null };
    }).sort(function (a, b) {
      if (a.t !== b.t) {
        if (a.t === null) return 1;
        if (b.t === null) return -1;
        return b.t - a.t;
      }
      return a.i - b.i;
    }).map(function (e) { return e.x; });
  }

  /** Case-insensitive A-Z compare, for the filter buttons. */
  function compareNoCase(a, b) {
    var x = str(a).toLowerCase();
    var y = str(b).toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  }

  /** ARTICLE_TYPES in the order of the type buttons: A-Z, case ignored, 'Other' last. */
  function typesForDisplay() {
    return ARTICLE_TYPES.filter(function (t) { return t !== 'Other'; }).sort(compareNoCase)
      .concat(ARTICLE_TYPES.indexOf('Other') === -1 ? [] : ['Other']);
  }

  /**
   * HTML of the Zotero note that lists the 已確認 articles: {articleId: 'YYYYMMDD'} becomes
   * one "jd:<YYYYMMDD>:<percent-encoded id>" entry per line (only A-Z a-z 0-9 - _ . ~ %).
   */
  function buildStateNote(map) {
    var lines = Object.keys(map || {}).sort().map(function (id) {
      return 'jd:' + map[id] + ':' + encodeSegment(id);
    });
    return '<h1>' + escapeHtml(STATE_NOTE_TITLE) + '</h1>' +
      '<p>由 Journal digest 閱讀頁自動維護，記錄已按「已確認」的文章。請勿手動編輯或刪除。</p>' +
      '<pre>' + lines.join('\n') + '</pre>';
  }

  /** Every "jd:<YYYYMMDD>:<encoded id>" entry found in the note -> {articleId: 'YYYYMMDD'} (earliest date wins). */
  function parseStateNote(html) {
    var map = {};
    var re = /jd:(\d{8}):([A-Za-z0-9._~%-]+)/g;
    var s = str(html);
    var m;
    while ((m = re.exec(s))) {
      var id;
      try { id = decodeURIComponent(m[2]); } catch (e) { continue; }
      if (id && (!hasOwn(map, id) || m[1] < map[id])) map[id] = m[1];
    }
    return map;
  }

  /**
   * `map` with the pending changes applied: ops = {articleId: 'YYYYMMDD' (add) | '-' (remove)}.
   * An id already in `map` keeps its date. Inputs are not modified.
   */
  function applyDoneOps(map, ops) {
    var out = {};
    Object.keys(map || {}).forEach(function (id) { out[id] = map[id]; });
    Object.keys(ops || {}).forEach(function (id) {
      if (ops[id] === '-') delete out[id];
      else if (!hasOwn(out, id)) out[id] = ops[id];
    });
    return out;
  }

  /** Union of several {articleId: 'YYYYMMDD'} maps; an id found in more than one keeps its earliest date. */
  function unionDone(maps) {
    var out = {};
    (maps || []).forEach(function (m) {
      Object.keys(m || {}).forEach(function (id) {
        if (!hasOwn(out, id) || m[id] < out[id]) out[id] = m[id];
      });
    });
    return out;
  }

  /** `map` without the entries dated more than `keepDays` days before `todayYmd` (or with a malformed date). */
  function pruneDone(map, todayYmd, keepDays) {
    function day(ymd) {
      return Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)) / 86400000;
    }
    var out = {};
    var limit = day(str(todayYmd)) - keepDays;
    Object.keys(map || {}).forEach(function (id) {
      var d = str(map[id]);
      if (/^\d{8}$/.test(d) && day(d) >= limit) out[id] = d;
    });
    return out;
  }

  function sameMap(a, b) {
    var ka = Object.keys(a || {});
    return ka.length === Object.keys(b || {}).length &&
      ka.every(function (k) { return hasOwn(b, k) && a[k] === b[k]; });
  }

  /**
   * issues: data.json issues. opts: {journals: array of keys (empty = all),
   * types: array of ARTICLE_TYPES entries (empty = all),
   * hideKept: bool, kept: index from buildKeptIndex, isKept: optional
   * function(article, issue) overriding the index lookup,
   * onlyKept: bool - only the articles isKept says yes to (hideKept and hideDone then do not apply),
   * hideDone: bool, isDone: function(article, issue) for 已確認, query: string}.
   * Returns [{issue, articles}] with empty issues dropped.
   */
  function filterArticles(issues, opts) {
    var o = opts || {};
    var journals = o.journals && o.journals.length ? o.journals : null;
    var types = o.types && o.types.length ? o.types : null;
    var isKept = o.isKept || function (a, iss) { return !!findKept(o.kept, a, iss); };
    var isDone = o.isDone || function () { return false; };
    var terms = str(o.query).toLowerCase().split(/\s+/).filter(Boolean);
    var out = [];
    (issues || []).forEach(function (issue) {
      if (journals && journals.indexOf(issue.key) === -1) return;
      var arts = (issue.articles || []).filter(function (a) {
        if (types && types.indexOf(articleType(a)) === -1) return false;
        if (o.onlyKept) {
          if (!isKept(a, issue)) return false;
        } else {
          if (o.hideKept && isKept(a, issue)) return false;
          if (o.hideDone && isDone(a, issue)) return false;
        }
        if (!terms.length) return true;
        var hay = [str(a.title), (a.tags || []).map(str).join(' '), str(a.tldr)].join(' ').toLowerCase();
        return terms.every(function (t) { return hay.indexOf(t) !== -1; });
      });
      if (arts.length) out.push({ issue: issue, articles: arts });
    });
    return out;
  }

  /** The first author for the card, with ' et al.' when there are more. Zotero still gets every author. */
  function formatAuthors(article) {
    var list = (article.authors || []).map(str).filter(Boolean);
    if (!list.length && Array.isArray(article.authors_struct)) {
      list = article.authors_struct.map(function (p) {
        return p ? (str(p.name) || (str(p.given) + ' ' + str(p.family)).trim()) : '';
      }).filter(Boolean);
    }
    if (!list.length) return '';
    return list[0] + (list.length > 1 ? ' et al.' : '');
  }

  // NLM title abbreviations of the journals in journals.yaml, for the citation line on the card.
  var JOURNAL_ABBR = {
    nejm: 'N Engl J Med',
    blood: 'Blood',
    blood_advances: 'Blood Adv',
    ajh: 'Am J Hematol',
    lancet_hematology: 'Lancet Haematol',
    haematologica: 'Haematologica',
    leukemia: 'Leukemia',
    bone_marrow_transplantation: 'Bone Marrow Transplant'
  };

  /**
   * Citation line for the card, e.g. 'Lancet Haematol 2026;13:e945-e955': journal, then
   * year;volume:pages with whatever of the three is known. '' when none is known.
   * A journal without an abbreviation here is shown by its full name.
   * The year is the issue's own (issue.issue_year, from PubMed). Only an issue archived without
   * it falls back to the year of the article's online date, which can be the year before.
   * In a weekly batch (see biblio) the journal, year and volume are the article's own; an article
   * ahead of print then reads 'JAMA Netw Open 2026'.
   */
  function formatCitation(article, issue) {
    var a = article || {};
    var i = issue || {};
    var b = biblio(a, i);
    var m = /^\s*(\d{4})\s*$/.exec(b.year) || /^\s*(\d{4})/.exec(str(a.date || a.published));
    var year = m ? m[1] : '';
    var vol = b.volume.trim();
    var page = str(a.page).trim();
    if (!year && !vol && !page) return '';
    var s = b.abbr || (hasOwn(JOURNAL_ABBR, str(i.key)) ? JOURNAL_ABBR[str(i.key)] : str(i.journal || i.key).trim());
    if (year) s += ' ' + year;
    if (vol) s += (year ? ';' : ' ') + vol;
    if (page) s += (year || vol ? ':' : ' ') + page;
    return s.trim();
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

  /**
   * Split a TL;DR into plain and key parts, for colouring the key results:
   * effect sizes (HR, OR, RR, risk difference with their number), P values and
   * percentages (but not the "95%" of a confidence interval). Returns
   * [{text, key}] whose texts join back to the input.
   */
  var TLDR_KEY_RE = new RegExp(
    '\\b(?:(?:[Ss]tratified|[Aa]djusted|[Uu]nadjusted)\\s+)?' +
      '(?:HR|aHR|sHR|OR|aOR|RR|IRR|[Hh]azard ratio|[Oo]dds ratio|[Rr]isk ratio|[Rr]isk difference)' +
      '\\s*[:=]?\\s*[-\u2212]?\\d+(?:\\.\\d+)?(?:\\s*percentage points)?' +
    '|\\b[Pp]\\s*[<>=\u2264\u2265\uff1c\uff1e]\\s*0?\\.\\d+' +
    '|[-\u2212]?\\d+(?:\\.\\d+)?\\s*%(?!\\s*CI)', 'g');
  function tldrParts(text) {
    var s = String(text == null ? '' : text), out = [], last = 0, m;
    TLDR_KEY_RE.lastIndex = 0;
    while ((m = TLDR_KEY_RE.exec(s)) !== null) {
      if (!m[0]) { TLDR_KEY_RE.lastIndex++; continue; }
      if (m.index > last) out.push({ text: s.slice(last, m.index), key: false });
      out.push({ text: m[0], key: true });
      last = m.index + m[0].length;
    }
    if (last < s.length) out.push({ text: s.slice(last), key: false });
    return out;
  }

  /**
   * First movement of a touch on a card (dx, dy in px from where it began): 'up' = the 已確認
   * swipe, 'other' = left to the browser (scrolling the text, the next card), '' = too small to tell.
   * `slop`: the movement that is still too small (3 px; SWIPE_TAP_SLOP_PX from the button row, so
   * that a tap on 存進Zotero whose finger slips a little stays a tap).
   */
  /**
   * The choices of 存入的資料夾 in 設定: every collection of the library (subcollections too),
   * labelled with its path ("Hematology › Lymphoma") and sorted by that label. `list` is the
   * answer of GET /users/<id>/collections (objects with key and data.name / data.parentCollection).
   */
  function collectionOptions(list) {
    var byKey = {};
    (Array.isArray(list) ? list : []).forEach(function (c) {
      var d = (c && c.data) || {};
      var k = (c && c.key) || d.key;
      if (k) byKey[k] = { key: k, name: str(d.name) || k, parent: d.parentCollection || '' };
    });
    function label(c) {
      var parts = [];
      var seen = {};
      for (var x = c; x && !seen[x.key]; x = byKey[x.parent]) { seen[x.key] = true; parts.unshift(x.name); }
      return parts.join(' › ');
    }
    return Object.keys(byKey).map(function (k) { return { key: k, label: label(byKey[k]) }; })
      .sort(function (a, b) { return a.label < b.label ? -1 : a.label > b.label ? 1 : 0; });
  }

  var SWIPE_DONE_PX = 90;  // how far up a card is dragged before letting go means 已確認
  var SWIPE_TAP_SLOP_PX = 12;
  function swipeIntent(dx, dy, slop) {
    var min = slop || 3;
    if (Math.abs(dx) < min && Math.abs(dy) < min) return '';
    return dy < 0 && -dy > Math.abs(dx) ? 'up' : 'other';
  }

  // Short journal names: chips, filter buttons, card header.
  var JOURNAL_SHORT = {
    nejm: 'NEJM', blood: 'Blood', leukemia: 'Leukemia', haematologica: 'Haematologica',
    lancet_hematology: 'Lancet Haematol', bone_marrow_transplantation: 'BMT',
    blood_advances: 'Blood Adv', ajh: 'AJH', jama_network: 'JAMA'
  };
  function journalShort(issue) {
    return JOURNAL_SHORT[str(issue && issue.key).toLowerCase()] || str(issue && (issue.journal || issue.key));
  }

  /** Journals {key, name} in the order of the filter buttons: short name A-Z, case ignored. */
  function journalsForDisplay(list) {
    return (list || []).slice().sort(function (a, b) {
      return compareNoCase(journalShort({ key: a.key, journal: a.name }), journalShort({ key: b.key, journal: b.name }));
    });
  }

  /**
   * Groups {issue, articles} (from filterArticles) in the order of the cards and the list column:
   * by the journal's short name A-Z, case ignored, as the filter buttons; the issues of one
   * journal keep their order in data.json (newest first). The input is not changed.
   */
  function groupsForDisplay(groups) {
    return (groups || []).map(function (g, i) { return { g: g, i: i }; }).sort(function (a, b) {
      return compareNoCase(journalShort(a.g.issue), journalShort(b.g.issue)) || a.i - b.i;
    }).map(function (e) { return e.g; });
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
    ARTICLE_TYPES: ARTICLE_TYPES,
    articleType: articleType,
    countByType: countByType,
    taipeiYmd: taipeiYmd,
    buildStateNote: buildStateNote,
    parseStateNote: parseStateNote,
    applyDoneOps: applyDoneOps,
    unionDone: unionDone,
    pruneDone: pruneDone,
    sameMap: sameMap,
    normalizeTitle: normalizeTitle,
    titleKey: titleKey,
    pendingNotesFor: pendingNotesFor,
    ITEM_UNKNOWN: ITEM_UNKNOWN,
    updatePendingNotes: updatePendingNotes,
    articleId: articleId,
    buildKeptIndex: buildKeptIndex,
    findKept: findKept,
    parseUtcMs: parseUtcMs,
    keptAddedMs: keptAddedMs,
    keptDayLabel: keptDayLabel,
    savedTime: savedTime,
    keptStateText: keptStateText,
    sortByKeptTime: sortByKeptTime,
    compareNoCase: compareNoCase,
    typesForDisplay: typesForDisplay,
    journalShort: journalShort,
    journalsForDisplay: journalsForDisplay,
    groupsForDisplay: groupsForDisplay,
    formatAuthors: formatAuthors,
    formatCitation: formatCitation,
    biblio: biblio,
    tldrParts: tldrParts,
    swipeIntent: swipeIntent,
    collectionOptions: collectionOptions,
    SWIPE_DONE_PX: SWIPE_DONE_PX,
    SWIPE_TAP_SLOP_PX: SWIPE_TAP_SLOP_PX,
    formatTaipei: formatTaipei
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = Logic;
  if (typeof document === 'undefined') return;

  /* ------------------------------------------------------------------ */
  /* Storage (every access guarded)                                      */
  /* ------------------------------------------------------------------ */

  var LS_KEY = 'jd.apiKey';
  var LS_HINT = 'jd.swipeHintSeen';
  var LS_UP_HINT = 'jd.upHintSeen';  // set by the first 已確認 swipe (see swipeUi)
  var LS_UID = 'jd.userId';
  var LS_COLL = 'jd.collectionKey';
  // 存入的資料夾 chosen in 設定: absent = the collection COLLECTION_NAME (found or created), 'root' =
  // no collection (My Library), any other value = that collection's key. Kept per browser.
  var LS_COLL_PICK = 'jd.collectionPick';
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

  // Short journal names for the chips and the card header (full name as the fallback).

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
    types: [],        // selected ARTICLE_TYPES entries (empty = all)
    showDone: false,  // false: 已確認 and 已存進Zotero articles are left out
    keptOnly: false,  // true: the 已存 list - only the articles that are in Zotero
    restoredId: '',   // the article last brought back with 復原
    query: '',
    runAt: '',        // heartbeat run_at, for the line under the title
    ready: false,     // first render done
    log: [],
    cards: [],      // ctx = {id, article, issue, card, btn, doneBtn, status}
    cardsById: {},  // articleId -> ctx of the card currently in the DOM
    openId: ''      // the card on screen
  };

  // Computer layout (style.css, same width): journal and type list on the left, one card at
  // a time on the right, paged like on a phone.
  var desktopMq = window.matchMedia ? window.matchMedia('(min-width: 1024px)') : null;
  function isDesktop() { return !!(desktopMq && desktopMq.matches); }
  // The element that got the focus from the Tab key, not from a click (a key press itself makes
  // any focused element :focus-visible, so that cannot tell the two apart). See the keydown handler.
  var focusedByKey = null;
  var lastInputPointer = true;
  function focusRing(el) { return !!el && el === focusedByKey; }
  // Phone width with a touch screen: 已確認 is a swipe up on the card, and style.css shows no
  // 已確認 button on an article that is not yet 已確認 (the same two conditions there).
  var coarseMq = window.matchMedia ? window.matchMedia('(pointer: coarse)') : null;
  function swipeUi() { return !isDesktop() && !!(coarseMq && coarseMq.matches); }
  var HINT_SWIPE = '卡片往上滑＝已確認，左右滑＝換文章';
  function hintSeen() { return lsGet(swipeUi() ? LS_UP_HINT : LS_HINT) === '1'; }

  // Per-article transient state, keyed by articleId(); survives re-renders.
  var perArticle = {};   // id -> {noteKey, unsure, busy, msg, isError}
  // id -> when this page's item write succeeded (ms), or true when the time is not known (saved in
  // this session; the kept list may not have caught up). See keptTime.
  var sessionKept = {};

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
    pa(id).unsure = false;
  }

  /** An item write for this article is about to be sent; its note is owed until markKept. */
  function setNoteUnsure(id) {
    var uid = currentUid();
    if (uid) {
      var next = updatePendingNotes(lsGet(LS_PENDING), uid, id, ITEM_UNKNOWN);
      if (next) lsSet(LS_PENDING, next);
    }
    pa(id).unsure = true;
  }

  function pa(id) {
    if (!hasOwn(perArticle, id)) {
      var saved = pendingNotesFor(lsGet(LS_PENDING), currentUid())[id] || null;
      perArticle[id] = {
        noteKey: saved === ITEM_UNKNOWN ? null : saved,
        unsure: saved === ITEM_UNKNOWN,
        busy: false, msg: '', isError: false
      };
    }
    return perArticle[id];
  }

  /**
   * The Zotero item that still needs this article's note, or null. Either the key kept by
   * noteFailed, or - after an item write whose answer was never seen - the item the kept
   * list now shows for the article.
   */
  function noteTarget(article, issue) {
    var s = pa(articleId(article, issue));
    if (s.noteKey) return s.noteKey;
    return s.unsure ? (findKept(state.kept, article, issue) || null) : null;
  }

  function isKept(article, issue) {
    return !!findKept(state.kept, article, issue) || hasOwn(sessionKept, articleId(article, issue));
  }

  /**
   * When the article was saved to Zotero (ms), or null: the item's dateAdded from the kept list;
   * for an item this page has just written and the list does not show yet, the moment the write
   * succeeded.
   */
  function keptTime(article, issue) {
    return savedTime(state.kept, article, issue, sessionKept[articleId(article, issue)]);
  }

  /** '已確認', '已存 12/15', '已存 Zotero' or '' for a card and its list row. In the 已存 list the save shows first. */
  function stateText(ctx) {
    var isDone = ctx.card.classList.contains('done');
    var kept = ctx.card.classList.contains('kept');
    if (kept && (state.keptOnly || !isDone)) return keptStateText(keptTime(ctx.article, ctx.issue));
    return isDone ? '已確認' : '';
  }

  /**
   * For leaving out 已存進Zotero articles: a card still waiting for its note is not hidden,
   * and neither is the article just brought back with 復原. An article whose write is waiting
   * or running in the background is left out too: its card went away when 存進Zotero was tapped,
   * and it comes back only if the write fails.
   */
  function isKeptForFilter(article, issue) {
    var id = articleId(article, issue);
    if (pa(id).busy) return true;
    return isKept(article, issue) && !noteTarget(article, issue) && id !== state.restoredId;
  }

  // 已確認 articles. `ids` is this device's view ({articleId: 'YYYYMMDD'}); `ops` are the changes
  // not yet written to the Zotero note ({articleId: 'YYYYMMDD' | '-'}). Both live in localStorage,
  // so a change made offline or without a key is sent on a later sync. `uid` is the Zotero
  // user ID the list belongs to ('' = made before any key was set): see bindDoneAccount.
  var LS_DONE = 'jd.done';
  var DONE_DEBOUNCE_MS = 1500;
  var done = { ids: {}, ops: {}, uid: '', timer: null, running: null, again: false, lastSync: null, lastError: '', banner: '' };

  function loadDoneLocal() {
    var saved;
    try { saved = JSON.parse(lsGet(LS_DONE) || '{}'); } catch (e) { saved = {}; }
    // A stored list whose account cannot be read is not used: it could reach the wrong account.
    if (saved && saved.uid !== undefined && saved.uid !== '' && !/^\d+$/.test(str(saved.uid))) saved = {};
    done.uid = saved && saved.uid ? str(saved.uid) : '';
    ['ids', 'ops'].forEach(function (k) {
      var src = saved && typeof saved[k] === 'object' && saved[k] && !Array.isArray(saved[k]) ? saved[k] : {};
      done[k] = {};
      Object.keys(src).forEach(function (id) {
        var v = src[id];
        if (/^\d{8}$/.test(str(v)) || (k === 'ops' && v === '-')) done[k][id] = v;
      });
    });
  }

  function persistDone() {
    lsSet(LS_DONE, JSON.stringify({ ids: done.ids, ops: done.ops, uid: done.uid }));
  }

  /**
   * The list on this device belongs to one Zotero account: the one it was synced with or, for
   * a list made before any key was set, the first account a sync is started for. It is bound
   * before any request is sent. With another account's key the list is dropped, changes not
   * yet synced included, and never copied across. Returns null, or {unsynced: n} when dropped.
   */
  function bindDoneAccount(uid) {
    if (done.uid === uid) return null;
    var dropped = done.uid ? { unsynced: Object.keys(done.ops).length } : null;
    if (dropped) {
      done.ids = {};
      done.ops = {};
    }
    done.uid = uid;
    persistDone();
    return dropped;
  }

  function isDoneId(id) {
    return hasOwn(done.ids, id);
  }

  function markDone(id, on) {
    if (on) {
      if (!hasOwn(done.ids, id)) done.ids[id] = taipeiYmd(Date.now());
      done.ops[id] = done.ids[id];
    } else {
      delete done.ids[id];
      done.ops[id] = '-';
    }
    persistDone();
    renderDoneStatus();
    scheduleDoneSync();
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

  /**
   * fetch wrapper; apiKeyOverride is used by the settings check before saving.
   * ifVersion (PATCH only) is sent as If-Unmodified-Since-Version.
   */
  function api(method, path, body, writeToken, apiKeyOverride, ifVersion) {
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
    if (method === 'POST' || method === 'PATCH') {
      headers['Content-Type'] = 'application/json';
      if (writeToken) headers['Zotero-Write-Token'] = writeToken;
      if (ifVersion !== undefined && ifVersion !== null) headers['If-Unmodified-Since-Version'] = String(ifVersion);
      init.body = JSON.stringify(body);
    }
    // The 存進Zotero writes run one after the other, so a request that never ends would hold up
    // every later one: after API_TIMEOUT_MS it is given up and reported like a failed connection.
    // A write that did reach Zotero is recognised on the next try by its write token (412).
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timedOut = false;
    var timer = ctl ? setTimeout(function () { timedOut = true; ctl.abort(); }, API_TIMEOUT_MS) : null;
    if (ctl) init.signal = ctl.signal;
    return fetch(API_BASE + path, init).then(function (res) {
      logRequest(method, path, res.status);
      var wait = Math.max(headerSeconds(res, 'Retry-After'), headerSeconds(res, 'Backoff'));
      if (wait > 0) notBefore = Math.max(notBefore, Date.now() + wait * 1000);
      return res.text().then(function (text) {
        var json = null;
        try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
        return { status: res.status, ok: res.ok, text: text, json: json, wait: Math.ceil(wait) };
      });
    }).then(function (r) {
      if (timer) clearTimeout(timer);
      return r;
    }, function () {
      if (timer) clearTimeout(timer);
      logRequest(method, path, timedOut ? '逾時（' + (API_TIMEOUT_MS / 1000) + ' 秒）' : '連線失敗');
      throw new ApiError('network', 0, '');
    });
  }

  function requireOk(r) {
    if (!r.ok) throw new ApiError('http', r.status, r.text, r.wait);
    return r;
  }

  /**
   * GET every page (limit=100&start=0,100,…) until a short page; resolves to the full list.
   * apiKey: send this key instead of the stored one.
   */
  function getAllPages(path, apiKey) {
    var all = [];
    var start = 0;
    var sep = path.indexOf('?') === -1 ? '?' : '&';
    function page() {
      return api('GET', path + sep + 'limit=100&start=' + start, undefined, null, apiKey).then(requireOk).then(function (r) {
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
        // The 已存 list is ordered by the save times this list carries: when they change the
        // order or the date headings, redraw it on the article now on screen.
        if (state.ready && state.keptOnly && keptOrderKey(flatCards()) !== keptOrderKey(state.cards)) {
          render({ keepPosition: true });
        }
        return state.kept;
      });
  }

  var collectionPromise = null;  // shared in-flight lookup/creation

  function ensureCollection() {
    var pick = lsGet(LS_COLL_PICK);
    if (pick === 'root') return Promise.resolve('');
    if (pick) return Promise.resolve(pick);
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
  /* 已確認 list <-> Zotero note                                          */
  /* ------------------------------------------------------------------ */

  function isStateNote(it) {
    var d = it && it.data;
    return !!d && d.itemType === 'note' && !d.deleted &&
      (d.tags || []).some(function (t) { return t && t.tag === STATE_TAG; });
  }

  function scheduleDoneSync() {
    if (!creds()) return;
    if (done.timer) clearTimeout(done.timer);
    done.timer = setTimeout(function () {
      done.timer = null;
      syncDone().catch(reportDoneError);
    }, DONE_DEBOUNCE_MS);
  }

  function reportDoneError(err) {
    done.banner = '「已確認」的紀錄尚未同步到 Zotero（' + errorMessage(err) +
      '）。已先記在這台裝置，下次開啟本頁或下次按「已確認」時會再試。';
    showBanner(done.banner);
  }

  /** A later sync succeeded: take down the banner if it still shows the earlier sync failure. */
  function clearDoneBanner() {
    if (done.banner && $('banner-text').textContent === done.banner) {
      $('banner').hidden = true;
      $('banner-text').textContent = '';
    }
    done.banner = '';
  }

  /**
   * Read the note, apply this device's pending changes, write it back. One run at a time;
   * a change made meanwhile triggers another run. Resolves to true when this device's
   * list changed (another device confirmed or un-confirmed something).
   */
  function syncDone() {
    var c = creds();
    if (!c) return Promise.resolve(false);
    if (done.running) { done.again = true; return done.running; }
    var dropped = bindDoneAccount(c.uid);
    if (dropped) {
      if (dropped.unsynced) {
        showBanner('已改用另一個 Zotero 帳號。這台裝置上有 ' + dropped.unsynced +
          ' 筆「已確認」的變更還沒同步到原本的帳號，已捨棄，不會寫進現在的帳號。');
      }
      renderDoneStatus();
      if (state.ready) render({ keepPosition: true });
    }
    done.running = syncDoneOnce(c, 0).then(function (changed) {
      done.running = null;
      done.lastSync = new Date();
      done.lastError = '';
      clearDoneBanner();
      renderDoneStatus();
      if (done.again || Object.keys(done.ops).length) { done.again = false; scheduleDoneSync(); }
      if (changed && state.ready) render({ keepPosition: true });
      return changed;
    }, function (err) {
      done.running = null;
      done.again = false;
      done.lastError = errorMessage(err);
      renderDoneStatus();
      throw err;
    });
    return done.running;
  }

  function syncDoneOnce(c, attempt) {
    var uidPath = '/users/' + encodeURIComponent(c.uid);
    var ops = {};
    Object.keys(done.ops).forEach(function (id) { ops[id] = done.ops[id]; });
    // Every request of one run uses the key and user ID it started with (c), even if the
    // stored key is cleared or replaced meanwhile.
    return getAllPages(uidPath + '/items?tag=' + STATE_TAG + '&itemType=note', c.key).then(function (items) {
      // More than one note means two devices created it at the same moment: the entries of
      // every note count, and every note is then written with the same merged list.
      var notes = items.filter(isStateNote).sort(function (a, b) { return str(a.key) < str(b.key) ? -1 : 1; });
      var lists = notes.map(function (n) { return parseStateNote(n.data.note); });
      // No note in Zotero (first use, or it was deleted there): start from this device's list.
      var merged = pruneDone(applyDoneOps(notes.length ? unionDone(lists) : done.ids, ops),
        taipeiYmd(Date.now()), DONE_KEEP_DAYS);
      var write = Promise.resolve();
      if (!notes.length) {
        if (Object.keys(merged).length) {  // nothing to record: do not create anything in the library
          // A new write token each time: the GET above already tells whether the note exists.
          write = api('POST', uidPath + '/items',
            [{ itemType: 'note', note: buildStateNote(merged), tags: [{ tag: STATE_TAG }], collections: [], relations: {} }],
            newWriteToken(), c.key).then(function (r) {
            requireOk(r);
            var pr = parseWriteResponse(r.json || r.text);
            if (!pr.ok) throw new ApiError('object', pr.code, pr.message);
          });
        }
      } else {
        notes.forEach(function (n, i) {
          if (sameMap(merged, lists[i])) return;
          write = write.then(function (res) {
            if (res === 'retry') return res;
            return api('PATCH', uidPath + '/items/' + encodeURIComponent(n.key), { note: buildStateNote(merged) },
              null, c.key, n.version !== undefined ? n.version : n.data.version).then(function (r) {
              if (r.status === 412) return 'retry';  // changed by another device since the GET
              requireOk(r);
            });
          });
        });
      }
      return write.then(function (res) {
        if (res === 'retry') {
          if (attempt >= 2) throw new ApiError('object', 412, '另一台裝置正在同時更新，請稍後再試');
          return syncDoneOnce(c, attempt + 1);
        }
        // Written (or nothing to write): drop the changes that were sent and have not changed since.
        // (If the key was cleared or replaced while this ran, the list is still the one of c.uid,
        // which it is bound to; bindDoneAccount deals with another account on the next run.)
        Object.keys(ops).forEach(function (id) { if (done.ops[id] === ops[id]) delete done.ops[id]; });
        var next = applyDoneOps(merged, done.ops);
        var changed = !sameMap(next, done.ids);
        done.ids = next;
        persistDone();
        return changed;
      });
    });
  }

  function renderDoneStatus() {
    var n = Object.keys(done.ids).length;
    var pending = Object.keys(done.ops).length;
    var s = '已確認 ' + n + ' 篇';
    if (!creds()) s += '（只記在這台裝置；設定金鑰後會同步到 Zotero 的筆記「' + STATE_NOTE_TITLE + '」）';
    else if (pending) s += '，其中 ' + pending + ' 筆變更尚未同步到 Zotero';
    else if (done.lastSync) s += '，已於 ' + formatTaipei(done.lastSync.toISOString()).slice(11) + ' 與 Zotero 同步';
    if (done.lastError) s += '。上次同步失敗：' + done.lastError;
    $('done-status').textContent = s;
  }

  /* ------------------------------------------------------------------ */
  /* Keep flow                                                            */
  /* ------------------------------------------------------------------ */

  /** Paint a (possibly freshly rendered) card from the per-article state. */
  function applyCardState(ctx) {
    var s = pa(ctx.id);
    ctx.status.textContent = s.msg;
    ctx.status.classList.toggle('error', s.isError);
    if (noteTarget(ctx.article, ctx.issue)) {  // the item is saved; its note failed (noteKey) or was never confirmed
      ctx.btn.textContent = s.busy ? '儲存中…' : s.noteKey ? '書目已存，筆記失敗，點此重試' : '書目已存，點此確認筆記';
      ctx.btn.disabled = s.busy;
      ctx.card.classList.add('kept');
    } else if (isKept(ctx.article, ctx.issue)) {
      ctx.btn.textContent = '已存進Zotero';
      ctx.btn.disabled = true;
      ctx.card.classList.add('kept');
    } else {
      ctx.btn.textContent = s.busy ? '儲存中…' : '存進Zotero';
      ctx.btn.disabled = s.busy;
      ctx.card.classList.remove('kept');
    }
    var isDone = isDoneId(ctx.id);
    ctx.doneBtn.textContent = isDone ? '取消確認' : '已確認';
    ctx.card.classList.toggle('done', isDone);
    if (ctx.flag) ctx.flag.textContent = stateText(ctx);
    listRowState(ctx);
  }

  /* ------------------------------------------------------------------ */
  /* 已確認 flow                                                          */
  /* ------------------------------------------------------------------ */

  // The notice sits in the header row, in place of the title (see .toast in style.css).
  var toastTimer = null;
  var toastUndoId = null;  // set while the notice offers 復原
  var keepPending = 0;     // 存進Zotero writes waiting or running in the background
  var keyChecking = false; // 驗證並儲存 is waiting for /keys/current: no 存進Zotero write starts meanwhile

  function hideToast() {
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = null;
    toastUndoId = null;
    $('toast').hidden = true;
    $('toast').parentNode.classList.remove('noticing');
  }

  /**
   * Show a notice. With undoId it carries 復原. ms: how long it stays (default 6000);
   * 0 = until it is replaced. A notice without 復原 never replaces one that still offers it.
   */
  function showToast(text, undoId, ms) {
    if (!undoId && toastUndoId) return;
    $('toast-text').textContent = text;
    $('toast-undo').hidden = !undoId;
    $('toast').hidden = false;
    $('toast').parentNode.classList.add('noticing');
    toastUndoId = undoId || null;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = ms === 0 ? null : setTimeout(function () { hideToast(); saveNotice(); }, ms || 6000);
  }

  /** Notice for the background writes: 儲存中 while any is waiting or running, then doneText briefly. */
  function saveNotice(doneText) {
    if (toastUndoId) return;  // 復原 keeps its 6 s; the timer calls this again afterwards
    if (keepPending > 0) showToast(keepPending > 1 ? '儲存中…（' + keepPending + ' 篇）' : '儲存中…', null, 0);
    else if (doneText) showToast(doneText, null, 3000);
    else hideToast();
  }

  function onUndo() {
    var id = toastUndoId;
    hideToast();
    if (!id) return;
    state.restoredId = id;  // shown again even if it is 已存進Zotero (see isKeptForFilter)
    markDone(id, false);
    render({ focusId: id });
    saveNotice();
  }

  /** Take a card out of the list without re-rendering: the next card moves into its place. */
  function removeCard(ctx) {
    var c = live(ctx);
    var cur = currentIndex();
    var i = state.cards.indexOf(c);
    if (i !== -1) state.cards.splice(i, 1);
    delete state.cardsById[c.id];
    c.card.remove();
    if (!state.cards.length) { render(); return; }
    renderList();
    // Stay on the card the reader is looking at. When that is the removed one, the card that
    // took its place is shown (the new last card when the last one was removed). Set
    // explicitly: browsers differ in where they leave the list after a removal.
    if (i !== -1) goTo(Math.min(cur > i ? cur - 1 : cur, state.cards.length - 1));
    renderChips();
  }

  /** True while a card stays in the list after 已確認 or 存進Zotero: every article is shown, or the 已存 list. */
  function staysListed() {
    return state.showDone || state.keptOnly;
  }

  // 已確認 / 存進Zotero: a mark comes up over the card's text, then the card fades out of the
  // list (style.css: .stamp, .card.leaving, .card.stamped). LEAVE_MS is the length of the
  // card-leave animation there.
  var LEAVE_MS = 250;
  var FLASH_MS = 900;
  var ARRIVE_MS = 240;
  var STAMP_TEXT = { done: '✓ 已確認', keep: '↓ 存進 Zotero' };
  var motionMq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  function reducedMotion() { return !!(motionMq && motionMq.matches); }

  /** Put the mark on a card. False (and no mark) when the system asks for less motion. */
  function stampCard(c, kind) {
    var box = c.card.querySelector('.card-box');
    if (!box || reducedMotion()) return false;
    var old = box.querySelector('.stamp');
    if (old) old.remove();
    var s = el('div', 'stamp stamp-' + kind, STAMP_TEXT[kind]);
    s.setAttribute('aria-hidden', 'true');  // the notice in the header row says it to a screen reader
    box.appendChild(s);
    return true;
  }

  /**
   * The card leaves the list: the mark, the fade, then `remove`. Without motion: `remove` at once.
   * When the list was rebuilt in the meantime it already shows the new state, and `remove` is not called.
   */
  function leaveCard(ctx, kind, remove) {
    var c = live(ctx);
    if (!stampCard(c, kind)) { remove(); return; }
    c.leaving = true;  // its two buttons do nothing more (onDone, onKeep)
    c.card.classList.add('leaving');
    setTimeout(function () {
      if (!c.card.isConnected) return;
      remove();
      var next = state.cards[currentIndex()];
      if (!next) return;
      next.card.classList.add('arriving');
      setTimeout(function () { next.card.classList.remove('arriving'); }, ARRIVE_MS);
    }, LEAVE_MS);
  }

  /** The card stays in the list: only the mark, for a moment. False when the system asks for less motion. */
  function flashCard(ctx, kind) {
    var c = live(ctx);
    if (!stampCard(c, kind)) return false;
    c.card.classList.add('stamped');
    if (c.flashTimer) clearTimeout(c.flashTimer);
    c.flashTimer = setTimeout(function () {
      c.flashTimer = null;
      c.card.classList.remove('stamped');
      var s = c.card.querySelector('.stamp');
      if (s) s.remove();
    }, FLASH_MS);
    return true;
  }

  function onDone(ctx) {
    if (live(ctx).leaving) return;
    var on = !isDoneId(ctx.id);
    markDone(ctx.id, on);
    if (on && !staysListed()) {
      leaveCard(ctx, 'done', function () { removeCard(ctx); });
      showToast('已確認', ctx.id);
    } else {
      applyCardState(live(ctx));
      if (on) flashCard(ctx, 'done');
    }
    renderSubline();
  }

  // 已確認 by a swipe up (phone width, touch). A touch that begins where the card's text cannot
  // scroll further down (or does not scroll at all), or on the row with 存進Zotero, and that first
  // moves upwards, drags the card along. Let go SWIPE_DONE_PX or more above the start: 已確認.
  // Let go earlier: the card goes back. Any other first movement is left to the browser
  // (scrolling the text, the next card). An article that is already 已確認 is not dragged.
  var SETTLE_MS = 180;  // the way back; the length of .card.settling in style.css
  var drag = null;      // {c, x0, y0, on, dy} from touchstart until the touch ends

  function dragStart(e) {
    // Whatever is left of an earlier drag ends here. That is a drag whose card was redrawn under
    // the finger (render): the touchend of a card that is no longer in the page never reaches #cards.
    if (drag && drag.on) dragEnd(false);
    drag = null;
    if (!swipeUi() || !e.touches || e.touches.length !== 1) return;
    var t = e.target;
    var cardEl = t && t.closest ? t.closest('.card') : null;
    var c = null;
    for (var k = 0; cardEl && k < state.cards.length; k++) {
      if (state.cards[k].card === cardEl) { c = state.cards[k]; break; }
    }
    if (!c || c.leaving || isDoneId(c.id)) return;
    var body = cardEl.querySelector('.card-body');
    var atEnd = !body || body.scrollHeight - body.scrollTop - body.clientHeight <= 1;
    if (!atEnd && !t.closest('.actions')) return;
    drag = { c: c, x0: e.touches[0].clientX, y0: e.touches[0].clientY, on: false, dy: 0,
             fromActions: !!t.closest('.actions') };
  }

  function dragMove(e) {
    if (!drag) return;
    if (e.touches.length !== 1) { dragEnd(false); return; }
    var dx = e.touches[0].clientX - drag.x0;
    var dy = e.touches[0].clientY - drag.y0;
    var cardEl = drag.c.card;
    if (!drag.on) {
      if (!e.cancelable) { drag = null; return; }  // the browser already scrolls with this touch
      var intent = swipeIntent(dx, dy, drag.fromActions ? SWIPE_TAP_SLOP_PX : 0);
      if (!intent) return;
      if (intent !== 'up') { drag = null; return; }
      drag.on = true;
      if (drag.c.flashTimer) { clearTimeout(drag.c.flashTimer); drag.c.flashTimer = null; }
      var old = cardEl.querySelector('.stamp');
      if (old) old.remove();
      var mark = el('div', 'stamp stamp-done', STAMP_TEXT.done);  // shown from SWIPE_DONE_PX on (.armed)
      mark.setAttribute('aria-hidden', 'true');
      cardEl.querySelector('.card-box').appendChild(mark);
      cardEl.classList.remove('settling', 'stamped');
      cardEl.classList.add('dragging');
    }
    if (e.cancelable) e.preventDefault();  // ours: no scrolling, no next card
    drag.dy = Math.min(0, dy);
    cardEl.style.setProperty('--drag-y', drag.dy + 'px');
    cardEl.classList.toggle('armed', -drag.dy >= SWIPE_DONE_PX);
  }

  /** The touch is over. commit: false when the system took it away (touchcancel, a second finger). */
  function dragEnd(commit) {
    var d = drag;
    drag = null;
    if (!d || !d.on) return;
    var c = d.c;
    var cardEl = c.card;
    var go = commit && -d.dy >= SWIPE_DONE_PX && cardEl.isConnected && !c.leaving && !isDoneId(c.id);
    var mark = cardEl.querySelector('.stamp');
    if (mark) mark.remove();
    cardEl.classList.remove('dragging', 'armed');
    if (go && !staysListed() && !reducedMotion()) {
      cardEl.classList.add('swiped');  // .leaving goes on upwards from --drag-y (style.css)
    } else {
      // Back to its place: after letting go too early, and when the card stays in the list.
      cardEl.style.removeProperty('--drag-y');
      if (!reducedMotion()) {
        cardEl.classList.add('settling');
        setTimeout(function () { cardEl.classList.remove('settling'); }, SETTLE_MS);
      }
    }
    if (!go) return;
    if (lsGet(LS_UP_HINT) !== '1') { lsSet(LS_UP_HINT, '1'); $('swipe-hint').hidden = true; }
    onDone(c);
  }

  function setStatus(ctx, msg, isError) {
    var s = pa(ctx.id);
    s.msg = msg;
    s.isError = !!isError;
    applyCardState(live(ctx));
  }

  function markKept(ctx, msg, itemKey) {
    var s = pa(ctx.id);
    setPendingNote(ctx.id, null);  // note written / found / not needed
    s.busy = false;
    s.itemKey = itemKey || '';
    if (!hasOwn(sessionKept, ctx.id)) sessionKept[ctx.id] = true;  // stays kept even if the next list refresh lags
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
      markKept(ctx, '已存入 Zotero', itemKey);
      return Promise.resolve();
    }
    return api('GET', '/users/' + encodeURIComponent(c.uid) + '/items/' + encodeURIComponent(itemKey) +
      '/children?limit=100')
      .then(requireOk)
      .then(function (r) {
        var kids = Array.isArray(r.json) ? r.json : [];
        var hasNote = kids.some(function (k) { return k && k.data && k.data.itemType === 'note'; });
        if (hasNote) {
          markKept(ctx, '已存入 Zotero', itemKey);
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
    delete state.kept.added[itemKey];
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
      markKept(ctx, '已存入 Zotero（此篇沒有摘要，未建立筆記）', itemKey);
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
        markKept(ctx, '已存入 Zotero', itemKey);
      }, function (err) { noteFailed(ctx, itemKey, err); });
  }

  var keepQueue = Promise.resolve();  // the writes run one at a time, in the order tapped

  /**
   * 存進Zotero tapped: the next card comes up at once and the write is queued behind any
   * earlier one. A write that does not end with the article saved brings the article back
   * on screen with its message (keepSettled).
   */
  function onKeep(ctx) {
    if (!creds()) {
      openSettings('尚未設定 Zotero API 金鑰，請先在這裡設定。' + IPHONE_HINT);
      return;
    }
    if (keyChecking) {  // the key may be replaced when the check answers (see keyLocked)
      showToast('金鑰驗證中，請等驗證完成再按', null, 3000);
      return;
    }
    var s = pa(ctx.id);
    if (s.busy || live(ctx).leaving) return;
    s.busy = true;
    s.msg = '';
    s.isError = false;
    if (state.restoredId === ctx.id) state.restoredId = '';  // saved now: hidden like any other
    keepPending++;
    advanceFrom(ctx);
    saveNotice();
    keepQueue = keepQueue
      .then(function () { return runKeep(ctx); })
      .catch(function (err) { failCard(ctx, err); })
      .then(function () {
        keepPending--;
        keepSettled(ctx);
      });
  }

  /** Bring up the card after this one. */
  function advanceFrom(ctx) {
    var c = live(ctx);
    if (!staysListed()) { leaveCard(c, 'keep', function () { removeCard(c); }); return; }
    applyCardState(c);  // the card stays in the list (儲存中…)
    function next() {  // not when the reader has moved to another card meanwhile
      var i = state.cards.indexOf(live(c));
      if (i !== -1 && i === currentIndex() && i + 1 < state.cards.length) goTo(i + 1);
    }
    if (flashCard(c, 'keep')) setTimeout(next, LEAVE_MS); else next();
  }

  /**
   * A save started by 存進Zotero has ended with the item (and its note) in Zotero. The page says so
   * with a DOM event `jd-kept` on document; a browser extension on a computer may listen to it (for
   * example to add the PDF to that item). `detail` is a JSON string: articleId, itemKey ('' when
   * not known), userId, doi, pmid, title. Nothing in the page depends on a listener.
   */
  function announceKept(ctx) {
    var c = creds();
    var a = ctx.article || {};
    try {
      document.dispatchEvent(new CustomEvent('jd-kept', { detail: JSON.stringify({
        articleId: ctx.id, itemKey: pa(ctx.id).itemKey || '', userId: c ? c.uid : '',
        doi: str(a.doi).trim(), pmid: str(a.pmid).trim(), title: str(a.title).trim()
      }) }));
    } catch (e) { /* an old browser without CustomEvent: nothing listens there */ }
  }

  /** A queued write has ended, one way or the other. */
  function keepSettled(ctx) {
    var s = pa(ctx.id);
    s.busy = false;
    if (isKept(ctx.article, ctx.issue) && !noteTarget(ctx.article, ctx.issue) && !s.isError) {
      saveNotice('已存進 Zotero');
      announceKept(ctx);
      return;
    }
    render({ focusId: ctx.id });  // not saved, or saved without its note: back on screen to retry
    saveNotice();
  }

  /**
   * The item write was answered 412: an earlier request with this write token created the item
   * (Zotero stores a token only after a SUCCESSFUL write). When the kept list shows the item,
   * only its note is checked. When the list does not show it - not at once and not
   * KEPT_RECHECK_MS later - the item is most likely gone again (deleted in Zotero), so the
   * article is NOT counted as saved: the token is dropped and the article comes back with a
   * message. The next tap reads the kept list first, so an item that only showed up late is
   * found there and not written twice; otherwise it is written anew with a new token.
   * The note stays owed (setNoteUnsure) in case the item does show up later.
   */
  function afterTokenSeen(ctx, tokKey, recheck) {
    return refreshKept().then(function () {
      var existing = findKept(state.kept, ctx.article, ctx.issue);
      if (existing) {
        setStatus(ctx, '書目已存，確認筆記中…', false);
        return ensureNote(ctx, existing);
      }
      if (recheck) {
        return new Promise(function (resolve) { setTimeout(resolve, KEPT_RECHECK_MS); })
          .then(function () { return afterTokenSeen(ctx, tokKey, false); });
      }
      ssDel(tokKey);
      var msg = '這筆書目先前送出過，但 Zotero 裡找不到（可能已在 Zotero 刪除），尚未存入。再按一次「存進Zotero」會重新寫入。';
      pa(ctx.id).busy = false;
      setStatus(ctx, msg, true);
      showBanner(msg);
      return null;
    });
  }

  /** The write itself. Every path ends in markKept, failCard, noteFailed, itemGone or afterTokenSeen. */
  function runKeep(ctx) {
    var c = creds();
    if (!c) throw new Error('尚未設定 Zotero API 金鑰');  // the key was cleared while this waited
    var s = pa(ctx.id);

    if (s.noteKey) {  // retry only the note (children check first: an earlier try may have landed)
      setStatus(ctx, '重試筆記中…', false);
      return ensureNote(ctx, s.noteKey);
    }

    var tokKey = 'jd.wt.' + ctx.id;
    setStatus(ctx, '確認 Zotero 中是否已有此篇…', false);

    return refreshKept()
      .then(function () {
        var already = findKept(state.kept, ctx.article, ctx.issue);
        if (already) {  // e.g. an earlier response was lost after Zotero stored the item
          setStatus(ctx, '已在 Zotero 中，確認筆記中…', false);
          return ensureNote(ctx, already);
        }
        setStatus(ctx, '寫入 Zotero 中…', false);
        return ensureCollection().then(function (collKey) {
          var item = buildItem(ctx.article, ctx.issue, collKey);
          if (buildNoteHtml(ctx.article)) setNoteUnsure(ctx.id);  // until markKept or noteFailed
          return api('POST', '/users/' + encodeURIComponent(c.uid) + '/items', [item], tokenFor(tokKey))
            .then(function (r) {
              if (r.status === 412) return afterTokenSeen(ctx, tokKey, true);
              if (r.status >= 400 && r.status < 500) setPendingNote(ctx.id, null);  // refused: nothing stored
              requireOk(r);
              var pr = parseWriteResponse(r.json || r.text);
              if (!pr.ok) {
                setPendingNote(ctx.id, null);  // refused: nothing stored
                lsDel(LS_COLL);  // a stale cached collection is the usual per-object failure
                if (lsGet(LS_COLL_PICK) && lsGet(LS_COLL_PICK) !== 'root') {
                  lsDel(LS_COLL_PICK);  // the chosen collection may be gone: back to the default
                  pr.message = '所選的 Zotero 資料夾可能已刪除，已改回「' + COLLECTION_NAME + '」，請再按一次。' + str(pr.message);
                }
                ssDel(tokKey);
                throw new ApiError('object', pr.code, pr.message);
              }
              ssDel(tokKey);
              sessionKept[ctx.id] = Date.now();  // its save time until the kept list shows dateAdded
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

  /** Show one overlay panel ('settings' | 'filters') over the cards, or none. */
  function showPanel(id) {
    ['settings', 'filters'].forEach(function (p) { $(p).hidden = p !== id; });
    $('filter-btn').setAttribute('aria-expanded', id === 'filters' ? 'true' : 'false');
    if (id) $(id).scrollTop = 0;
    updatePager();
  }

  /**
   * 外觀 in 設定: 跟隨系統 / 淺色 / 深色. theme.js (loaded before the stylesheet) keeps the choice
   * and applies it; without it the three buttons are not shown and the page follows the system.
   */
  function initTheme() {
    var box = $('theme-choice');
    var theme = window.JDTheme;
    if (!box) return;
    if (!theme) { $('theme-field').hidden = true; return; }
    function paint() {
      var now = theme.choice();
      Array.prototype.forEach.call(box.querySelectorAll('[data-theme-choice]'), function (b) {
        var on = b.getAttribute('data-theme-choice') === now;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }
    box.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-theme-choice]') : null;
      if (!b) return;
      theme.set(b.getAttribute('data-theme-choice'));
      paint();
    });
    paint();
  }

  function openSettings(msg) {
    var m = $('settings-msg');
    m.textContent = msg || '';
    m.hidden = !msg;
    showPanel('settings');
    renderKeyStatus();
    renderDoneStatus();
    renderCollectionField();
  }

  /**
   * 存入的資料夾 in 設定: where 存進Zotero puts a new item. The list is read from Zotero each time
   * 設定 opens; the choice is kept in this browser (LS_COLL_PICK). Items saved earlier stay where
   * they are, and the 已存 list does not depend on the collection (it reads the KEPT_TAG tag).
   */
  var collLoad = 0;  // the newest list request; an older answer is ignored
  function renderCollectionField() {
    var field = $('coll-field');
    var sel = $('coll-pick');
    if (!field || !sel) return;
    var c = creds();
    field.hidden = !c;
    if (!c) return;
    var mine = ++collLoad;
    sel.disabled = true;
    sel.replaceChildren(new Option('讀取 Zotero 資料夾中…', ''));
    $('coll-status').textContent = '';
    getAllPages('/users/' + encodeURIComponent(c.uid) + '/collections').then(function (list) {
      if (mine !== collLoad) return;
      var opts = collectionOptions(list);
      var pick = lsGet(LS_COLL_PICK);
      var hasDefault = opts.some(function (o) { return o.label === COLLECTION_NAME; });
      sel.replaceChildren();
      // The default first: the collection COLLECTION_NAME, made by the first save when missing.
      sel.appendChild(new Option(COLLECTION_NAME + '（預設' + (hasDefault ? '' : '，第一次存時建立') + '）', ''));
      sel.appendChild(new Option('不放進資料夾（My Library）', 'root'));
      opts.forEach(function (o) {
        if (o.label === COLLECTION_NAME) return;  // that is the default above
        sel.appendChild(new Option(o.label, o.key));
      });
      var known = !pick || pick === 'root' || opts.some(function (o) { return o.key === pick; });
      if (!known) {  // chosen before, no longer in Zotero
        lsDel(LS_COLL_PICK);
        pick = '';
        $('coll-status').textContent = '先前選的資料夾已不在 Zotero 中，已改回預設。';
      }
      sel.value = pick || '';
      sel.disabled = false;
    }, function (err) {
      if (mine !== collLoad) return;
      sel.replaceChildren(new Option('無法讀取資料夾清單', ''));
      $('coll-status').textContent = errorMessage(err);
    });
  }

  function onPickCollection() {
    var v = $('coll-pick').value;
    if (v) lsSet(LS_COLL_PICK, v); else lsDel(LS_COLL_PICK);
    var label = $('coll-pick').selectedOptions[0] ? $('coll-pick').selectedOptions[0].textContent : '';
    $('coll-status').textContent = '之後按「存進Zotero」會存到：' + label + '（只影響這個瀏覽器）';
  }

  /** After the key changes: load the kept list and the 已確認 note, then show the cards that remain. */
  function loadZoteroState() {
    return Promise.all([
      refreshKept().catch(function (err) { showBanner(errorMessage(err)); }),
      syncDone().catch(reportDoneError)
    ]).then(function () { if (state.ready) render({ keepPosition: true }); });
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
    lsDel(LS_COLL_PICK);  // a collection belongs to one account
    $('api-key').value = '';
    perArticle = {};  // re-read this user's pending notes
    render();
    if (!$('settings').hidden) renderCollectionField();
    return ok ? '' : '此瀏覽器無法保存設定（只在本次開啟有效）。' + IPHONE_HINT;
  }

  /**
   * The key stays as it is while 存進Zotero writes are waiting or running: changing or clearing
   * it then would leave an item in Zotero without its note, and the article off the list.
   */
  function keyLocked() {
    if (keepPending <= 0) return false;
    renderKeyStatus('還有 ' + keepPending + ' 篇正在存進 Zotero，請等存完再更換或清除金鑰');
    return true;
  }

  function onSaveKey() {
    if (keyLocked()) return;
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
      loadZoteroState();
      return;
    }

    keyChecking = true;
    api('GET', '/keys/current', undefined, null, key).then(function (r) {
      keyChecking = false;  // answered: the key is applied (or not) below, before any tap can run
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
      if (keyLocked()) return;
      var warn = saveCredentials(key, j.userID);
      renderKeyStatus('已驗證：' + str(j.username) + (warn ? '。' + warn : ''));
      $('manual-uid-field').hidden = true;
      return loadZoteroState();
    }).catch(function (err) {
      if (err instanceof ApiError && err.kind === 'network') {
        $('manual-uid-field').hidden = false;
        renderKeyStatus('無法從瀏覽器呼叫 /keys/current（' + errorMessage(err) +
          '）。可手動輸入 user ID 後再按「驗證並儲存」');
      } else {
        renderKeyStatus(errorMessage(err));
      }
    }).then(function () { btn.disabled = false; keyChecking = false; });
  }

  function onClearKey() {
    if (keyLocked()) return;
    lsDel(LS_KEY);
    lsDel(LS_UID);
    lsDel(LS_COLL);
    lsDel(LS_COLL_PICK);
    $('api-key').value = '';
    state.kept = buildKeptIndex([]);
    collectionPromise = null;
    renderCollectionField();  // no key: the field is hidden
    sessionKept = {};       // another account must not inherit 已存進Zotero marks
    perArticle = {};        // pending notes stay stored per user ID (jd.pendingNotes)
    if (done.timer) clearTimeout(done.timer);  // the 已確認 list itself stays on this device
    done.timer = null;
    done.lastSync = null;
    done.lastError = '';
    $('banner').hidden = true;
    $('banner-text').textContent = '';
    done.banner = '';
    render();
    renderKeyStatus('已清除');
    renderDoneStatus();
  }

  /* ------------------------------------------------------------------ */
  /* Rendering                                                            */
  /* ------------------------------------------------------------------ */

  function renderHeader(hb, hbError) {
    var u = $('updated');
    if (hbError || !hb) {
      u.textContent = '無法讀取更新狀態（heartbeat.json）';
      u.classList.add('alert');
      showBanner(u.textContent);  // the line itself is in the settings panel
      return;
    }
    state.runAt = hb.run_at;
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
    if (alert) showBanner(text);
    renderSubline();
  }

  /** filterArticles options for the current filters; withTypes=false ignores the type chips (for their counts). */
  function filterOpts(withTypes) {
    return {
      journals: state.journals,
      types: withTypes ? state.types : [],
      // The 已存 list takes every article that is in Zotero, 已確認 or not, its note written or not.
      onlyKept: state.keptOnly,
      hideKept: !state.showDone, isKept: state.keptOnly ? isKept : isKeptForFilter,
      hideDone: !state.showDone, isDone: function (a, iss) { return isDoneId(articleId(a, iss)); },
      query: state.query
    };
  }

  function chip(label, on, cls, onClick, count) {
    var b = el('button', 'chip' + (cls ? ' ' + cls : '') + (on ? ' on' : ''));
    b.appendChild(el('span', 'name', label));
    if (count !== undefined) b.appendChild(el('span', 'n', String(count)));  // （n） on a phone
    b.type = 'button';
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.addEventListener('click', onClick);
    return b;
  }

  function toggleIn(list, value) {
    var i = list.indexOf(value);
    if (i === -1) list.push(value); else list.splice(i, 1);
  }

  function renderChips() {
    var box = $('journal-chips');
    box.replaceChildren();
    var seen = [];
    state.issues.forEach(function (i) {
      if (seen.every(function (s) { return s.key !== i.key; })) seen.push({ key: i.key, name: i.journal || i.key });
    });
    seen = journalsForDisplay(seen);  // A-Z by short name; 全部 stays first
    box.appendChild(chip('全部', !state.journals.length, 'all', function () { state.journals = []; render(); }));
    seen.forEach(function (j) {
      // The short name, as on the chips above the cards; the full name shows on hover.
      var b = chip(journalShort({ key: j.key, journal: j.name }), state.journals.indexOf(j.key) !== -1, journalClass(j.key), function () {
        toggleIn(state.journals, j.key);
        render();
      });
      b.title = j.name;
      box.appendChild(b);
    });

    var counts = countByType(filterArticles(state.issues, filterOpts(false)));
    var typeBox = $('type-chips');
    typeBox.replaceChildren();
    var allTypes = ARTICLE_TYPES.reduce(function (n, t) { return n + (counts[t] || 0); }, 0);
    typeBox.appendChild(chip('全部', !state.types.length, 'all', function () { state.types = []; render(); }, allTypes));
    typesForDisplay().forEach(function (t) {  // A-Z, Other last; 全部 stays first
      typeBox.appendChild(chip(t, state.types.indexOf(t) !== -1, '', function () {
        toggleIn(state.types, t);
        render();
      }, counts[t]));
    });

    // The same journal choice as a row of chips above the cards, after the 已存 switch.
    var top = $('top-chips');
    if (top) {
      top.replaceChildren();
      top.appendChild(topChip('已存', state.keptOnly, 'kept-chip', function () { state.keptOnly = !state.keptOnly; render(); }));
      top.appendChild(topChip('全部', !state.journals.length, '', function () { state.journals = []; render(); }));
      seen.forEach(function (j) {
        var issue = { key: j.key, journal: j.name };
        top.appendChild(topChip(journalShort(issue), state.journals.indexOf(j.key) !== -1, journalClass(j.key), function () {
          toggleIn(state.journals, j.key);
          render();
        }));
      });
    }

    // The two switches in 篩選. 已存 on: 顯示已確認與已存進Zotero has no effect, so it is greyed out.
    if ($('kept-only')) $('kept-only').checked = state.keptOnly;
    $('show-done').disabled = state.keptOnly;

    var active = state.journals.length + state.types.length + (staysListed() ? 1 : 0) + (state.query.trim() ? 1 : 0);
    var badge = $('filter-count');
    badge.textContent = active ? String(active) : '';
    badge.hidden = !active;
    $('filter-btn').setAttribute('aria-label', active ? '篩選（' + active + ' 項）' : '篩選');
    renderSubline();
  }

  function topChip(label, on, cls, onClick) {
    var b = el('button', 'top-chip' + (cls ? ' ' + cls : '') + (on ? ' on' : ''));
    b.type = 'button';
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (cls) b.appendChild(el('span', 'dot'));
    b.appendChild(document.createTextNode(label));
    b.addEventListener('click', onClick);
    return b;
  }

  /** 最後更新 … · 未確認 n 篇 under the title. */
  function renderSubline() {
    var line = $('subline');
    if (!line) return;
    var open = 0;
    state.issues.forEach(function (issue) {
      (issue.articles || []).forEach(function (a) { if (!isDoneId(articleId(a, issue))) open += 1; });
    });
    var parts = [];
    if (state.runAt) parts.push('最後更新 ' + formatTaipei(state.runAt));
    if (state.issues.length) parts.push('未確認 ' + open + ' 篇');
    line.textContent = parts.join(' · ');
  }

  /**
   * One full-height card: the journal band, a scrolling body (article type, title, one fact
   * per line, summary) and the fixed action bar.
   */
  function renderCard(article, issue) {
    var card = el('article', 'card ' + journalClass(issue.key));
    var box = el('div', 'card-box');
    card.appendChild(box);

    // Header: a short bar in the journal's colour, the journal, the article type and the card's state.
    var head = el('div', 'card-head');
    head.appendChild(el('span', 'card-bar'));
    // In a weekly batch across several journals the card names the article's own journal.
    var own = biblio(article, issue);
    var jn = el('span', 'card-journal', own.abbr || journalShort(issue));
    jn.title = own.abbr ? own.journal : str(issue.journal || issue.key);
    head.appendChild(jn);
    head.appendChild(el('span', 'card-type', articleType(article)));
    var flag = el('span', 'card-flag');
    head.appendChild(flag);
    box.appendChild(head);

    var body = el('div', 'card-body');
    box.appendChild(body);

    var h = el('h2', 'title');
    var href = doiUrl(article.doi);
    h.appendChild(href ? safeLink(href, article.title) : el('span', null, article.title));
    body.appendChild(h);

    // Two lines under the title: authors · date, then citation · PMID.
    var by = el('div', 'byline');
    var authors = formatAuthors(article) || '(authors unavailable)';
    var when = str(article.date || article.published).trim();
    by.appendChild(el('p', 'author', when ? authors + ' · ' + when : authors));
    var cite = formatCitation(article, issue);
    var purl = pmidUrl(article.pmid);
    if (cite || purl || article.pmid) {
      var citeP = el('p', 'cite', cite || '');
      if (purl || article.pmid) {
        citeP.appendChild(document.createTextNode((cite ? ' · ' : '') + 'PMID '));
        citeP.appendChild(purl ? safeLink(purl, str(article.pmid).trim()) : document.createTextNode(str(article.pmid)));
      }
      by.appendChild(citeP);
    }
    body.appendChild(by);

    var tldr = str(article.tldr).trim();
    if (tldr) {
      var tb = el('div', 'tldr');
      tb.appendChild(el('div', 'label', 'TL;DR'));
      var tp = el('p');
      tldrParts(tldr).forEach(function (part) {  // key results in the journal's colour (style.css .hl)
        tp.appendChild(part.key ? el('span', 'hl', part.text) : document.createTextNode(part.text));
      });
      tb.appendChild(tp);
      body.appendChild(tb);
    } else {
      body.appendChild(el('p', 'nosummary', NO_SUMMARY));
    }

    var findings = (article.key_findings || []).map(str).filter(Boolean);
    if (findings.length) {
      var fb = el('details', 'findings');  // on a phone closed until tapped, so the card fits one screen
      if (isDesktop()) fb.open = true;
      var sum = el('summary', 'label');
      sum.appendChild(el('span', null, 'Key findings（' + findings.length + '）'));
      sum.appendChild(el('span', 'more'));  // 展開 / 收合 (style.css)
      fb.appendChild(sum);
      var ul = el('ol');
      findings.forEach(function (f) { ul.appendChild(el('li', null, f)); });
      fb.appendChild(ul);
      body.appendChild(fb);
    }

    var actions = el('div', 'actions');
    var status = el('p', 'status');
    status.setAttribute('aria-live', 'polite');
    var row = el('div', 'action-row');
    var btn = el('button', 'btn btn-primary keep', '存進Zotero');
    btn.type = 'button';
    var doneBtn = el('button', 'btn done-btn', '已確認');
    doneBtn.type = 'button';
    row.appendChild(doneBtn);  // 已確認 on the left,
    row.appendChild(btn);      // 存進Zotero on the right, under the thumb
    actions.appendChild(status);
    actions.appendChild(row);
    box.appendChild(actions);

    var ctx = {
      id: articleId(article, issue), article: article, issue: issue,
      card: card, btn: btn, doneBtn: doneBtn, status: status, flag: flag
    };
    btn.addEventListener('click', function () { onKeep(ctx); });
    doneBtn.addEventListener('click', function () { onDone(ctx); });
    state.cards.push(ctx);
    state.cardsById[ctx.id] = ctx;
    applyCardState(ctx);
    return card;
  }

  function emptyCard(text) {
    var card = el('div', 'card card-empty');
    card.appendChild(el('p', 'empty', text));
    return card;
  }

  /**
   * Rebuild the card list for the current filters. opts.focusId: show that article;
   * opts.keepPosition: stay on the article now on screen (or the nearest one that is left);
   * otherwise start at the first card.
   */
  /**
   * The articles to show, in order: journals A-Z by short name (issues of a journal as in
   * data.json), or in the 已存 list newest save first.
   */
  function flatCards() {
    var flat = [];
    groupsForDisplay(filterArticles(state.issues, filterOpts(true))).forEach(function (g) {
      g.articles.forEach(function (a) { flat.push({ article: a, issue: g.issue }); });
    });
    if (state.keptOnly) flat = sortByKeptTime(flat, function (x) { return keptTime(x.article, x.issue); });
    return flat;
  }

  /** Order and date headings of a list of {article, issue}, to tell whether the 已存 list must be redrawn. */
  function keptOrderKey(list) {
    return list.map(function (x) {
      return articleId(x.article, x.issue) + '\t' + keptDayLabel(keptTime(x.article, x.issue));
    }).join('\n');
  }

  function render(opts) {
    var o = opts || {};
    var box = $('cards');
    var anchors = [];
    if (o.focusId) anchors.push(o.focusId);
    // Also when the article to show is not in the new list: stay where the reader is.
    if ((o.focusId || o.keepPosition) && state.cards.length && box.clientWidth) {
      var cur = currentIndex();
      anchors = anchors.concat(state.cards.slice(cur).concat(state.cards.slice(0, cur).reverse())
        .map(function (c) { return c.id; }));
    }
    box.replaceChildren();
    state.cards = [];
    state.cardsById = {};
    var flat = flatCards();
    if (!flat.length) {
      var total = state.issues.reduce(function (n, i) { return n + (i.articles || []).length; }, 0);
      var filtered = state.journals.length || state.types.length || state.query.trim();
      box.appendChild(emptyCard(!total ? '目前沒有資料'
        : state.keptOnly ? (!creds() ? '尚未設定 Zotero API 金鑰，無法列出已存進Zotero的文章'
          : filtered ? '沒有符合條件的已存文章'
          : '目前頁面上的期別裡，沒有已存進Zotero的文章')
        : filtered ? '沒有符合條件的文章'
        : state.showDone ? '沒有文章'
        : '目前沒有待處理的文章。要回頭看已確認或已存進Zotero的文章，請到「篩選」勾選顯示。'));
    } else {
      flat.forEach(function (x) { box.appendChild(renderCard(x.article, x.issue)); });
    }
    var target = null;
    for (var k = 0; k < anchors.length && !target; k++) target = state.cardsById[anchors[k]] || null;
    box.scrollLeft = target ? target.card.offsetLeft : 0;
    if (state.cards.length) openAt(target ? state.cards.indexOf(target) : 0);
    renderChips();
    renderList();
    updatePager();
  }

  /* ------------------------------------------------------------------ */
  /* The list column (a computer 1366 px and wider; style.css .list-col)   */
  /* ------------------------------------------------------------------ */

  var listRows = {};   // article id -> its row, rebuilt with the list
  var listOn = null;   // the row of the card on screen

  /** Heading of an issue in the list: "AJH 101(12)", or "JAMA Network 2026-W48" for a weekly batch. */
  function issueLabel(issue) {
    var i = issue || {};
    if (i.batch && str(i.batch.label)) return 'JAMA Network ' + str(i.batch.label);
    var v = str(i.volume);
    var n = str(i.issue);
    return journalShort(i) + (v ? ' ' + v + (n ? '(' + n + ')' : '') : '');
  }

  /** Heading of a card's group in the list: its issue, or in the 已存 list the day it was saved. */
  function groupLabel(c) {
    return state.keptOnly ? keptDayLabel(keptTime(c.article, c.issue)) : issueLabel(c.issue);
  }

  /** One row per card, in the order of the cards, under a heading per issue (in the 已存 list: per day saved). */
  function renderList() {
    var box = $('list');
    if (!box) return;
    var keepTop = box.scrollTop;
    listRows = {};
    listOn = null;
    box.replaceChildren();
    var head = el('div', 'list-head', '清單');
    head.appendChild(el('span', 'list-n', state.cards.length + ' 篇'));
    box.appendChild(head);
    var last = null;
    var lastLabel = null;
    state.cards.forEach(function (c) {
      var label = groupLabel(c);
      if (state.keptOnly ? label !== lastLabel : c.issue !== last) {
        last = c.issue;
        lastLabel = label;
        box.appendChild(el('div', 'list-group', label));
      }
      var row = el('button', 'list-row ' + journalClass(c.issue.key));
      row.type = 'button';
      var meta = el('span', 'list-meta');
      var own = biblio(c.article, c.issue);
      meta.appendChild(el('b', null, own.abbr || journalShort(c.issue)));
      meta.appendChild(el('span', null, articleType(c.article)));
      meta.appendChild(el('span', 'list-state'));
      row.appendChild(meta);
      row.appendChild(el('span', 'list-title', str(c.article.title)));
      row.addEventListener('click', function () {
        var k = state.cards.indexOf(c);
        if (k !== -1) goTo(k);
      });
      box.appendChild(row);
      listRows[c.id] = row;
      listRowState(c);
    });
    box.scrollTop = keepTop;
    markList();
  }

  /** 已確認 / 已存 Zotero on the article's row. */
  function listRowState(ctx) {
    var row = listRows[ctx.id];
    if (!row) return;
    var s = row.querySelector('.list-state');
    s.textContent = stateText(ctx);
  }

  /** Mark the row of the card on screen and keep it in view in the list. */
  function markList() {
    var box = $('list');
    var c = state.cards[currentIndex()];
    var row = c ? listRows[c.id] : null;
    if (!box || row === listOn) return;
    if (listOn) { listOn.classList.remove('on'); listOn.removeAttribute('aria-current'); }
    listOn = row;
    if (!row) return;
    row.classList.add('on');
    row.setAttribute('aria-current', 'true');
    if (!box.clientHeight) return;  // the list is not shown (phone, narrower window)
    var top = row.offsetTop;
    var bottom = top + row.offsetHeight;
    if (top < box.scrollTop + 70 || bottom > box.scrollTop + box.clientHeight) {
      box.scrollTop = Math.max(0, top - (box.clientHeight - row.offsetHeight) / 2);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Paging: one card at a time, side by side                             */
  /* ------------------------------------------------------------------ */

  /** Index of the card now on screen. */
  function currentIndex() {
    var box = $('cards');
    var n = state.cards.length;
    if (!n || !box.clientWidth) return 0;
    return Math.min(n - 1, Math.max(0, Math.round(box.scrollLeft / box.clientWidth)));
  }

  /** Show card i. smooth: slide to it (the 上一篇 / 下一篇 buttons); otherwise jump. */
  function goTo(i, smooth) {
    var c = state.cards[i];
    if (!c) return;
    var box = $('cards');
    if (smooth && box.scrollTo) box.scrollTo({ left: c.card.offsetLeft, behavior: 'smooth' });
    else box.scrollLeft = c.card.offsetLeft;
    updatePager();
  }

  function indexOfOpen() {
    for (var k = 0; k < state.cards.length; k++) if (state.cards[k].id === state.openId) return k;
    return -1;
  }

  /** Note card i as the one on screen: the article to come back to when the window changes width. */
  function openAt(i) {
    var c = state.cards[Math.max(0, i)];
    if (c) state.openId = c.id;
  }

  /** Computer or phone layout after a change of window width: same article, search box in place. */
  function onLayoutChange() {
    var s = $('search');
    var slot = isDesktop() ? $('top-search') : document.querySelector('#filters .filter-row');
    if (s && slot && s.parentNode !== slot) slot.appendChild(s);
    if (isDesktop() && !$('filters').hidden) showPanel(null);
    // Key findings: shown on a computer, closed until tapped on a phone.
    state.cards.forEach(function (c) {
      var d = c.card.querySelector('details.findings');
      if (d) d.open = isDesktop();
    });
    if (!state.cards.length) { updatePager(); return; }
    $('cards').scrollLeft = state.cards[Math.max(0, indexOfOpen())].card.offsetLeft;
    updatePager();
  }

  /** 第 n / N 篇 and the two buttons; hidden while a panel is open or there is no card. */
  function updatePager() {
    var pager = $('pager');
    if (!pager) return;
    var n = state.cards.length;
    var panelOpen = !$('settings').hidden || !$('filters').hidden;
    pager.hidden = !n || panelOpen;
    if (!n) return;
    var i = currentIndex();
    if (state.cards[i] && state.cards[i].id !== state.openId) openAt(i);
    // The swipe hint is for a first visit: once a second card has been shown, it goes for good.
    // (With the 已確認 swipe the hint names it and stays until the first such swipe: dragEnd.)
    if (!swipeUi() && i > 0 && lsGet(LS_HINT) !== '1') { lsSet(LS_HINT, '1'); $('swipe-hint').hidden = true; }
    $('pager-pos').textContent = '第 ' + (i + 1) + ' / ' + n + ' 篇';
    $('pager-prev').disabled = i <= 0;
    $('pager-next').disabled = i >= n - 1;
    markList();
    // Up to 7 dots around the current card; the one on screen is a wider bar.
    var dots = $('pager-dots');
    if (dots) {
      var show = Math.min(n, 7);
      var first = Math.max(0, Math.min(i - 3, n - show));
      dots.replaceChildren();
      for (var d = first; d < first + show; d++) {
        var edge = n > show && ((d === first && first > 0) || (d === first + show - 1 && first + show < n));
        dots.appendChild(el('span', 'pager-dot' + (d === i ? ' on' : '') + (edge ? ' edge' : '')));
      }
    }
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

  var ZOTERO_WAIT_MS = 4000;  // the first render waits this long at most for the Zotero lists

  function init() {
    if (swipeUi()) $('swipe-hint').textContent = HINT_SWIPE;
    if (hintSeen()) $('swipe-hint').hidden = true;
    $('cards').addEventListener('touchstart', dragStart, { passive: true });
    $('cards').addEventListener('touchmove', dragMove, { passive: false });  // dragMove may cancel it
    $('cards').addEventListener('touchend', function () { dragEnd(true); });
    $('cards').addEventListener('touchcancel', function () { dragEnd(false); });
    // A second finger anywhere on the page ends a running drag: the card goes back.
    document.addEventListener('touchstart', function (e) {
      if (e.touches.length > 1 && drag && drag.on) dragEnd(false);
    }, { passive: true, capture: true });
    $('settings-btn').addEventListener('click', function () {
      if ($('settings').hidden) openSettings(); else showPanel(null);
    });
    $('close-settings').addEventListener('click', function () { showPanel(null); });
    $('filter-btn').addEventListener('click', function () { showPanel($('filters').hidden ? 'filters' : null); });
    $('close-filters').addEventListener('click', function () { showPanel(null); });
    $('save-key').addEventListener('click', onSaveKey);
    $('clear-key').addEventListener('click', onClearKey);
    $('coll-pick').addEventListener('change', onPickCollection);
    $('banner-close').addEventListener('click', function () { $('banner').hidden = true; });
    $('show-done').addEventListener('change', function (e) { state.showDone = e.target.checked; render(); });
    if ($('kept-only')) $('kept-only').addEventListener('change', function (e) { state.keptOnly = e.target.checked; render(); });
    initTheme();
    $('search').addEventListener('input', function (e) { state.query = e.target.value; render(); });
    $('toast-undo').addEventListener('click', onUndo);
    $('pager-prev').addEventListener('click', function () { goTo(currentIndex() - 1, true); });
    $('pager-next').addEventListener('click', function () { goTo(currentIndex() + 1, true); });
    var pagerFrame = 0;
    function pagerSoon() {
      if (pagerFrame) return;
      pagerFrame = requestAnimationFrame(function () { pagerFrame = 0; updatePager(); });
    }
    $('cards').addEventListener('scroll', pagerSoon, { passive: true });
    // A turn of the phone or a resized window changes the card width: stay on the same card.
    var lastIndex = 0;
    $('cards').addEventListener('scroll', function () { lastIndex = currentIndex(); }, { passive: true });
    window.addEventListener('resize', function () { goTo(lastIndex); });
    if (desktopMq) {
      if (desktopMq.addEventListener) desktopMq.addEventListener('change', onLayoutChange);
      else if (desktopMq.addListener) desktopMq.addListener(onLayoutChange);
    }
    onLayoutChange();
    document.addEventListener('pointerdown', function () { lastInputPointer = true; focusedByKey = null; }, true);
    document.addEventListener('keydown', function (e) { if (e.key === 'Tab') lastInputPointer = false; }, true);
    document.addEventListener('focusin', function (e) { focusedByKey = lastInputPointer ? null : e.target; }, true);
    // Keys (not inside a text field): ← → move one card, as the buttons do; ↑ is 已確認 and Enter
    // is 存進Zotero for the card on screen, as a click on its button.
    document.addEventListener('keydown', function (e) {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      var t = e.target && e.target.tagName;
      // A text field keeps its keys; a checkbox (the 顯示 switches) has no use for them.
      if (t === 'TEXTAREA' || t === 'SELECT' || (t === 'INPUT' && e.target.type !== 'checkbox')) return;
      if (!$('settings').hidden || !$('filters').hidden) return;
      if (e.key === 'ArrowRight') { goTo(currentIndex() + 1, true); e.preventDefault(); }
      else if (e.key === 'ArrowLeft') { goTo(currentIndex() - 1, true); e.preventDefault(); }
      else if (e.key === 'ArrowUp' || e.key === 'Enter') {
        // A button or link reached with Tab (it shows the focus ring) keeps its own Enter.
        if (e.key === 'Enter' && (t === 'BUTTON' || t === 'A') && focusRing(e.target)) return;
        e.preventDefault();
        if (e.repeat) return;  // a key held down does not run through the list
        var c = state.cards[currentIndex()];
        if (!c || c.leaving) return;
        if (e.key === 'ArrowUp' && isDoneId(c.id)) return;  // 取消確認 stays a button
        var b = c.card.querySelector(e.key === 'Enter' ? '.keep' : '.done-btn');
        if (b && !b.disabled) b.click();
      }
    });
    // Leaving the page: send any 已確認 change still waiting for the debounce timer.
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden' && done.timer) {
        clearTimeout(done.timer);
        done.timer = null;
        syncDone().catch(reportDoneError);
      }
    });

    loadDoneLocal();
    renderDoneStatus();

    getJson('heartbeat.json').then(function (hb) { renderHeader(hb, false); }, function () { renderHeader(null, true); });

    var dataLoaded = getJson('data.json').then(function (data) {
      state.issues = Array.isArray(data && data.issues) ? data.issues : [];
    }, function (err) {
      showBanner('無法載入 data.json：' + str(err && err.message));
    });

    // Kept items and 已確認 ids decide which cards are left, so wait for them briefly
    // before the first render; if Zotero is slow, render now and again when they arrive.
    var zoteroLoaded = !creds() ? Promise.resolve() : Promise.all([
      refreshKept().catch(function (err) { showBanner(errorMessage(err)); }),
      syncDone().catch(reportDoneError)
    ]);
    var zoteroLate = false;
    var waited = new Promise(function (resolve) {
      var timer = setTimeout(function () { zoteroLate = true; resolve(); }, ZOTERO_WAIT_MS);
      zoteroLoaded.then(function () { clearTimeout(timer); resolve(); });
    });
    zoteroLoaded.then(function () {
      if (zoteroLate && state.ready) render({ keepPosition: true });
    });
    Promise.all([dataLoaded, waited]).then(function () {
      state.ready = true;
      render();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
