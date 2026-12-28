// NIOS subjects and marks rules, copied from the NIOS Academic Prospectus 2026-27
// (subject lists on pages 8-10, study material on page 12, Table 8 on page 73, Table 9 on pages 75-78).
// Used by the subject checker, marks calculator and study planner. Recheck it against each new prospectus.
(root => {
  // [code, name, exam group, theory marks, practical marks]
  const language = (code, name) => [code, name, 'A', 100, 0];
  const lists = {
    10: [
      language(201, 'Hindi'), language(202, 'English'), language(203, 'Bengali'), language(204, 'Marathi'), language(205, 'Telugu'), language(206, 'Urdu'), language(207, 'Gujarati'), language(208, 'Kannada'), language(209, 'Sanskrit'), language(210, 'Punjabi'), language(228, 'Assamese'), [230, 'Indian Sign Language', 'A', 40, 60], language(231, 'Nepali'), language(232, 'Malayalam'), language(233, 'Odia'), language(235, 'Arabic'), language(236, 'Persian'), language(237, 'Tamil'), language(238, 'Sindhi'),
      [211, 'Mathematics', 'B', 85, 15], [212, 'Science', 'B', 85, 15], [213, 'Social Science', 'B', 100, 0], [214, 'Economics', 'B', 100, 0], [215, 'Business Studies', 'B', 100, 0], [216, 'Home Science', 'B', 85, 15], [222, 'Psychology', 'B', 100, 0], [223, 'Indian Culture and Heritage', 'B', 100, 0], [224, 'Accountancy', 'B', 100, 0], [225, 'Painting', 'B', 30, 70], [229, 'Data Entry Operations', 'B', 40, 60], [242, 'Hindustani Sangeet', 'B', 40, 60], [243, 'Carnatic Sangeet', 'B', 40, 60], [244, 'Folk Art', 'B', 40, 60], [245, 'Veda Adhyayan', 'B', 100, 0], [246, 'Sanskrit Vyakarana', 'B', 100, 0], [247, 'Bharatiya Darshan', 'B', 100, 0], [248, 'Sanskrit Sahitya', 'B', 100, 0], [249, 'Entrepreneurship', 'B', 100, 0], [273, 'Physical Education', 'B', 40, 60],
      // The English and Hindi tables in the prospectus give opposite splits, so none is stated.
      [285, 'Natyakala', 'B', null, null]
    ],
    12: [
      language(301, 'Hindi'), language(302, 'English'), language(303, 'Bengali'), language(304, 'Tamil'), language(305, 'Odia'), language(306, 'Urdu'), language(307, 'Gujarati'), language(309, 'Sanskrit'), language(310, 'Punjabi'), language(341, 'Arabic'), language(342, 'Persian'), language(343, 'Malayalam'), language(344, 'Sindhi'), [382, 'Indian Sign Language', 'A', 40, 60],
      [311, 'Mathematics', 'B', 100, 0], [316, 'Geography', 'B', 80, 20], [318, 'Economics', 'B', 100, 0], [319, 'Business Studies', 'B', 100, 0], [321, 'Home Science', 'B', 80, 20], [328, 'Psychology', 'B', 100, 0], [332, 'Painting', 'B', 40, 60], [336, 'Data Entry Operations', 'B', 40, 60], [340, 'Gender Studies', 'B', 100, 0], [345, 'Veda Adhyayan', 'B', 100, 0], [346, 'Sanskrit Vyakarana', 'B', 100, 0], [347, 'Bharatiya Darshan', 'B', 100, 0], [348, 'Sanskrit Sahitya', 'B', 100, 0], [349, 'Entrepreneurship', 'B', 80, 20], [376, 'Early Childhood Care and Education', 'B', 80, 20], [383, 'Krishi: Production, Processing and Marketing', 'B', 80, 20], [385, 'Natyakala', 'B', 60, 40],
      [312, 'Physics', 'C', 80, 20], [315, 'History', 'C', 100, 0], [333, 'Environmental Science', 'C', 80, 20], [339, 'Library and Information Science', 'C', 80, 20],
      [313, 'Chemistry', 'D', 80, 20], [317, 'Political Science', 'D', 100, 0], [335, 'Mass Communication', 'D', 80, 20], [374, 'Military Studies', 'D', 100, 0],
      [314, 'Biology', 'E', 80, 20], [320, 'Accountancy', 'E', 100, 0], [338, 'Introduction to Law', 'E', 100, 0], [375, 'Military History', 'E', 100, 0],
      [330, 'Computer Science', 'F', 60, 40], [331, 'Sociology', 'F', 100, 0], [337, 'Tourism', 'F', 100, 0], [373, 'Physical Education', 'F', 70, 30]
    ]
  };
  const onDemand = new Set([201, 202, 209, 211, 212, 213, 214, 215, 216, 222, 223, 224, 225, 229, 247, 248, 301, 302, 309, 311, 312, 313, 314, 315, 316, 317, 318, 319, 320, 321, 328, 330, 331, 332, 333, 335, 336, 338, 339]);
  // Core subjects whose Class 10 books the prospectus lists in Tamil. It lists none for Class 12.
  const tamilBooks = new Set([211, 212, 213, 214, 215, 216, 222, 223, 224, 225, 229]);
  const subjects = Object.fromEntries(Object.entries(lists).map(([level, rows]) => [level, rows.map(([code, name, group, theory, practical]) => ({ code, name, group, theory, practical, hasPractical: theory === null || practical > 0, onDemand: onDemand.has(code), tamilBook: tamilBooks.has(code) }))]));
  const find = code => [...subjects[10], ...subjects[12]].find(item => item.code === Number(code));

  // Checks a choice of subjects against the certificate rules.
  function checkSubjects(level, codes) {
    const chosen = codes.map(find).filter(item => item && subjects[level].includes(item)), languages = chosen.filter(item => item.group === 'A'), problems = [], notes = [];
    if (chosen.length < 5) problems.push(`Choose ${5 - chosen.length} more. A certificate needs five subjects.`);
    if (chosen.length > 7) problems.push('Seven is the limit: five subjects and two additional ones.');
    if (!languages.length) problems.push('Add at least one language.');
    if (languages.length > 2) {
      if (chosen.length - languages.length < 3) problems.push('Only two languages count towards the certificate, so add more subjects that are not languages.');
      else notes.push('Only two languages count towards the certificate. The others are additional subjects.');
    }
    for (const group of 'CDEF') { const same = chosen.filter(item => item.group === group); if (same.length > 1) problems.push(`${same.map(item => item.name).join(' and ')} have their exams at the same time. Keep only one.`); }
    if (chosen.length > 5 && chosen.length < 8) notes.push(`${chosen.length - 5} additional ${chosen.length === 6 ? 'subject carries' : 'subjects carry'} an extra fee.`);
    const practicals = chosen.filter(item => item.hasPractical); if (practicals.length) notes.push(`Practical exam in ${practicals.map(item => item.name).join(', ')}.`);
    const noOnDemand = chosen.filter(item => !item.onDemand); if (noOnDemand.length) notes.push(`No On-Demand exam for ${noOnDemand.map(item => item.name).join(', ')}.`);
    return { chosen, problems, notes, ok: !problems.length };
  }

  // Works out one subject. tma is out of 20, or null when it was not submitted.
  function subjectResult(level, subject, { tma, theory, practical }) {
    const lab = subject.practical ? practical : 0, exam = theory + lab;
    const total = (tma === null ? theory : theory * .8 + tma / 20 * subject.theory * .2) + lab, enough = (marks, max) => marks / max >= .33 - 1e-9, reasons = [];
    if (!enough(total, 100)) reasons.push('The total is below 33%.');
    if (String(level) === '12') {
      if (!enough(theory, subject.theory)) reasons.push('Theory is below 33%, not counting the TMA.');
      if (subject.practical && !enough(lab, subject.practical)) reasons.push('Practical is below 33%.');
    } else if (!enough(exam, 100)) reasons.push('The public exam is below 33%, not counting the TMA.');
    return { total: Math.round(total * 10) / 10, reasons, pass: !reasons.length };
  }
  // Lowest whole theory mark that passes, or null when theory alone cannot rescue it.
  function theoryNeeded(level, subject, { tma, practical }) {
    for (let theory = 0; theory <= subject.theory; theory += 1) if (subjectResult(level, subject, { tma, theory, practical }).pass) return theory;
    return null;
  }

  const day = 86_400_000, iso = time => new Date(time).toISOString().slice(0, 10);
  // Public exams run in March-April and September-October. Plans aim for the first day of the season.
  function examSessions(today) {
    const year = Number(today.slice(0, 4));
    return [[`${year}-03-01`, `March–April ${year}`, `${year}-01-31`], [`${year}-09-01`, `September–October ${year}`, `${year}-07-31`], [`${year + 1}-03-01`, `March–April ${year + 1}`, `${year + 1}-01-31`], [`${year + 1}-09-01`, `September–October ${year + 1}`, `${year + 1}-07-31`]]
      .map(([start, name, tmaDue]) => ({ start, name, tmaDue })).filter(item => Date.parse(item.start) - Date.parse(today) >= 14 * day).slice(0, 2);
  }
  // Splits the weeks left into learning, past papers and revision, and gives weaker subjects more time.
  function studyPlan({ today, session, subjects: picked, hours }) {
    const weeks = Math.max(2, Math.floor((Date.parse(session.start) - Date.parse(today)) / (7 * day)));
    const revise = Math.max(1, Math.round(weeks * .15)), papers = weeks > 2 ? Math.max(1, Math.round(weeks * .25)) : 0, learn = weeks - revise - papers;
    const weight = { weak: 3, fair: 2, strong: 1 }, sum = picked.reduce((all, item) => all + weight[item.level], 0);
    const time = picked.map(item => ({ ...item, hours: Math.max(.5, Math.round(hours * weight[item.level] / sum * 2) / 2) }));
    return {
      weeks: Array.from({ length: weeks }, (_, index) => {
        const from = Date.parse(today) + index * 7 * day, to = from + 6 * day, phase = index < learn ? 'learn' : index < learn + papers ? 'papers' : 'revise', due = Date.parse(session.tmaDue);
        return { number: index + 1, from: iso(from), to: iso(to), phase, share: phase === 'learn' ? [index / learn, (index + 1) / learn] : null, tmaDue: due >= from && due <= to };
      }), time, tmaLate: session.tmaDue < today
    };
  }
  const data = { subjects, find, checkSubjects, subjectResult, theoryNeeded, examSessions, studyPlan };
  if (typeof module === 'object') module.exports = data; else root.niosData = data;
})(globalThis);
