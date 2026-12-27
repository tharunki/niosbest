// NIOS admission planner. Rules: NIOS Academic Prospectus 2026-27, chapters 2 and 4.
(root => {
  const fees = { 10: { male: 2340, female: 1890, exempt: 1560 }, 12: { male: 2600, female: 2150, exempt: 1690 } };
  const iso = (year, month, day) => `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

  // `today` is a yyyy-mm-dd date in India. Returns plain data, with no page changes.
  function planAdmission({ level, history, born, passed10, subjects, category }, today) {
    const [year, month] = today.split('-').map(Number), stamp = today.slice(5), age = level === '12' ? 15 : 14, count = Number(subjects);
    const block1 = stamp >= '03-16' && stamp <= '09-15', openYear = block1 || month >= 9 ? year : year - 1, examYear = openYear + 1;
    const close = block1 ? iso(year, 9, 15) : iso(examYear, 3, 15), freeUntil = block1 ? iso(year, 7, 31) : iso(examYear, 1, 31);
    const steps = block1 ? [[iso(year, 8, 15), 260], [iso(year, 8, 31), 520], [close, 910]] : [[iso(examYear, 2, 15), 260], [iso(examYear, 2, new Date(Date.UTC(examYear, 2, 0)).getUTCDate()), 520], [close, 910]];
    const lateFee = today <= freeUntil ? 0 : steps.find(([until]) => today <= until)?.[1] ?? 910;
    // Age is counted on 31 July for Block 1 and Streams 2 to 4, and on 31 January for Block 2.
    const ageOn = (date, needed) => born <= `${Number(date.slice(0, 4)) - needed}${date.slice(4)}`;
    const part = history === 'passed' || count <= 4, stream1Age = block1 ? iso(year, 7, 31) : iso(examYear, 1, 31), otherAge = iso(year, 7, 31);
    const routes = [], warnings = [];
    if (history !== 'passed') routes.push({ name: 'Stream 1', exam: `${block1 ? 'March–April' : 'September–October'} ${examYear}`, oldEnough: ageOn(stream1Age, age), ageDate: stream1Age, freeUntil, close, lateFee, fee: count >= 5 ? fees[level][category] + (count - 5) * 940 + lateFee : null, tma: true });
    if (history !== 'new') {
      const open = stamp >= '05-01' && stamp <= '06-30';
      routes.push({ name: level === '12' ? 'Stream 4 (On-Demand)' : 'Stream 3 (On-Demand)', exam: 'On-Demand exam dates through the year', oldEnough: ageOn(otherAge, age), ageDate: otherAge, tma: false });
      routes.push({ name: 'Stream 2', exam: open ? `September–October ${year}` : 'September–October', oldEnough: ageOn(otherAge, age), ageDate: otherAge, close: open ? iso(year, 6, 30) : null, waiting: !open, tma: false });
    }
    if (level === '12' && passed10) {
      const exam = history === 'passed' ? year : examYear;
      if (Number(passed10) + 2 > exam) warnings.push(`You need a two-year gap after Class 10 for the full certificate. Until ${Number(passed10) + 2} you can sit at most four subjects.`);
    }
    if (part && history !== 'failed') warnings.push('With four subjects or fewer you receive a marksheet for those subjects, not a full certificate.');
    return { routes, warnings, today };
  }
  if (typeof module === 'object') { module.exports = { planAdmission }; return; }
  root.planAdmission = planAdmission;

  const form = document.getElementById('planner'), output = document.getElementById('plan'), field = document.getElementById('passed10Field'), passed10 = document.getElementById('passed10');
  const say = date => new Date(date + 'T12:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }), rupees = value => '₹' + value.toLocaleString('en-IN');
  form.addEventListener('change', () => { const show = form.elements.level.value === '12'; field.hidden = !show; passed10.required = show; });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10), answers = Object.fromEntries(new FormData(form));
    if (answers.born >= today) { output.innerHTML = '<p class="notice">Check your date of birth. It should be in the past.</p>'; return output.focus(); }
    const plan = planAdmission(answers, today), days = date => Math.round((Date.parse(date) - Date.parse(today)) / 86_400_000);
    output.innerHTML = '<h2>Your plan</h2>' + plan.routes.map(route => `<article class="route"><h3>${route.name}</h3><ul>
      ${route.oldEnough ? '' : `<li><strong>Not yet: you are too young for this window.</strong> The minimum age is ${answers.level === '12' ? 15 : 14} on ${say(route.ageDate)}.</li>`}
      ${route.waiting ? '<li>Not open now. In 2026 it ran from 1 May to 30 June, so watch for the next official notice.</li>' : route.freeUntil ? (route.lateFee ? `<li>The late fee today is <strong>${rupees(route.lateFee)}</strong>. This window closes on ${say(route.close)}, in ${days(route.close)} days.</li>` : `<li>Apply by <strong>${say(route.freeUntil)}</strong> to avoid a late fee. That is ${days(route.freeUntil)} days away. The window closes on ${say(route.close)}.</li>`) : route.close ? `<li>Apply by ${say(route.close)}.</li>` : '<li>Admission is open all year.</li>'}
      <li>First exam: ${route.exam}.</li>
      ${route.fee ? `<li>Official NIOS admission fee: about <strong>${rupees(route.fee)}</strong>, plus ₹70 for the online payment. Exam and academy fees are separate.</li>` : ''}
      ${route.tma ? '<li>Submit one TMA in each subject before its exam. It carries 20% of the theory marks.</li>' : `<li>No TMA or contact classes on this route.${answers.history === 'passed' ? ' You can take up to four subjects.' : ''}</li>`}</ul></article>`).join('')
      + plan.warnings.map(text => `<p class="notice">${text}</p>`).join('')
      + '<h3>Get these ready</h3><ul>' + ['A recent photo and your signature', answers.level === '12' ? 'Class 10 certificate, which is also your proof of age' : 'Birth certificate, passport, Aadhaar card or transfer certificate as proof of age', ...(answers.level === '10' ? ['Class 8 pass certificate or a self-certificate'] : []), ...(answers.history === 'new' ? [] : ['Your board marksheet or hall ticket']), 'Your own mobile number and email address'].map(item => `<li>${item}</li>`).join('') + '</ul><div class="hero-actions"><button class="secondary" type="button" id="print">Print or save this plan</button><a class="primary" href="/contact#form">Ask the academy about it</a></div>';
    document.getElementById('print').addEventListener('click', () => print());
    output.focus();
  });
})(globalThis);
