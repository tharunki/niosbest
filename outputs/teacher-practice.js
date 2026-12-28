// Practice test editor and results for the teacher portal.
// Uses batches, api, esc, say, accessMessage and submitOnce from the page.
(() => {
  const list = document.getElementById('practiceQuestions'), results = document.getElementById('practiceList'), batchField = document.getElementById('practiceBatch'), subjectField = document.getElementById('practiceSubject');
  let made = 0;
  function addQuestion() {
    const id = ++made, box = document.createElement('fieldset');
    box.className = 'question';
    box.innerHTML = `<legend></legend><div class="field"><label for="q${id}">Question</label><textarea id="q${id}" data-part="question" maxlength="600" required></textarea></div>${[0, 1, 2, 3].map(index => `<div class="answer"><input type="radio" name="correct${id}" value="${index}" aria-label="Answer ${index + 1} is correct" ${index ? '' : 'checked'}><input type="text" data-part="option" maxlength="300" aria-label="Answer ${index + 1}" placeholder="Answer ${index + 1}${index > 1 ? ' (optional)' : ''}" ${index < 2 ? 'required' : ''}></div>`).join('')}<div class="field" style="margin-top:12px"><label for="e${id}">Explanation (optional)</label><textarea id="e${id}" data-part="explanation" maxlength="800"></textarea></div><button type="button" class="grade-submission" data-remove>Remove question</button>`;
    list.append(box); number(); return box;
  }
  function number() {
    [...list.children].forEach((box, index) => { box.querySelector('legend').textContent = `Question ${index + 1}`; box.querySelector('[data-remove]').hidden = list.children.length === 1; });
  }
  document.getElementById('addQuestion').addEventListener('click', () => addQuestion().querySelector('textarea').focus());
  list.addEventListener('click', event => { if (event.target.matches('[data-remove]')) { event.target.closest('fieldset').remove(); number(); } });
  window.practiceSubjects = () => { const batch = batches.find(item => item.id === batchField.value); subjectField.innerHTML = (batch?.subjects || []).map(item => `<option value="${esc(item.code)}">${esc(item.name)} (${esc(item.code)})</option>`).join(''); };
  batchField.addEventListener('change', window.practiceSubjects);
  window.publishPractice = async event => {
    const blocked = accessMessage('manageHomework'); if (blocked) return say(blocked);
    const batch = batches.find(item => item.id === batchField.value), subject = batch?.subjects.find(item => item.code === subjectField.value);
    const questions = [];
    for (const box of list.children) {
      const inputs = [...box.querySelectorAll('[data-part="option"]')], chosen = Number(box.querySelector('[type=radio]:checked').value), filled = inputs.map((input, index) => ({ text: input.value.trim(), index })).filter(item => item.text), answer = filled.findIndex(item => item.index === chosen);
      if (answer < 0) { inputs[chosen].focus(); return say(`${box.querySelector('legend').textContent}: the answer you marked correct is empty.`); }
      questions.push({ question: box.querySelector('[data-part="question"]').value, options: filled.map(item => item.text), answer, explanation: box.querySelector('[data-part="explanation"]').value });
    }
    try {
      await api('/api/teacher/practice-tests', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ batchId: batch?.id, subjectCode: subject?.code, subject: subject?.name, title: document.getElementById('practiceTitle').value, chapter: document.getElementById('practiceChapter').value, minutes: Number(document.getElementById('practiceMinutes').value || 0), questions }) });
      for (const id of ['practiceTitle', 'practiceChapter', 'practiceMinutes']) document.getElementById(id).value = ''; list.innerHTML = ''; addQuestion(); say('Practice test published to the batch.'); window.loadPractice();
    } catch (error) { say(error.message); }
  };
  window.loadPractice = async () => {
    const blocked = accessMessage('manageHomework');
    if (blocked) { results.innerHTML = `<div class="empty">${esc(blocked)}</div>`; return; }
    try {
      const tests = await api('/api/teacher/practice-tests');
      results.innerHTML = tests.map(item => `<div class="row"><b>${esc(item.title)}</b><span>${esc(item.subject)}${item.chapter ? ` · ${esc(item.chapter)}` : ''} · ${esc(item.batch)} · ${item.questions} question${item.questions === 1 ? '' : 's'}${item.minutes ? ` · ${item.minutes} minutes` : ''}</span><span>${item.attempts ? `${item.students} student${item.students === 1 ? '' : 's'}, ${item.attempts} attempt${item.attempts === 1 ? '' : 's'}, average ${item.average}%` : 'Not taken yet'}</span>${item.hardest ? `<span>Most missed: ${esc(item.hardest)}</span>` : ''}<button class="grade-submission" type="button" data-test="${esc(item.id)}" data-show="${!item.published}">${item.published ? 'Hide from students' : 'Show to students'}</button></div>`).join('') || '<div class="empty">Create your first practice test.</div>';
    } catch (error) { results.innerHTML = `<div class="empty">${esc(error.message)}</div>`; }
  };
  results.addEventListener('click', async event => {
    const button = event.target.closest('[data-test]'); if (!button) return; button.disabled = true;
    try { await api('/api/teacher/practice-tests/' + encodeURIComponent(button.dataset.test), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ published: button.dataset.show === 'true' }) }); await window.loadPractice(); } catch (error) { button.disabled = false; say(error.message); }
  });
  addQuestion();
})();
