// Practice tests and spaced revision. Answers in progress are kept on this device
// until they are marked, so a dropped connection does not lose them.
(() => {
  const work = document.getElementById('work'), esc = value => String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));
  const draft = { key: id => 'niosPractice:' + id, get(id) { try { return JSON.parse(localStorage.getItem(this.key(id))) } catch { return null } }, set(id, value) { try { localStorage.setItem(this.key(id), JSON.stringify(value)) } catch { /* Storage is optional. */ } }, clear(id) { try { localStorage.removeItem(this.key(id)) } catch { /* Storage is optional. */ } } };
  async function api(path, options) {
    let response; try { response = await fetch(path, options && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(options) }); } catch { throw new Error('You seem to be offline. Your answers are safe on this device. Try again when you are connected.'); }
    const data = await response.json().catch(() => ({})); if (!response.ok) throw new Error(data.error || 'Something went wrong. Please try again.'); return data;
  }
  const show = html => { work.innerHTML = html; work.focus({ preventScroll: true }); scrollTo({ top: 0 }); };
  const choices = (options, picked) => options.map((option, index) => `<label class="choice"><input type="radio" name="answer" value="${index}" ${picked === index ? 'checked' : ''}><span>${esc(option)}</span></label>`).join('');
  const marked = (options, picked, answer) => options.map((option, index) => `<div class="choice ${index === answer ? 'right' : index === picked ? 'wrong' : ''}"><span>${esc(option)}</span>${index === answer ? '<small>Correct</small>' : index === picked ? '<small>Your answer</small>' : ''}</div>`).join('');
  const fail = error => { let note = work.querySelector('[data-error]'); if (!note) { note = document.createElement('p'); note.dataset.error = ''; note.setAttribute('role', 'alert'); note.style.color = 'var(--red)'; work.append(note); } note.textContent = error.message; };

  // A timed test keeps its finishing time on this device, so closing the page does not stop the clock.
  let ticking; const clock = { get: id => Number(draft.get('end:' + id)) || 0, start(test) { const end = Date.now() + test.minutes * 60_000; draft.set('end:' + test.id, end); return end; } };
  const finished = id => { clearInterval(ticking); draft.clear(id); draft.clear('end:' + id); };
  let subject = '';
  async function home() {
    clearInterval(ticking);
    try {
      const { due, tests } = await api('/api/practice-tests');
      const names = [...new Set(tests.map(test => test.subject))].sort(); if (!names.includes(subject)) subject = '';
      show((due ? `<section class="card due"><h2>${due} question${due === 1 ? '' : 's'} to revise today</h2><p>These are ones you missed before. Get each right three times, spaced out, and it leaves the list.</p><button class="button" data-revise>Start revision</button></section>` : '') + (names.length > 1 ? `<label class="card" style="display:flex;gap:12px;align-items:center"><span>Subject</span><select data-subject style="flex:1;min-width:0;min-height:46px;border-radius:11px;padding:8px 12px;background:#1b1a4b;color:#fff;border:1px solid var(--line);font:inherit"><option value="">All subjects</option>${names.map(name => `<option ${name === subject ? 'selected' : ''}>${esc(name)}</option>`).join('')}</select></label>` : '') + (tests.filter(test => !subject || test.subject === subject).map(test => { const saved = draft.get(test.id); return `<section class="card"><h2>${esc(test.title)}</h2><p>${esc(test.subject)}${test.chapter ? ` · ${esc(test.chapter)}` : ''} · ${test.questions.length} question${test.questions.length === 1 ? '' : 's'}${test.minutes ? ` · ${test.minutes} minutes` : ''}${test.attempts ? ` · Best score ${test.best} of ${test.questions.length}` : ''}</p><button class="button" data-start="${esc(test.id)}">${saved?.length === test.questions.length || clock.get(test.id) ? 'Continue' : test.attempts ? 'Try again' : 'Start test'}</button></section>`; }).join('') || '<section class="card"><h2>No practice tests yet</h2><p>Your teachers have not published one for your subjects. Check back soon.</p></section>'));
      work.querySelector('[data-subject]')?.addEventListener('change', event => { subject = event.target.value; home(); });
      work.querySelector('[data-revise]')?.addEventListener('click', revise);
      work.querySelectorAll('[data-start]').forEach(button => button.addEventListener('click', () => take(tests.find(test => test.id === button.dataset.start))));
    } catch (error) { show(`<section class="card"><p role="alert">${esc(error.message)}</p><button class="button" data-retry>Try again</button></section>`); work.querySelector('[data-retry]').addEventListener('click', home); }
  }
  function take(test) {
    const total = test.questions.length, saved = draft.get(test.id), answers = saved?.length === total ? saved : Array(total).fill(null);
    let at = Math.max(0, answers.indexOf(null)), sending = false;
    const end = test.minutes ? clock.get(test.id) || clock.start(test) : 0;
    const finish = async button => {
      if (sending) return; sending = true; if (button) button.disabled = true;
      try { const result = await api(`/api/practice-tests/${encodeURIComponent(test.id)}/attempts`, { answers }); finished(test.id); review(test, answers, result); }
      catch (error) {
        sending = false; if (button) button.disabled = false; clearInterval(ticking); fail(error);
        if (end && Date.now() >= end && !work.querySelector('[data-resend]')) { const again = document.createElement('button'); again.className = 'button'; again.dataset.resend = ''; again.textContent = 'Send my answers again'; again.addEventListener('click', () => finish(again)); work.append(again); }
      }
    };
    const tick = () => {
      const left = Math.max(0, Math.ceil((end - Date.now()) / 1000)), box = work.querySelector('[data-clock]'), soon = work.querySelector('[data-soon]');
      if (box) box.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} left`;
      if (soon && left <= 60 && left) soon.textContent = 'Less than one minute left.';
      if (!left) { clearInterval(ticking); work.querySelectorAll('input,button:not([data-finish])').forEach(item => { item.disabled = true; }); if (soon) soon.textContent = 'Time is up. Marking your answers.'; finish(); }
    };
    const draw = () => {
      const question = test.questions[at], left = answers.filter(item => item === null).length;
      show(`<section class="card"><p>${esc(test.title)} · Question ${at + 1} of ${total}${end ? ' · <b data-clock></b>' : ''}</p>${end ? '<p data-soon role="status"></p>' : ''}<div class="bar"><i style="width:${(at + 1) / total * 100}%"></i></div><fieldset><legend>${esc(question.question)}</legend>${choices(question.options, answers[at])}</fieldset><div class="row">${at ? '<button class="button plain" data-back>Back</button>' : ''}${at < total - 1 ? '<button class="button" data-next>Next</button>' : `<button class="button" data-finish>Finish and mark</button>`}<button class="button plain" data-leave>${end ? 'Leave (the clock keeps running)' : 'Save and leave'}</button></div>${at === total - 1 && left ? `<p style="margin-top:14px" data-left>${left} question${left === 1 ? ' is' : 's are'} unanswered and will be marked wrong.</p>` : ''}</section>`);
      work.querySelectorAll('input').forEach(input => input.addEventListener('change', () => { answers[at] = Number(input.value); draft.set(test.id, answers); const count = answers.filter(item => item === null).length, note = work.querySelector('[data-left]'); if (note) note.textContent = count ? `${count} question${count === 1 ? ' is' : 's are'} unanswered and will be marked wrong.` : ''; }));
      work.querySelector('[data-back]')?.addEventListener('click', () => { at -= 1; draw(); });
      work.querySelector('[data-next]')?.addEventListener('click', () => { at += 1; draw(); });
      work.querySelector('[data-leave]').addEventListener('click', home);
      work.querySelector('[data-finish]')?.addEventListener('click', event => finish(event.target));
      if (end) tick();
    };
    clearInterval(ticking); draw(); if (end && Date.now() < end) ticking = setInterval(tick, 1000);
  }
  function review(test, answers, result) {
    show(`<section class="card"><h2>You got ${result.score} of ${result.total}</h2><p>${result.score === result.total ? 'Every answer was right.' : 'The questions you missed will come back for revision tomorrow.'}</p><button class="button" data-home>Back to all tests</button></section>${test.questions.map((question, index) => `<section class="card"><p>Question ${index + 1}</p><h2>${esc(question.question)}</h2>${marked(question.options, answers[index], result.answers[index].answer)}${answers[index] === null ? '<p style="margin-top:12px">You did not answer this one.</p>' : ''}${result.answers[index].explanation ? `<div class="why">${esc(result.answers[index].explanation)}</div>` : ''}</section>`).join('')}`);
    work.querySelector('[data-home]').addEventListener('click', home);
  }
  async function revise() {
    let items; try { items = await api('/api/practice-tests/revision'); } catch (error) { return fail(error); }
    let at = 0; const draw = () => {
      if (at >= items.length) return home();
      const item = items[at];
      show(`<section class="card"><p>Revision · ${esc(item.subject)} · ${at + 1} of ${items.length}</p><form><fieldset><legend>${esc(item.text)}</legend>${choices(item.options, null).replaceAll('type="radio"', 'type="radio" required')}</fieldset><div class="row"><button class="button">Check answer</button><button class="button plain" type="button" data-leave>Stop for now</button></div></form></section>`);
      work.querySelector('[data-leave]').addEventListener('click', home);
      work.querySelector('form').addEventListener('submit', async event => {
        event.preventDefault(); const picked = Number(new FormData(event.target).get('answer')), button = event.submitter; if (button) button.disabled = true;
        try {
          const result = await api('/api/practice-tests/revision', { testId: item.testId, question: item.question, answer: picked });
          show(`<section class="card"><h2>${result.right ? 'Correct' : 'Not yet'}</h2><p>${result.nextOn ? `You will see this again on ${new Date(result.nextOn + 'T12:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'long' })}.` : 'You know this one. It has left your revision list.'}</p><h2>${esc(item.text)}</h2>${marked(item.options, picked, result.answer)}${result.explanation ? `<div class="why">${esc(result.explanation)}</div>` : ''}<div class="row"><button class="button" data-next>${at < items.length - 1 ? 'Next question' : 'Finish'}</button></div></section>`);
          work.querySelector('[data-next]').addEventListener('click', () => { at += 1; draw(); });
        } catch (error) { if (button) button.disabled = false; fail(error); }
      });
    }; draw();
  }
  document.getElementById('signoutButton').addEventListener('click', async () => { try { await fetch('/api/auth/logout', { method: 'POST' }); } finally { try { sessionStorage.removeItem('niosSession'); Object.keys(localStorage).filter(key => key.startsWith('niosPractice:')).forEach(key => localStorage.removeItem(key)); } catch { /* Storage is optional. */ } location.href = '/'; } });
  home();
})();
