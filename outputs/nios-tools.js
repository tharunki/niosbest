// The subject checker, marks calculator and study planner. The rules live in nios-data.js.
// Nothing here is sent to the academy: the study plan is saved on this device only.
(() => {
  const { subjects, checkSubjects, subjectResult, theoryNeeded, examSessions, studyPlan } = window.niosData;
  const output = document.getElementById('plan'), tool = document.querySelector('[data-tool]'), form = tool.querySelector('form'), kind = tool.dataset.tool;
  const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
  const say = date => new Date(date + 'T12:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const level = () => form.elements.level.value, picked = () => [...form.querySelectorAll('.chips input:checked')].map(input => Number(input.value));
  const groupNames = { A: 'Languages: choose one or two', B: 'Other subjects', C: 'Group C: choose one at most', D: 'Group D: choose one at most', E: 'Group E: choose one at most', F: 'Group F: choose one at most' };
  const link = codes => `/nios-study-planner#${level()}:${codes.join(',')}`;
  function drawChips(box, chosen = []) {
    box.innerHTML = Object.keys(groupNames).map(group => { const items = subjects[level()].filter(item => item.group === group); return items.length ? `<fieldset><legend>${groupNames[group]}</legend><div class="chips">${items.map(item => `<label><input type="checkbox" value="${item.code}" ${chosen.includes(item.code) ? 'checked' : ''}><span>${item.name} <small>${item.code}</small></span></label>`).join('')}</div></fieldset>` : ''; }).join('');
  }

  if (kind === 'subjects') {
    const box = document.getElementById('subjectChoices');
    form.addEventListener('submit', event => event.preventDefault());
    form.addEventListener('change', event => {
      if (event.target.name === 'level') drawChips(box);
      const codes = picked(); if (!codes.length) { output.innerHTML = ''; return; }
      const result = checkSubjects(level(), codes);
      output.innerHTML = `<h2>${result.ok ? 'These subjects fit the certificate rules' : 'Not complete yet'}</h2><p>${result.chosen.map(item => `${item.name} (${item.code})`).join(', ')}</p><ul>${[...result.problems.map(text => `<li><strong>${text}</strong></li>`), ...result.notes.map(text => `<li>${text}</li>`)].join('')}</ul>${result.ok ? `<p>Check separately that they meet the entry rules of the course or exam you want next.</p><div class="hero-actions"><a class="primary" href="${link(codes)}">Plan my study time</a><a class="secondary" href="/contact#form">Ask the academy</a></div>` : ''}`;
    });
    const filter = document.getElementById('subjectFilter'), none = document.getElementById('noSubject');
    filter.addEventListener('input', () => {
      const words = filter.value.trim().toLowerCase(); let shown = 0;
      document.querySelectorAll('[data-subject-table] tbody tr').forEach(row => { row.hidden = !row.textContent.toLowerCase().includes(words); shown += !row.hidden; });
      none.hidden = shown > 0;
    });
  }

  if (kind === 'marks') {
    const select = form.elements.subject, fields = document.getElementById('marksFields'), lab = document.getElementById('practicalField'), skip = form.elements.noTma;
    const subject = () => subjects[level()].find(item => item.code === Number(select.value));
    const update = () => {
      const item = subject(); fields.hidden = !item; if (!item) return;
      form.elements.theory.max = item.theory; document.getElementById('theoryMax').textContent = item.theory;
      lab.hidden = !item.practical; form.elements.practical.required = Boolean(item.practical); form.elements.practical.max = item.practical || 100; document.getElementById('practicalMax').textContent = item.practical;
      form.elements.tma.disabled = skip.checked; form.elements.tma.required = !skip.checked;
    };
    form.addEventListener('change', event => {
      if (event.target.name === 'level') { select.disabled = false; select.innerHTML = '<option value="">Choose a subject</option>' + subjects[level()].filter(item => item.theory !== null).sort((a, b) => a.name.localeCompare(b.name)).map(item => `<option value="${item.code}">${item.name} (${item.code})</option>`).join(''); }
      if (event.target.name === 'level' || event.target.name === 'subject') { output.innerHTML = ''; form.elements.theory.value = form.elements.practical.value = ''; }
      update();
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      const item = subject(), tma = skip.checked ? null : Number(form.elements.tma.value), practical = item.practical ? Number(form.elements.practical.value) : 0, blank = form.elements.theory.value === '', need = theoryNeeded(level(), item, { tma, practical });
      const needed = need === null ? 'With this practical mark, theory alone cannot take you to a pass. You would need to retake the practical.' : `To pass with these marks, you need at least <strong>${need} out of ${item.theory}</strong> in the theory paper.`;
      if (blank) output.innerHTML = `<h2>${item.name} (${item.code})</h2><p>${needed}</p>`;
      else {
        const result = subjectResult(level(), item, { tma, theory: Number(form.elements.theory.value), practical });
        output.innerHTML = `<h2>${result.pass ? 'Pass' : 'Not a pass yet'}: ${result.total} out of 100</h2>${result.reasons.length ? `<ul>${result.reasons.map(text => `<li>${text}</li>`).join('')}</ul>` : ''}<p>${needed}</p>`;
      }
      output.insertAdjacentHTML('beforeend', '<p>This is an estimate. NIOS decides the final marks and how it rounds them.</p>'); output.focus();
    });
  }

  if (kind === 'study') {
    const box = document.getElementById('subjectChoices'), strengths = document.getElementById('strengths'), key = 'niosStudyPlan', sessions = examSessions(today);
    const store = { get() { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } }, set(value) { try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; } }, clear() { try { localStorage.removeItem(key); } catch { /* Storage is optional. */ } } };
    form.elements.session.innerHTML = sessions.map((item, index) => `<option value="${index}">${item.name}</option>`).join('');
    const drawStrengths = () => {
      const kept = Object.fromEntries([...strengths.querySelectorAll('select')].map(select => [select.name, select.value]));
      strengths.innerHTML = picked().map(code => { const item = subjects[level()].find(entry => entry.code === code), value = kept['s' + code] || 'fair'; return `<label for="s${code}">${item.name}<select id="s${code}" name="s${code}">${[['weak', 'I find it hard'], ['fair', 'I am getting there'], ['strong', 'I am confident']].map(([id, text]) => `<option value="${id}" ${id === value ? 'selected' : ''}>${text}</option>`).join('')}</select></label>`; }).join('');
      document.getElementById('strengthBlock').hidden = !strengths.children.length;
    };
    form.addEventListener('change', event => { if (event.target.name === 'level') drawChips(box); if (event.target.name === 'level' || event.target.type === 'checkbox') drawStrengths(); });
    const phases = { learn: 'Learn', papers: 'Past papers', revise: 'Revise' };
    const task = (week, plan) => {
      if (week.phase === 'learn') return `Reach about ${Math.round(week.share[1] * 100)}% of each book. Write short notes and answer the questions at the end of each lesson.`;
      if (week.phase === 'papers') return `Write one past paper per subject against the clock, mark it, and list what you missed.${plan.time.some(item => item.practical) ? ' Finish your practical files.' : ''}`;
      return 'Go back over your list of mistakes and your short notes. Check your hall ticket details.';
    };
    function calendar(saved) {
      const { plan, session } = saved, stamp = date => date.replaceAll('-', ''), next = date => new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10);
      const starts = Object.keys(phases).map(phase => [plan.weeks.find(week => week.phase === phase)?.from, `NIOS study: ${phases[phase].toLowerCase()}`]).filter(([date]) => date);
      const events = [...starts, ...(plan.tmaLate ? [] : [[session.tmaDue, 'Last date to upload NIOS TMAs (confirm on nios.ac.in)']])];
      return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//NIOS Best Academy//Study planner//EN', ...events.flatMap(([date, title], index) => ['BEGIN:VEVENT', `UID:${stamp(date)}-${index}@niosbest.in`, `DTSTAMP:${stamp(today)}T000000Z`, `DTSTART;VALUE=DATE:${stamp(date)}`, `DTEND;VALUE=DATE:${stamp(next(date))}`, `SUMMARY:${title}`, 'END:VEVENT']), 'END:VCALENDAR', ''].join('\r\n');
    }
    function draw(saved) {
      const { plan, session } = saved, done = plan.weeks.filter(week => saved.done.includes(week.number)).length;
      output.innerHTML = `<h2>${plan.weeks.length} weeks to ${session.name}</h2><p>This plan aims for ${say(session.start)}, the earliest the exams could start. NIOS publishes the exact timetable later.</p>
        <p class="notice">${plan.tmaLate ? `The TMA date for this exam, ${say(session.tmaDue)}, had passed when you made this plan. NIOS lists a late fee of ₹1,500 a subject, so check your dashboard.` : `If you are in Stream 1, upload your TMAs by <strong>${say(session.tmaDue)}</strong>.`}</p>
        <h3>Hours each week</h3><ul>${plan.time.map(item => `<li>${item.name}: ${item.hours} hour${item.hours === 1 ? '' : 's'}</li>`).join('')}</ul>
        <h3>Week by week</h3><p role="status" id="planDone">${done} of ${plan.weeks.length} weeks done</p>
        <div class="weeks">${plan.weeks.map(week => `<label class="pick"><input type="checkbox" value="${week.number}" ${saved.done.includes(week.number) ? 'checked' : ''}><span><strong>Week ${week.number}: ${phases[week.phase]}</strong> <small>${say(week.from)} to ${say(week.to)}</small><br>${task(week, plan)}${week.tmaDue ? ' <strong>TMAs are due this week.</strong>' : ''}</span></label>`).join('')}</div>
        <div class="hero-actions"><button class="primary" type="button" data-print>Print or save</button><button class="secondary" type="button" data-calendar>Add dates to my calendar</button><button class="secondary" type="button" data-new>Delete this plan</button></div>`;
    }
    form.addEventListener('submit', event => {
      event.preventDefault(); const codes = picked();
      if (!codes.length || codes.length > 7) { output.innerHTML = '<p class="notice">Choose between one and seven subjects.</p>'; return output.focus(); }
      const session = sessions[form.elements.session.value], plan = studyPlan({ today, session, hours: Number(form.elements.hours.value), subjects: codes.map(code => { const item = subjects[level()].find(entry => entry.code === code); return { code, name: item.name, practical: item.hasPractical, level: form.elements['s' + code].value }; }) });
      const saved = { session, plan, done: [] }; draw(saved); if (!store.set(saved)) output.insertAdjacentHTML('beforeend', '<p class="notice">This browser did not let us save the plan. Print it to keep it.</p>'); output.focus();
    });
    output.addEventListener('change', event => { const saved = store.get(); if (!saved) return; saved.done = [...output.querySelectorAll('.weeks input:checked')].map(input => Number(input.value)); store.set(saved); document.getElementById('planDone').textContent = `${saved.done.length} of ${saved.plan.weeks.length} weeks done`; });
    let asked = false;
    output.addEventListener('click', event => {
      if (event.target.matches('[data-print]')) print();
      if (event.target.matches('[data-calendar]')) { const saved = store.get(); if (!saved) return; const file = document.createElement('a'); file.href = URL.createObjectURL(new Blob([calendar(saved)], { type: 'text/calendar' })); file.download = 'nios-study-dates.ics'; file.click(); setTimeout(() => URL.revokeObjectURL(file.href), 5000); }
      if (event.target.matches('[data-new]')) { if (!asked) { asked = true; event.target.textContent = 'Tap again to delete'; return; } asked = false; store.clear(); output.innerHTML = ''; form.elements.level[0].focus(); }
    });
    const saved = store.get(); if (saved?.plan?.weeks && saved.session && Array.isArray(saved.done)) { try { draw(saved); } catch { store.clear(); output.innerHTML = ''; } }
    const [start, codes] = location.hash.slice(1).split(':');
    if (codes && subjects[start]) { form.elements.level.value = start; drawChips(box, codes.split(',').map(Number)); drawStrengths(); }
  }
})();
