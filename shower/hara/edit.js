/* The hosts' editing page for the gift registry.
   It only works when opened from the private link, whose long random key sits after the "#" in the
   address (that part never leaves the browser except inside the calls to the Sheet's script below).
   Every change is sent as the whole list in its new order; the script matches gifts by id, so a
   guest's choice stays with its gift however the list is renamed or moved about. */
(function () {
  'use strict';
  var ENDPOINT = 'https://script.google.com/macros/s/AKfycbz0TIfGQ7qWjgpPPzbpSnYjXHbc8iI9wAlRGft28kQu6gDPoObPah_OceLbqbDEwHNn/exec';
  var KEY = 'ca0b274819efb40d0340ea2963d6dcc7';
  var LINK_OK = /^https:\/\/[^\s<>"']{4,600}$/;

  var $ = function (id) { return document.getElementById(id); };
  var listEl = $('rows'), statusEl = $('status'), gateEl = $('gate'), appEl = $('app');
  var toastEl = $('toast'), toastText = $('toast-text'), toastUndo = $('toast-undo');
  var undoBtn = $('undo'), redoBtn = $('redo');
  var token = String(location.hash || '').replace(/^#/, '').trim();

  var store = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  };
  var device = store.get('hs.device');
  if (!/^[a-z0-9]{8,40}$/.test(device || '')) {
    device = ''; var abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
    for (var q = 0; q < 20; q++) device += abc.charAt(Math.floor(Math.random() * 36));
    store.set('hs.device', device);
  }

  var items = [], rev = '', uid = 0, openKey = null, saving = false, dirty = false, saveTimer = null, undoFn = null, toastTimer = null;
  var dragging = false, checking = false, ready = false;
  var canUndo = false, canRedo = false, histBusy = false, waiters = [];
  var stepKind = '', stepSeq = 0, pageId = Math.random().toString(36).slice(2, 8);   // which edit a save belongs to (see changed)

  function call(action, extra, keep) {
    var body = { a: action, k: KEY, d: device, t: token };
    for (var p in extra) if (Object.prototype.hasOwnProperty.call(extra, p)) body[p] = extra[p];
    var ctrl = window.AbortController ? new AbortController() : null;
    var t = setTimeout(function () { if (ctrl) ctrl.abort(); }, 30000);
    var opts = { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'text/plain;charset=utf-8' }, cache: 'no-store', redirect: 'follow' };
    if (ctrl) opts.signal = ctrl.signal;
    if (keep) opts.keepalive = true;            // lets a save finish even if the page is being closed
    return fetch(ENDPOINT, opts).then(function (res) {
      clearTimeout(t);
      if (!res.ok) throw new Error('http ' + res.status);
      return res.json();
    }, function (err) { clearTimeout(t); throw err; });
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function status(text, kind) { statusEl.textContent = text; statusEl.className = 'status' + (kind === true || kind === 'bad' ? ' is-bad' : kind === 'busy' ? ' is-busy' : ''); }
  function gate(text) { appEl.hidden = true; gateEl.textContent = text; gateEl.hidden = false; status('Not open', true); }
  function byKey(k) { for (var i = 0; i < items.length; i++) if (items[i].key === k) return items[i]; return null; }
  function rowOf(k) { return listEl.querySelector('[data-key="' + k + '"]'); }

  function hist(j) {                                   // Undo and Redo are on only when the Sheet's history has somewhere to go
    if (j) { canUndo = !!j.undo; canRedo = !!j.redo; }
    var idle = ready && !histBusy;
    undoBtn.disabled = !(idle && (canUndo || dirty || saving));
    redoBtn.disabled = !(idle && canRedo && !dirty && !saving);
  }
  function adopt(j) {
    hist(j);
    rev = String(j.rev || '');
    items = (j.items || []).map(function (x) {
      return { key: ++uid, head: !!x.head, id: x.id || '', name: String(x.name || ''), link: x.link || '', taken: !!x.taken };
    });
  }

  // ---- saving: the whole list, a moment after the last change
  // Typing in one box is one step to undo, however many times it saves on the way. Anything else
  // (a move, a delete, a new row, a different box) starts a new step.
  function changed(kind) {
    if (!kind || kind !== stepKind) { stepSeq++; stepKind = kind || ''; }
    dirty = true; status('Saving...', 'busy'); hist();
    clearTimeout(saveTimer); saveTimer = setTimeout(save, 600);
  }
  function settled() { var w = waiters; waiters = []; w.forEach(function (f) { f(); }); }
  function afterSaved(fn) { if (!dirty && !saving) fn(); else { waiters.push(fn); flush(); } }
  function flush() { if (dirty && !saving) save(); }   // save now instead of waiting for typing to pause
  function save() {
    clearTimeout(saveTimer);
    if (saving || !dirty) return;
    if (navigator.onLine === false) { status('No connection. This will save when you are back online.', 'bad'); return; }
    saving = true; dirty = false; status('Saving...', 'busy');
    var sent = items.filter(function (x) { return x.name.replace(/\s+/g, ' ').trim(); });
    var payload = sent.map(function (x) { return x.head ? { head: true, name: x.name } : { id: x.id, name: x.name, link: x.link }; });
    call('reg.admin.save', { rev: rev, items: payload, step: pageId + '-' + stepSeq }, true).then(function (j) {
      saving = false;
      if (j && j.result === 'ok' && Array.isArray(j.items) && j.items.length === sent.length) {
        rev = String(j.rev || '');
        sent.forEach(function (x, i) { if (!x.head) { x.id = j.items[i].id || x.id; x.taken = !!j.items[i].taken; } });
        sent.forEach(function (x) { paintBar(x); });
        hist(j);
        if (dirty) save(); else { status('All changes saved'); settled(); }
      } else if (j && (j.result === 'stale' || j.result === 'ok')) {
        adopt(j); openKey = null; render(); status('All changes saved'); waiters = [];
        if (j.result === 'stale') toast('The list was changed somewhere else, so it has been reloaded. Please make your last change again.');
      } else if (j && j.message === 'not allowed') {
        gate('This is not the private editing link.');
      } else { throw new Error((j && j.message) || 'save'); }
    }).catch(function () {
      saving = false; dirty = true; status('Not saved yet. Trying again...', 'bad'); hist();
      clearTimeout(saveTimer); saveTimer = setTimeout(save, 3000);
    });
  }
  window.addEventListener('beforeunload', function (e) { if (dirty || saving) { e.preventDefault(); e.returnValue = ''; } });
  window.addEventListener('online', function () { if (dirty) save(); else check(); });
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', function () { if (document.hidden) flush(); else check(); });

  // ---- staying in step: every so often, and whenever the page comes back into view, look at the Sheet again
  // so gifts that guests have chosen show up, and so does anything changed on another phone.
  function check() {
    if (!ready || checking || saving || dirty || dragging || histBusy || openKey !== null || document.hidden) return;
    checking = true;
    call('reg.admin.list').then(function (j) {
      checking = false;
      if (!j || j.result !== 'ok' || saving || dirty || dragging || histBusy || openKey !== null) return;
      if (String(j.rev || '') !== rev) { var y = window.pageYOffset; adopt(j); render(); window.scrollTo(0, y); }
      else (j.items || []).forEach(function (x, i) { if (items[i] && !items[i].head && items[i].taken !== !!x.taken) { items[i].taken = !!x.taken; paintBar(items[i]); } });
      hist(j); status('All changes saved');
    }, function () { checking = false; });
  }
  setInterval(check, 20000);

  // ---- drawing
  function hostOf(link) { try { return new URL(link).hostname.replace(/^www\./, ''); } catch (e) { return ''; } }
  function paintBar(it) {
    var li = rowOf(it.key); if (!li) return;
    var nm = li.querySelector('.nm'), sub = li.querySelector('.sub');
    var shown = it.name.replace(/\s+/g, ' ').trim();
    nm.textContent = shown || (it.head ? 'New heading' : 'New gift');
    nm.className = 'nm' + (shown ? '' : ' is-empty');
    sub.textContent = '';
    if (!it.head) {
      if (it.taken) { sub.appendChild(el('b', null, 'Chosen by a guest')); if (it.link) sub.appendChild(document.createTextNode('  ')); }
      if (it.link) sub.appendChild(document.createTextNode('Link: ' + hostOf(it.link)));
      else if (!it.taken) sub.appendChild(document.createTextNode('Tap to rename or add a link'));
    }
    sub.hidden = it.head;
  }
  function makeRow(it) {
    var li = el('li', 'row' + (it.head ? ' is-head' : ''));
    li.setAttribute('data-key', it.key);
    var bar = el('div', 'bar');
    var grip = el('button', 'grip'); grip.type = 'button'; grip.setAttribute('aria-label', 'Drag to move');
    grip.appendChild(el('i')); grip.appendChild(el('i')); grip.appendChild(el('i'));
    grip.addEventListener('pointerdown', function (e) { startDrag(e, li, grip); });
    var who = el('button', 'who'); who.type = 'button';
    who.appendChild(el('span', 'nm')); who.appendChild(el('span', 'sub'));
    who.addEventListener('click', function () { if (openKey === it.key) closeOpen(); else open(it.key); });
    bar.appendChild(grip); bar.appendChild(who);
    if (it.head) {
      var add = el('button', 'addin', '+ Add gift'); add.type = 'button';
      add.setAttribute('aria-label', 'Add a gift under this heading');
      add.addEventListener('click', function () { addGiftUnder(it.key); });
      bar.appendChild(add);
    }
    var up = el('button', 'arrow up'), down = el('button', 'arrow down');
    up.type = down.type = 'button';
    up.setAttribute('aria-label', 'Move up'); down.setAttribute('aria-label', 'Move down');
    up.appendChild(el('i')); down.appendChild(el('i'));
    up.addEventListener('click', function () { move(it.key, -1); });
    down.addEventListener('click', function () { move(it.key, 1); });
    bar.appendChild(up); bar.appendChild(down);
    li.appendChild(bar);
    return li;
  }
  function paintArrows() {                     // the first row cannot go up, the last cannot go down
    var n = listEl.children.length;
    [].forEach.call(listEl.children, function (li, i) {
      li.querySelector('.arrow.up').disabled = i === 0;
      li.querySelector('.arrow.down').disabled = i === n - 1;
    });
  }
  function render() {
    var frag = document.createDocumentFragment();
    items.forEach(function (it) { frag.appendChild(makeRow(it)); });
    listEl.textContent = ''; listEl.appendChild(frag);
    items.forEach(paintBar); paintArrows();
    if (openKey !== null && byKey(openKey)) { var k = openKey; openKey = null; open(k, true); }
  }

  // ---- the editor inside a row
  function tidyLink(v) {
    v = String(v || '').trim();
    if (!v) return '';
    if (/^http:\/\//i.test(v)) v = 'https://' + v.slice(7);
    else if (!/^https:\/\//i.test(v) && /^[^\s\/]+\.[^\s]+$/.test(v)) v = 'https://' + v;
    else if (/^https:\/\//i.test(v)) v = 'https://' + v.slice(8);
    return v;
  }
  function closeOpen() {
    if (openKey === null) return;
    var it = byKey(openKey), li = rowOf(openKey); openKey = null; stepKind = '';
    if (li) { var ed = li.querySelector('.editor'); if (ed) li.removeChild(ed); li.classList.remove('is-open'); }
    if (it && !it.name.replace(/\s+/g, ' ').trim()) { remove(it.key, true); return; }      // an unnamed new row just goes
    if (it) paintBar(it);
  }
  function open(key, quiet) {
    closeOpen();
    var it = byKey(key), li = rowOf(key); if (!it || !li) return;
    openKey = key; li.classList.add('is-open');
    var ed = el('div', 'editor');

    var f1 = el('div', 'field'), l1 = el('label', null, it.head ? 'Heading' : 'Gift name'), i1 = el('input');
    i1.type = 'text'; i1.maxLength = 80; i1.value = it.name; i1.id = 'nm-' + key; l1.htmlFor = i1.id;
    i1.setAttribute('autocapitalize', 'sentences'); i1.setAttribute('enterkeyhint', 'done'); i1.autocomplete = 'off';
    i1.addEventListener('input', function () { it.name = i1.value; paintBar(it); changed('name' + key); });
    i1.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); closeOpen(); } });
    f1.appendChild(l1); f1.appendChild(i1); ed.appendChild(f1);

    if (!it.head) {
      var f2 = el('div', 'field'), l2 = el('label', null, 'Web link (optional)'), i2 = el('input'), note = el('p', 'note');
      i2.type = 'url'; i2.inputMode = 'url'; i2.maxLength = 600; i2.value = it.link; i2.id = 'lk-' + key; l2.htmlFor = i2.id;
      i2.placeholder = 'Paste the product page link here'; i2.autocomplete = 'off'; i2.spellcheck = false;
      i2.setAttribute('autocapitalize', 'off'); i2.setAttribute('autocorrect', 'off');
      var openA = el('a', 'btn', 'Open link'); openA.target = '_blank'; openA.rel = 'noopener noreferrer';
      var clearB = el('button', 'btn', 'Clear link'); clearB.type = 'button';
      var showLink = function () {
        var raw = i2.value.trim(), v = tidyLink(raw), good = LINK_OK.test(v);
        if (!raw) { note.textContent = 'With a link, guests see "See the one we have in mind" under this gift.'; note.className = 'note'; }
        else if (good) { note.textContent = 'Guests will see "See the one we have in mind", opening ' + hostOf(v) + '.'; note.className = 'note'; }
        else { note.textContent = 'That is not a web link yet. It should start with https://'; note.className = 'note is-bad'; }
        var next = good ? v : '';
        openA.hidden = !good; if (good) openA.href = v;
        clearB.hidden = !raw;
        if (next !== it.link) { it.link = next; paintBar(it); changed('link' + key); }
      };
      i2.addEventListener('input', showLink);
      i2.addEventListener('blur', function () { var v = tidyLink(i2.value); if (LINK_OK.test(v)) i2.value = v; });
      clearB.addEventListener('click', function () { i2.value = ''; showLink(); i2.focus(); });
      var la = el('div', 'acts');
      la.appendChild(openA); la.appendChild(clearB);
      f2.appendChild(l2); f2.appendChild(i2); f2.appendChild(note); f2.appendChild(la); ed.appendChild(f2);
      showLink();
    }

    var foot = el('div', 'foot'), del = el('button', 'btn delete', 'Delete'), done = el('button', 'btn save', 'Save');
    del.type = done.type = 'button';
    done.addEventListener('click', function () { closeOpen(); flush(); });
    del.addEventListener('click', function () {
      if (!it.taken) { remove(key); return; }
      var c = el('div', 'confirm'); c.appendChild(el('span', null, 'A guest has already chosen this gift. Delete it anyway?'));
      var ca = el('div', 'foot'), yes = el('button', 'btn delete', 'Yes, delete'), no = el('button', 'btn', 'Keep it');
      yes.type = no.type = 'button';
      yes.addEventListener('click', function () { remove(key); });
      no.addEventListener('click', function () { ed.removeChild(c); foot.hidden = false; });
      ca.appendChild(yes); ca.appendChild(no); c.appendChild(ca);
      foot.hidden = true; ed.appendChild(c);
    });
    foot.appendChild(del); foot.appendChild(done);
    ed.appendChild(foot);
    li.appendChild(ed);
    if (!quiet) {
      if (!it.name) i1.focus();
      li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  // ---- changing the list
  function move(key, by) {
    var i = items.indexOf(byKey(key)), j = i + by;
    if (i < 0 || j < 0 || j >= items.length) return;
    var it = items.splice(i, 1)[0]; items.splice(j, 0, it);
    var li = rowOf(key), other = li && (by < 0 ? li.previousElementSibling : li.nextElementSibling);
    if (li && other) { if (by < 0) listEl.insertBefore(li, other); else listEl.insertBefore(other, li); }
    paintArrows(); changed();
    if (li) li.scrollIntoView({ block: 'nearest' });
  }
  function remove(key, silent) {
    var it = byKey(key), i = items.indexOf(it); if (i < 0) return;
    if (openKey === key) openKey = null;
    items.splice(i, 1); render();
    if (silent) return;
    changed(); flush();
    toast('Deleted ' + (it.name.trim() || 'it') + '.', function () { items.splice(Math.min(i, items.length), 0, it); render(); changed(); flush(); });
  }
  function addAt(index, head) {
    closeOpen();
    var it = { key: ++uid, head: head, id: '', name: '', link: '', taken: false };
    items.splice(index, 0, it); render(); open(it.key);
  }
  function addGiftUnder(headKey) {
    var i = items.indexOf(byKey(headKey)) + 1;
    while (i < items.length && !items[i].head) i++;
    addAt(i, false);
  }
  $('add-gift').addEventListener('click', function () { addAt(items.length, false); });
  $('add-head').addEventListener('click', function () { addAt(items.length, true); });

  function toast(text, undo) {
    clearTimeout(toastTimer);
    toastText.textContent = text; undoFn = undo || null; toastUndo.hidden = !undo; toastEl.hidden = false;
    toastTimer = setTimeout(function () { toastEl.hidden = true; undoFn = null; }, undo ? 8000 : 6000);
  }
  toastUndo.addEventListener('click', function () { var f = undoFn; undoFn = null; toastEl.hidden = true; if (f) f(); });

  // ---- Undo and Redo: the history is kept with the list in the Sheet, so it is the same on any phone
  function travel(dir) {
    if (histBusy || !ready) return;
    closeOpen();
    histBusy = true; hist(); toastEl.hidden = true; undoFn = null;
    afterSaved(function () {
      status(dir === 'undo' ? 'Undoing...' : 'Redoing...', 'busy');
      call('reg.admin.' + dir).then(function (j) {
        histBusy = false;
        if (j && j.result === 'ok') {
          var y = window.pageYOffset; adopt(j); openKey = null; render(); window.scrollTo(0, y);
          status('All changes saved');
        } else if (j && j.message === 'not allowed') gate('This is not the private editing link.');
        else { status('That did not work. Please try again.', 'bad'); hist(); }
      }, function () { histBusy = false; status('That did not work. Check your connection.', 'bad'); hist(); });
    });
  }
  undoBtn.addEventListener('click', function () { travel('undo'); });
  redoBtn.addEventListener('click', function () { travel('redo'); });

  // ---- dragging a row by its handle
  function startDrag(e, li, grip) {
    if (e.button != null && e.button !== 0) return;
    e.preventDefault();
    closeOpen();
    if (!document.body.contains(li)) return;
    var startY = e.clientY, lastY = e.clientY, raf = 0, live = true, id = e.pointerId;
    dragging = true;
    try { grip.setPointerCapture(id); } catch (x) {}
    li.classList.add('is-dragging'); document.body.classList.add('is-dragging');
    function apply() { li.style.transform = 'translateY(' + (lastY - startY) + 'px)'; }
    function shift(fn) {                       // move the row in the page, keep it under the finger
      var t = lastY - startY, before = li.getBoundingClientRect().top - t;
      fn();
      startY += (li.getBoundingClientRect().top - t) - before;
      apply();
    }
    function place() {
      for (var guard = 0; guard < 60; guard++) {
        var r = li.getBoundingClientRect(), c = r.top + r.height / 2;
        var prev = li.previousElementSibling, next = li.nextElementSibling, pr, nr;
        if (prev && (pr = prev.getBoundingClientRect()) && c < pr.top + pr.height / 2) { shift(function () { listEl.insertBefore(li, prev); }); continue; }
        if (next && (nr = next.getBoundingClientRect()) && c > nr.top + nr.height / 2) { shift(function () { listEl.insertBefore(next, li); }); continue; }
        break;
      }
    }
    function tick() {
      if (!live) return;
      var h = window.innerHeight, edge = 76, step = 0;
      if (lastY < edge) step = -Math.ceil((edge - lastY) / 5);
      else if (lastY > h - edge) step = Math.ceil((lastY - (h - edge)) / 5);
      if (step) {
        var y0 = window.pageYOffset; window.scrollBy(0, step);
        var moved = window.pageYOffset - y0;
        if (moved) { startY -= moved; apply(); place(); }
      }
      raf = requestAnimationFrame(tick);
    }
    function onMove(ev) { if (ev.pointerId !== id) return; lastY = ev.clientY; apply(); place(); }
    function onUp(ev) {
      if (ev.pointerId !== id) return;
      live = false; dragging = false; cancelAnimationFrame(raf);
      grip.removeEventListener('pointermove', onMove); grip.removeEventListener('pointerup', onUp); grip.removeEventListener('pointercancel', onUp);
      try { grip.releasePointerCapture(id); } catch (x) {}
      li.style.transform = ''; li.classList.remove('is-dragging'); document.body.classList.remove('is-dragging');
      var order = [].map.call(listEl.children, function (n) { return Number(n.getAttribute('data-key')); });
      var was = items.map(function (x) { return x.key; }).join(',');
      items = order.map(byKey).filter(Boolean);
      paintArrows();
      if (items.map(function (x) { return x.key; }).join(',') !== was) { changed(); flush(); }
    }
    grip.addEventListener('pointermove', onMove); grip.addEventListener('pointerup', onUp); grip.addEventListener('pointercancel', onUp);
    raf = requestAnimationFrame(tick);
  }

  // ---- start
  if (!/^[a-f0-9]{32,64}$/.test(token)) { gate('Please open this page from your private editing link.'); return; }
  call('reg.admin.list').then(function (j) {
    if (j && j.result === 'ok') { adopt(j); gateEl.hidden = true; appEl.hidden = false; render(); ready = true; hist(); status('All changes saved'); }
    else if (j && j.message === 'not allowed') gate('This is not the private editing link.');
    else gate('The list is busy right now. Please try again in a few minutes.');
  }).catch(function () { gate('The list did not load. Please check your connection and reload.'); });
})();
