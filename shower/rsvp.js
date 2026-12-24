/* Bridal shower RSVP: one button, a small card with name + phone or email,
   replies go to the Google Form "Bridal shower RSVPs" in Basil's Drive (not the wedding RSVP sheet). */
(function () {
  var FORM = 'https://docs.google.com/forms/d/e/1FAIpQLSdRBm2g8GO0YCD4QuZJr02l7B6afLxXoUWcZBv2L0dXZz7RKA/formResponse';
  var KEY = 'bh.shower.rsvp';
  var btn = document.getElementById('rsvp-open'), dlg = document.getElementById('rsvp'), form = document.getElementById('rsvp-form');
  if (!btn || !dlg || !form) return;
  var send = form.querySelector('button[type=submit]'), err = form.querySelector('.rsvp-err'), done = dlg.querySelector('.rsvp-done');
  var label = btn.querySelector('span');

  function mark() { btn.classList.add('is-done'); label.textContent = 'RSVP received'; }
  try { if (localStorage.getItem(KEY) === '1') mark(); } catch (e) {}

  function open() {
    dlg.classList.remove('sent'); form.classList.remove('show-err');
    send.disabled = false; send.textContent = 'Send';
    if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', '');
  }
  function close() { if (dlg.close) dlg.close(); else dlg.removeAttribute('open'); }

  btn.addEventListener('click', open);
  Array.prototype.forEach.call(dlg.querySelectorAll('[data-rsvp-close]'), function (b) { b.addEventListener('click', close); });
  dlg.addEventListener('click', function (e) { if (e.target === dlg) close(); });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var name = form.elements.name.value.trim(), contact = form.elements.contact.value.trim();
    if (!name || !contact) {
      err.textContent = 'Please add your name and a phone number or email.';
      form.classList.add('show-err'); return;
    }
    form.classList.remove('show-err');
    var body = new URLSearchParams();
    body.append('entry.1714982836', name.slice(0, 200));
    body.append('entry.712814609', contact.slice(0, 200));
    send.disabled = true; send.textContent = 'Sending...';
    fetch(FORM, { method: 'POST', mode: 'no-cors', body: body }).then(function () {
      dlg.classList.add('sent'); mark(); form.reset();
      try { localStorage.setItem(KEY, '1'); } catch (e) {}
      if (done) done.focus();
    }, function () {
      send.disabled = false; send.textContent = 'Send';
      err.textContent = 'That did not send. Please check your connection and try again.';
      form.classList.add('show-err');
    });
  });
})();
