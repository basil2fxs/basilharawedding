/* Hara's bridal shower gift registry.
   The list lives in a tab of the hosts' private Google Sheet. This page asks the same small Apps Script
   that takes the wedding replies for the list, and tells it when a guest chooses a gift or gives one back.
   The answer only ever says which gifts are taken, never by whom. */
(function () {
  'use strict';
  var ENDPOINT = 'https://script.google.com/macros/s/AKfycbz0TIfGQ7qWjgpPPzbpSnYjXHbc8iI9wAlRGft28kQu6gDPoObPah_OceLbqbDEwHNn/exec';
  var KEY = 'ca0b274819efb40d0340ea2963d6dcc7';
  var POLL = 10000, POLL_IDLE = 60000, IDLE_AFTER = 10 * 60000;

  var $ = function (id) { return document.getElementById(id); };
  var listEl = $('gifts'), countEl = $('count'), failEl = $('fail'), noticeEl = $('notice');
  var liveEl = $('live'), liveText = $('live-text');
  var sheet = $('sheet'), sheetTitle = $('sheet-title'), sheetEyebrow = $('sheet-eyebrow'), sheetMsg = $('sheet-msg');
  var form = $('claim-form'), nameField = $('name-field'), nameInput = $('guest-name'), nameHint = $('name-hint'), okBtn = $('sheet-ok'), cancelBtn = $('sheet-cancel');
  var HINT_CLAIM = 'Private. Hara does not see who chooses what.';
  var HINT_FIND = 'Type your name as you did when you chose.';

  var store = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  };
  function newToken() {
    var abc = 'abcdefghijklmnopqrstuvwxyz0123456789', out = '', i, a;
    if (window.crypto && crypto.getRandomValues) {
      a = new Uint8Array(20); crypto.getRandomValues(a);
      for (i = 0; i < a.length; i++) out += abc.charAt(a[i] % 36);
    } else { for (i = 0; i < 20; i++) out += abc.charAt(Math.floor(Math.random() * 36)); }
    return out;
  }
  var device = store.get('hs.device');
  if (!/^[a-z0-9]{8,40}$/.test(device || '')) { device = newToken(); store.set('hs.device', device); }

  var items = null, shown = '', fresh = {}, sending = false, timer = null, fails = 0, lastTouch = Date.now();
  var mode = null, current = null, opener = null;
  var info = $('info'), infoEyebrow = $('info-eyebrow'), infoTitle = $('info-title'), infoDesc = $('info-desc'), infoLinks = $('info-links'), infoClose = $('info-close'), infoFrom = null;

  // ---- talking to the Sheet
  function call(action, extra) {
    var body = { a: action, k: KEY, d: device };
    for (var p in extra) if (Object.prototype.hasOwnProperty.call(extra, p)) body[p] = extra[p];
    var ctrl = window.AbortController ? new AbortController() : null;
    var t = setTimeout(function () { if (ctrl) ctrl.abort(); }, 25000);
    var opts = { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'text/plain;charset=utf-8' }, cache: 'no-store', redirect: 'follow' };
    if (ctrl) opts.signal = ctrl.signal;
    return fetch(ENDPOINT, opts).then(function (res) {
      clearTimeout(t);
      if (!res.ok) throw new Error('http ' + res.status);
      return res.json();
    }, function (err) { clearTimeout(t); throw err; });
  }

  // ---- drawing the list
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function take(list) {
    if (!Array.isArray(list)) return;
    items = list.filter(function (x) { return x && typeof x.name === 'string' && (x.head === true || typeof x.id === 'string'); });
    draw();
  }
  function draw() {
    var sig = JSON.stringify(items);
    if (sig === shown) return;
    shown = sig;
    failEl.hidden = true;
    var free = 0, gifts = 0, frag = document.createDocumentFragment();
    items.forEach(function (it) {
      if (it.head) {                                    // a section heading from the Sheet
        var hd = el('li', 'group');
        hd.appendChild(el('h2', null, it.name));
        frag.appendChild(hd);
        return;
      }
      gifts++;
      var li = el('li', 'gift ' + (it.mine ? 'is-mine' : it.taken ? 'is-taken' : 'is-free'));
      if (fresh[it.id]) { li.className += ' is-new'; }
      var main = el('span', 'gift-main');
      main.appendChild(el('span', 'gift-name', it.name));
      var links = linksOf(it), desc = descOf(it);
      if ((links.length || desc) && (!it.taken || it.mine)) {       // the hosts added a note or a link: one tap shows it
        var more = el('button', 'gift-link', links.length > 1 ? 'See the ones we have in mind' : 'See the one we have in mind');
        more.type = 'button';
        more.setAttribute('aria-label', 'See the ' + it.name + ' we have in mind');
        more.addEventListener('click', function () { openInfo(it, more); });
        main.appendChild(more);
      }
      li.appendChild(main);
      var side = el('span', 'gift-side'), b;
      if (it.mine) {
        side.appendChild(el('span', 'tag', 'Yours'));
        b = el('button', 'undo', 'Undo'); b.type = 'button';
        b.setAttribute('aria-label', 'Give back ' + it.name);
        b.addEventListener('click', function () { openSheet('release', it, b); });
        side.appendChild(b);
      } else if (it.taken) {
        side.appendChild(el('span', 'tag', 'Taken'));
      } else {
        free++;
        b = el('button', 'btn', 'Choose'); b.type = 'button';
        b.setAttribute('aria-label', 'Choose ' + it.name);
        b.addEventListener('click', function () { openSheet('claim', it, b); });
        side.appendChild(b);
      }
      li.appendChild(side);
      frag.appendChild(li);
    });
    fresh = {};
    listEl.textContent = '';
    listEl.appendChild(frag);
    if (!gifts) status('The list is being prepared');
    else if (!free) status('Every gift has been chosen');
    else status('');
  }
  function setTba(on) {                                // the hosts have not opened the list yet: one line, no list
    document.body.classList.toggle('is-tba', on);
    $('tba').hidden = !on;
    if (on) closeInfo();
  }
  function status(text) {                              // the small line above the list; hidden when there is nothing to say
    countEl.textContent = text;
    countEl.hidden = !text;
  }
  function notice(text, warn) {
    noticeEl.textContent = text;
    noticeEl.className = 'notice' + (warn ? ' is-warn' : '');
    noticeEl.hidden = !text;
  }
  function live(ok) {
    liveEl.className = 'live' + (ok ? '' : ' is-off');
    liveText.textContent = ok ? 'This list updates by itself' : 'No connection. Trying again...';
  }

  // ---- keeping it up to date
  function refresh() {
    clearTimeout(timer);
    if (document.hidden) return;
    if (sending) { timer = setTimeout(refresh, POLL); return; }
    call('reg.list').then(function (j) {
      if (!j || j.result !== 'ok') throw new Error('not ok');
      fails = 0; live(true);
      setTba(j.tba === true);
      if (!sending) {
        if (items) j.items.forEach(function (n) {
          for (var i = 0; i < items.length; i++) if (n.id && items[i].id === n.id && items[i].taken !== n.taken) fresh[n.id] = 1;
        });
        take(j.items);
      }
    }).catch(function () {
      fails++;
      if (items) live(false);
      else if (fails >= 2) { status(''); failEl.hidden = false; }
    }).then(function () {
      var wait = Date.now() - lastTouch > IDLE_AFTER ? POLL_IDLE : POLL;
      if (fails) wait = Math.min(POLL * Math.pow(2, fails - 1), 40000);
      if (!items && fails >= 2) return;                 // the Try again button takes over
      timer = setTimeout(refresh, wait);
    });
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(); });
  window.addEventListener('pageshow', function (e) { if (e.persisted) refresh(); });
  window.addEventListener('online', refresh);
  ['pointerdown', 'keydown', 'scroll'].forEach(function (ev) {
    window.addEventListener(ev, function () {
      var wasIdle = Date.now() - lastTouch > IDLE_AFTER;
      lastTouch = Date.now();
      if (wasIdle) refresh();
    }, { passive: true });
  });
  $('find').addEventListener('click', function () { openSheet('find', null, $('find')); });
  $('retry').addEventListener('click', function () {
    fails = 0; failEl.hidden = true; status('Loading the list...'); refresh();
  });

  // ---- what the hosts have in mind for a gift: their description and the links they added
  function linksOf(it) {
    var a = Array.isArray(it.links) ? it.links : (it.link ? [it.link] : []);
    return a.filter(function (u) { return typeof u === 'string' && /^https:\/\/\S+$/.test(u); }).slice(0, 5);
  }
  function descOf(it) { return typeof it.desc === 'string' ? it.desc.trim().slice(0, 400) : ''; }
  function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } }
  function openInfo(it, from) {
    var links = linksOf(it), desc = descOf(it);
    infoFrom = from || null;
    infoEyebrow.textContent = links.length > 1 ? 'The ones we have in mind' : 'The one we have in mind';
    infoTitle.textContent = it.name;
    infoDesc.textContent = desc; infoDesc.hidden = !desc;
    infoLinks.textContent = '';
    links.forEach(function (u, i) {
      var host = hostOf(u), a = el('a', 'btn primary');
      a.href = u; a.target = '_blank'; a.rel = 'noopener noreferrer';
      a.appendChild(el('span', null, links.length > 1 ? 'Option ' + (i + 1) : 'View it'));
      if (host) a.appendChild(el('small', null, host));
      a.setAttribute('aria-label', (links.length > 1 ? 'Option ' + (i + 1) : 'View it') + (host ? ' on ' + host : '') + ' (opens in a new tab)');
      infoLinks.appendChild(a);
    });
    infoLinks.hidden = !links.length;
    info.hidden = false;
    document.body.classList.add('locked');
    info.querySelector('.sheet-card').scrollTop = 0;
    infoClose.focus();
  }
  function closeInfo() {
    if (info.hidden) return;
    info.hidden = true;
    document.body.classList.remove('locked');
    if (infoFrom && document.body.contains(infoFrom)) infoFrom.focus();
    infoFrom = null;
  }
  infoClose.addEventListener('click', closeInfo);
  info.addEventListener('click', function (e) { if (e.target === info) closeInfo(); });

  // ---- the card
  function say(text) { sheetMsg.textContent = text || ''; sheetMsg.hidden = !text; }
  function openSheet(m, it, from) {
    mode = m; current = it; opener = from || null;
    say('');
    nameField.className = 'field';
    sheetTitle.textContent = m === 'find' ? 'Undo or change a choice' : it.name;
    if (m === 'claim' || m === 'find') {
      sheetEyebrow.textContent = m === 'find' ? 'First, your name' : 'You are choosing';
      nameHint.textContent = m === 'find' ? HINT_FIND : HINT_CLAIM;
      nameField.hidden = false; okBtn.hidden = false;
      okBtn.textContent = m === 'find' ? 'Find' : 'Save'; cancelBtn.textContent = 'Cancel';
      nameInput.value = store.get('hs.name') || '';
    } else {
      sheetEyebrow.textContent = 'Undo this choice?';
      nameField.hidden = true; okBtn.hidden = false;
      okBtn.textContent = 'Yes, undo'; cancelBtn.textContent = 'Keep it';
    }
    okBtn.disabled = false; cancelBtn.disabled = false;
    sheet.hidden = false;
    document.body.classList.add('locked');
    if (m !== 'release' && !nameInput.value) nameInput.focus(); else okBtn.focus();
  }
  function closeSheet() {
    if (sending) return;
    sheet.hidden = true;
    document.body.classList.remove('locked');
    if (opener && document.body.contains(opener)) opener.focus();
    mode = current = opener = null;
  }
  function onlyClose(text) {                            // the card stays up with a message and one way out
    say(text);
    nameField.hidden = true; okBtn.hidden = true;
    cancelBtn.textContent = 'Back to the list'; cancelBtn.disabled = false;
    cancelBtn.focus();
  }
  cancelBtn.addEventListener('click', closeSheet);
  sheet.addEventListener('click', function (e) { if (e.target === sheet) closeSheet(); });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    if (!info.hidden) closeInfo(); else if (!sheet.hidden) closeSheet();
  });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (sending || (!current && mode !== 'find')) return;
    var it = current, claiming = mode === 'claim', finding = mode === 'find', name = '';
    if (claiming || finding) {
      name = nameInput.value.replace(/\s+/g, ' ').trim();
      if (!name) { nameField.className = 'field is-bad'; say('Please add your name.'); nameInput.focus(); return; }
      nameField.className = 'field';
      store.set('hs.name', name);
    }
    say('');
    sending = true; okBtn.disabled = true; cancelBtn.disabled = true;
    var label = okBtn.textContent; okBtn.textContent = finding ? 'Looking...' : 'Saving...';
    var req = finding ? call('reg.find', { name: name }) : call(claiming ? 'reg.claim' : 'reg.release', claiming ? { id: it.id, name: name } : { id: it.id });
    req.then(function (j) {
      sending = false; okBtn.textContent = label;
      if (j && Array.isArray(j.items)) { if (it) fresh[it.id] = 1; take(j.items); }
      var r = j && j.result;
      if (j && j.tba === true) {
        setTba(true); onlyClose('The registry is not open yet.');
      } else if (finding && r === 'ok') {
        closeSheet();
        notice(j.found === 1 ? 'Found. Tap Undo beside it.' : 'Found. Tap Undo beside any of them.');
        var mine = listEl.querySelector('.is-mine');
        if (mine) mine.scrollIntoView({ block: 'center', behavior: 'smooth' });
      } else if (finding && r === 'none') {
        okBtn.disabled = false; cancelBtn.disabled = false;
        say('Nothing is saved under that name.');
      } else if (r === 'ok') {
        closeSheet();
        notice(claiming ? 'Saved. Thank you.' : 'Undone.', !claiming);
        noticeEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      } else if (r === 'taken') {
        onlyClose('Someone has just chosen this one.');
      } else if (r === 'limit') {
        onlyClose('Five gifts is the most for one guest.');
      } else if (r === 'gone') {
        onlyClose('This gift is no longer on the list.');
      } else if (j && (j.message === 'busy' || j.message === 'too many')) {
        okBtn.disabled = false; cancelBtn.disabled = false;
        say('Busy right now. Please try again shortly.');
      } else if (j && j.message === 'not yours') {
        onlyClose('Chosen on another phone. Tap "Undo or change it" first.');
      } else {
        okBtn.disabled = false; cancelBtn.disabled = false;
        say('That did not save. Please try again.');
      }
    }).catch(function () {
      sending = false; okBtn.textContent = label; okBtn.disabled = false; cancelBtn.disabled = false;
      say('That did not save. Check your connection and try again.');
    });
  });

  // ---- the signpost under the invite: one tap takes the guest down to the gift list
  $('jump').addEventListener('click', function (e) {
    e.preventDefault();
    $('registry').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  refresh();
})();
