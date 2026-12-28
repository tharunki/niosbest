// Enquiry inbox, owner overview, site search and practice tests.
// server.mjs passes in its sign-in checks and storage, so the rules stay in one place.
import { admissionHelpText, isAdmissionProcessQuestion } from './counselor.mjs';
const enquiryStatuses = ['NEW', 'CONTACTED', 'VISIT_BOOKED', 'ENROLLED', 'CLOSED'];
const openStatuses = new Set(['NEW', 'CONTACTED', 'VISIT_BOOKED']);
const dayMs = 86_400_000;
const indiaDay = value => new Date(new Date(value).getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (value, max) => String(value ?? '').trim().slice(0, max);

// Where the visitor came from: page, site and campaign only. Nothing personal.
export function enquirySource(value) {
  const input = value && typeof value === 'object' ? value : {};
  return {
    page: /^\/[\w/-]{0,80}$/.test(input.page) ? input.page : null,
    from: typeof input.from === 'string' && /^[a-z0-9.-]{3,80}$/i.test(input.from) ? input.from.toLowerCase().replace(/^www\./, '') : null,
    campaign: text(input.campaign, 80).replace(/[^\w .:/-]/g, '') || null
  };
}

// Plain rules, so staff can see why one enquiry is placed above another.
export function enquiryPriority(item, at = Date.now()) {
  if (!openStatuses.has(item.status)) return { rank: 9, label: 'Finished' };
  const today = indiaDay(at);
  if (item.followUpOn && item.followUpOn <= today) return { rank: 0, label: item.followUpOn < today ? 'Follow-up overdue' : 'Follow up today' };
  if (item.status !== 'NEW') return { rank: 5, label: item.followUpOn ? `Follow up on ${item.followUpOn}` : 'In progress' };
  const days = Math.floor((at - Date.parse(item.createdAt)) / dayMs), waiting = days >= 1 ? `Waiting ${days} day${days === 1 ? '' : 's'}` : 'New today';
  if (/admission|fee|payment|course|visit/i.test(item.topic)) return { rank: 1, label: `${waiting}, ready to enrol` };
  return { rank: days >= 1 ? 2 : 3, label: waiting };
}

export function buildOverview(state, at = Date.now()) {
  const enquiries = state.enquiries || [], since = days => new Date(at - days * dayMs).toISOString();
  const recent = enquiries.filter(item => item.createdAt >= since(30)), earlier = enquiries.filter(item => item.createdAt >= since(60) && item.createdAt < since(30));
  const top = (items, key) => Object.entries(items.reduce((sum, item) => { const name = key(item); sum[name] = (sum[name] || 0) + 1; return sum; }, {})).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, count]) => ({ name, count }));
  const emails = new Map(state.students.map(item => [item.id, String(item.email || '').toLowerCase()]));
  const paid = new Set(state.enrollments.filter(item => ['PAYMENT_CONFIRMED', 'VERIFICATION_IN_PROGRESS', 'ACTIVE'].includes(item.status)).map(item => emails.get(item.studentId)).filter(Boolean));
  const people = new Set(recent.map(item => item.email));
  const months = Array.from({ length: 6 }, (_, index) => { const [year, month] = indiaDay(at).split('-').map(Number); return new Date(Date.UTC(year, month - 1 - (5 - index), 1)).toISOString().slice(0, 7); });
  const captured = state.payments.filter(item => item.status === 'CAPTURED' && item.provider !== 'mock');
  const batches = new Map(state.batches.map(item => [item.id, item.name])), homework = new Set(state.homework.map(item => item.id));
  const priorities = enquiries.map(item => enquiryPriority(item, at));
  return {
    enquiries: {
      last30: recent.length, previous30: earlier.length, open: enquiries.filter(item => openStatuses.has(item.status)).length,
      waiting: enquiries.filter(item => item.status === 'NEW' && item.createdAt < since(1)).length, followUps: priorities.filter(item => item.rank === 0).length,
      people30: people.size, enrolled30: [...people].filter(email => paid.has(email)).length,
      topics: top(recent, item => item.topic), pages: top(recent.filter(item => item.source?.page), item => item.source.page), sources: top(recent.filter(item => item.source), item => item.source.campaign || item.source.from || 'Direct or unknown')
    },
    applications: top(state.enrollments, item => item.status), payments: { months: months.map(month => { const items = captured.filter(item => indiaDay(item.capturedAt || item.createdAt).startsWith(month)); return { month, count: items.length, rupees: items.reduce((sum, item) => sum + Number(item.amount || 0), 0) / 100 }; }) },
    batches: top(state.enrollments.filter(item => item.status === 'ACTIVE'), item => batches.get(item.batchId) || 'Unknown batch'),
    teaching: { classesNext7: state.liveClasses.filter(item => Date.parse(item.startsAt) > at && Date.parse(item.startsAt) < at + 7 * dayMs).length, toGrade: state.submissions.filter(item => item.status !== 'Graded' && homework.has(item.homeworkId)).length, practice7: (state.practiceAttempts || []).filter(item => item.at >= since(7)).length }
  };
}

const decode = value => value.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&(?:nbsp|#160);/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
export function indexPage(url, html) {
  const title = decode(html.match(/<title>([\s\S]*?)<\/title>/)?.[1] || url).replace(/\s*\|.*$/, ''), main = html.match(/<main[\s\S]*?<\/main>/)?.[0].replace(/<(script|style|form)[\s\S]*?<\/\1>|<(div|p) class="(?:crumb|eyebrow)"[\s\S]*?<\/\2>/g, '') || '';
  const parts = main.split(/(?=<section[^>]*\sid="[^"]+")/), entries = [];
  for (const part of parts) {
    const id = part.match(/^<section[^>]*\sid="([^"]+)"/)?.[1], heading = decode(part.match(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/)?.[1] || ''), content = decode(part.replace(/<h[12][^>]*>[\s\S]*?<\/h[12]>/, ''));
    if (content.length > 40 && id !== 'related-guides' && id !== 'student-guides') entries.push({ url: id && id !== 'home' ? `${url}#${id}` : url, title, heading: heading === title ? '' : heading, content });
  }
  return entries;
}
const wordForms = { fees: 'fee', dates: 'date', exams: 'exam', subjects: 'subject', documents: 'document', admissions: 'admission', assignment: 'tma', assignments: 'tma', xth: '10', xiith: '12', '10th': '10', '12th': '12', ode: 'demand', toc: 'credit' };
const skipWords = new Set(['the', 'a', 'an', 'is', 'are', 'for', 'of', 'to', 'in', 'on', 'my', 'i', 'do', 'what', 'when', 'how', 'can', 'nios', 'and', 'class', 'need', 'needed', 'who', 'which', 'should', 'you', 'me', 'get', 'tell', 'about']);
export function searchPages(entries, query) {
  const words = text(query, 100).toLowerCase().split(/[^a-z0-9₹]+/).filter(Boolean).map(word => wordForms[word] || word), useful = words.filter(word => !skipWords.has(word)), wanted = useful.length ? useful : words;
  if (!wanted.length) return [];
  const scored = entries.map(entry => {
    const title = entry.title.toLowerCase(), heading = entry.heading.toLowerCase(), content = entry.content.toLowerCase(); let score = 0, found = 0;
    for (const word of wanted) { const points = (title.includes(word) ? 5 : 0) + (heading.includes(word) ? 4 : 0) + Math.min(3, content.split(word).length - 1); if (points) found += 1; score += points; }
    // Pages about other boards and universities come first only when they are named.
    const other = title.match(/ignou|cbse|du sol/)?.[0];
    if (other && !words.includes(other.split(' ')[0])) score /= 3;
    return { entry, score: score * (found / wanted.length) ** 2, found };
  }).filter(item => item.found >= Math.ceil(wanted.length / 2)).sort((a, b) => b.score - a.score);
  const perPage = new Map(), results = [];
  for (const { entry } of scored) {
    const page = entry.url.split('#')[0]; if ((perPage.get(page) || 0) >= 2) continue; perPage.set(page, (perPage.get(page) || 0) + 1);
    const first = Math.max(0, Math.min(...wanted.map(word => entry.content.toLowerCase().indexOf(word)).filter(index => index >= 0), entry.content.length) - 60), start = first >= entry.content.length - 60 ? 0 : first;
    results.push({ url: entry.url, title: entry.title, heading: entry.heading, snippet: `${start ? '…' : ''}${entry.content.slice(start, start + 190)}${entry.content.length > start + 190 ? '…' : ''}` });
    if (results.length === 12) break;
  }
  return results;
}

// ---- practice tests
function cleanQuestions(input) {
  if (!Array.isArray(input) || !input.length || input.length > 50) throw fail(422, 'Add between 1 and 50 questions.');
  return input.map((item, index) => {
    const question = text(item?.question, 600), options = (Array.isArray(item?.options) ? item.options : []).map(option => text(option, 300)), answer = Number(item?.answer);
    if (!question || options.length < 2 || options.length > 4 || options.some(option => !option) || new Set(options).size !== options.length) throw fail(422, `Question ${index + 1} needs a question and two to four different answers.`);
    if (!Number.isInteger(answer) || answer < 0 || answer >= options.length) throw fail(422, `Choose the correct answer for question ${index + 1}.`);
    return { question, options, answer, explanation: text(item.explanation, 800) };
  });
}
const gaps = [1, 3, 7]; // days until a missed question comes back

export function createAcademyTools(deps) {
  const { readState, updateState, requireAdmin, requireTeacherPermission, requireActiveEnrollment, teacherAllowedBatchIds, targetForBatch, forEnrollment, searchPage, storage, send, body, uid, now, loadPublicPages } = deps;
  let searchIndex = null;
  const visibleTests = (state, enrollment) => state.practiceTests.filter(item => item.published && forEnrollment(item, enrollment, state));
  const enquiryView = item => ({ id: item.id, name: item.name, email: item.email, phone: item.phone, topic: item.topic, message: item.message, attachmentName: item.attachmentName, status: item.status, createdAt: item.createdAt, source: item.source || null, note: item.note || '', followUpOn: item.followUpOn || '', priority: enquiryPriority(item).label });

  return async function handle(request, response, method, path, url) {
    if (method === 'GET' && path === '/api/search') {
      searchIndex ||= loadPublicPages().then(pages => pages.flatMap(({ url: address, html }) => indexPage(address, html))).catch(error => { searchIndex = null; throw error; });
      const query = text(url.searchParams.get('q'), 100);
      return send(response, 200, { results: searchPages(await searchIndex, query), ...(isAdmissionProcessQuestion(query) ? { notice: admissionHelpText } : {}) }), true;
    }
    if (path.startsWith('/api/admin/enquiries') || path === '/api/admin/overview') {
      const state = await readState(), admin = await requireAdmin(request, state);
      if (method === 'GET' && path === '/api/admin/overview') return send(response, 200, { ...buildOverview(state), at: now() }), true;
      if (method === 'POST' && path === '/api/admin/enquiries/search') {
        const input = await body(request, 4_000), wanted = input.status === 'OPEN' ? item => openStatuses.has(item.status) : enquiryStatuses.includes(input.status) ? item => item.status === input.status : () => true;
        const items = state.enquiries.filter(wanted).map(item => ({ item, rank: enquiryPriority(item).rank })).sort((a, b) => a.rank - b.rank || (a.rank < 5 ? 1 : -1) * String(a.item.createdAt).localeCompare(String(b.item.createdAt))).map(entry => entry.item);
        return send(response, 200, searchPage(input, items, item => [item.name, item.email, item.phone, item.topic, item.message, item.note, item.status.replaceAll('_', ' ')], enquiryView)), true;
      }
      const match = path.match(/^\/api\/admin\/enquiries\/([^/]+)(\/attachment)?$/), enquiry = match && state.enquiries.find(item => item.id === match[1]);
      if (!enquiry) return send(response, 404, { error: 'Enquiry not found.' }), true;
      if (method === 'GET' && match[2]) {
        if (!enquiry.attachmentKey) return send(response, 404, { error: 'This enquiry has no attachment.' }), true;
        const stored = await storage.get(enquiry.attachmentKey), type = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png' }[enquiry.attachmentName.split('.').pop().toLowerCase()] || 'application/octet-stream';
        response.writeHead(200, { 'content-type': type, 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store', 'content-disposition': `attachment; filename="${enquiry.attachmentName.replace(/[^\w.-]/g, '_')}"` });
        return response.end(stored.bytes || stored.body || stored), true;
      }
      if (method === 'PUT' && !match[2]) {
        const input = await body(request, 10_000), followUpOn = text(input.followUpOn, 10);
        if (!enquiryStatuses.includes(input.status)) return send(response, 422, { error: 'Choose a valid status.' }), true;
        if (followUpOn && (!/^\d{4}-\d{2}-\d{2}$/.test(followUpOn) || Number.isNaN(Date.parse(followUpOn)))) return send(response, 422, { error: 'Choose a valid follow-up date.' }), true;
        const saved = await updateState(data => { const item = data.enquiries.find(record => record.id === enquiry.id); if (!item) throw fail(404, 'Enquiry not found.'); Object.assign(item, { status: input.status, note: text(input.note, 2000), followUpOn: followUpOn || null, updatedAt: now(), updatedBy: admin.sub }); data.audit.push({ id: uid('audit'), at: now(), action: 'enquiry.updated', enquiryId: item.id, status: item.status, staffId: admin.sub }); return enquiryView(item); });
        return send(response, 200, saved), true;
      }
    }
    if (path.startsWith('/api/teacher/practice-tests')) {
      const state = await readState();
      if (method === 'GET' && path === '/api/teacher/practice-tests') {
        const staff = await requireTeacherPermission(request, state, 'manageHomework'), allowed = teacherAllowedBatchIds(staff, state);
        return send(response, 200, state.practiceTests.filter(item => staff.role === 'admin' || allowed.includes(item.batchId)).map(item => {
          const attempts = state.practiceAttempts.filter(attempt => attempt.testId === item.id), missed = item.questions.map((_, index) => attempts.filter(attempt => attempt.wrong.includes(index)).length), hardest = missed.indexOf(Math.max(...missed));
          return { id: item.id, title: item.title, chapter: item.chapter || '', minutes: item.minutes || 0, subject: item.subject, batch: state.batches.find(batch => batch.id === item.batchId)?.name || '', questions: item.questions.length, published: item.published, attempts: attempts.length, students: new Set(attempts.map(attempt => attempt.studentId)).size, average: attempts.length ? Math.round(attempts.reduce((sum, attempt) => sum + attempt.score / attempt.total, 0) / attempts.length * 100) : null, hardest: missed[hardest] ? item.questions[hardest].question : null };
        }).reverse()), true;
      }
      if (method === 'POST' && path === '/api/teacher/practice-tests') {
        const input = await body(request, 200_000), target = targetForBatch(input, state), staff = await requireTeacherPermission(request, state, 'manageHomework', target.batchId), title = text(input.title, 140), chapter = text(input.chapter, 100), minutes = Number(input.minutes || 0), questions = cleanQuestions(input.questions);
        if (!title) return send(response, 422, { error: 'Give the test a title.' }), true;
        if (!Number.isInteger(minutes) || minutes && (minutes < 5 || minutes > 180)) return send(response, 422, { error: 'Set the time limit between 5 and 180 minutes, or leave it empty.' }), true;
        const created = await updateState(data => { const item = { id: uid('test'), ...target, title, chapter, minutes, questions, published: true, createdBy: staff.sub, createdAt: now() }; data.practiceTests.push(item); data.audit.push({ id: uid('audit'), at: now(), action: 'practice-test.created', testId: item.id, batchId: item.batchId, staffId: staff.sub }); return item; });
        return send(response, 201, { id: created.id }), true;
      }
      const match = path.match(/^\/api\/teacher\/practice-tests\/([^/]+)$/), test = match && state.practiceTests.find(item => item.id === match[1]);
      if (method === 'PUT' && match) {
        if (!test) return send(response, 404, { error: 'Practice test not found.' }), true;
        const staff = await requireTeacherPermission(request, state, 'manageHomework', test.batchId), published = Boolean((await body(request, 1_000)).published);
        await updateState(data => { data.practiceTests.find(item => item.id === test.id).published = published; data.audit.push({ id: uid('audit'), at: now(), action: published ? 'practice-test.shown' : 'practice-test.hidden', testId: test.id, staffId: staff.sub }); });
        return send(response, 200, { published }), true;
      }
    }
    if (path.startsWith('/api/practice-tests')) {
      const state = await readState(), { session, enrollment } = await requireActiveEnrollment(request, state), studentId = session.studentId, tests = visibleTests(state, enrollment), today = indiaDay(now());
      const dueReviews = () => state.practiceReviews.filter(item => item.studentId === studentId && item.dueOn <= today).map(item => ({ item, test: tests.find(test => test.id === item.testId) })).filter(entry => entry.test?.questions[entry.item.question]);
      if (method === 'GET' && path === '/api/practice-tests') {
        return send(response, 200, { due: dueReviews().length, tests: tests.map(item => { const attempts = state.practiceAttempts.filter(attempt => attempt.testId === item.id && attempt.studentId === studentId); return { id: item.id, title: item.title, chapter: item.chapter || '', minutes: item.minutes || 0, subject: item.subject, questions: item.questions.map(({ question, options }) => ({ question, options })), attempts: attempts.length, best: attempts.length ? Math.max(...attempts.map(attempt => attempt.score)) : null }; }).reverse() }), true;
      }
      if (method === 'GET' && path === '/api/practice-tests/revision') return send(response, 200, dueReviews().slice(0, 20).map(({ item, test }) => ({ testId: test.id, question: item.question, subject: test.subject, text: test.questions[item.question].question, options: test.questions[item.question].options }))), true;
      if (method === 'POST' && path === '/api/practice-tests/revision') {
        const input = await body(request, 2_000), test = tests.find(item => item.id === input.testId), question = test?.questions[input.question];
        if (!question) return send(response, 404, { error: 'This question is no longer available.' }), true;
        const right = Number(input.answer) === question.answer;
        const nextOn = await updateState(data => {
          const index = data.practiceReviews.findIndex(item => item.studentId === studentId && item.testId === test.id && item.question === input.question); if (index < 0) return null;
          const item = data.practiceReviews[index]; item.step = right ? item.step + 1 : 0;
          if (item.step >= gaps.length) { data.practiceReviews.splice(index, 1); return null; }
          return item.dueOn = indiaDay(Date.now() + gaps[item.step] * dayMs);
        });
        return send(response, 200, { right, answer: question.answer, explanation: question.explanation, nextOn }), true;
      }
      const match = path.match(/^\/api\/practice-tests\/([^/]+)\/attempts$/), test = match && tests.find(item => item.id === match[1]);
      if (method === 'POST' && match) {
        if (!test) return send(response, 404, { error: 'Practice test not found.' }), true;
        const { answers } = await body(request, 10_000);
        if (!Array.isArray(answers) || answers.length !== test.questions.length) return send(response, 422, { error: 'The test has changed. Open it again and retry.' }), true;
        const wrong = test.questions.flatMap((question, index) => answers[index] === question.answer ? [] : [index]), score = test.questions.length - wrong.length;
        await updateState(data => {
          data.practiceAttempts.push({ id: uid('attempt'), testId: test.id, studentId, score, total: test.questions.length, wrong, at: now() });
          // Keep each student's latest ten attempts at a test.
          const mine = data.practiceAttempts.filter(item => item.testId === test.id && item.studentId === studentId), oldest = mine.length > 10 ? mine[0].id : null;
          if (oldest) data.practiceAttempts = data.practiceAttempts.filter(item => item.id !== oldest);
          for (const question of wrong) {
            const item = data.practiceReviews.find(record => record.studentId === studentId && record.testId === test.id && record.question === question), dueOn = indiaDay(Date.now() + gaps[0] * dayMs);
            if (item) Object.assign(item, { step: 0, dueOn }); else data.practiceReviews.push({ studentId, testId: test.id, question, step: 0, dueOn });
          }
        });
        return send(response, 200, { score, total: test.questions.length, answers: test.questions.map(({ answer, explanation }) => ({ answer, explanation })) }), true;
      }
    }
    return false;
  };
}
