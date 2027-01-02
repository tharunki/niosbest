/*
 * Public Resource Hub catalogue.
 *
 * Product IDs deliberately mirror the server catalogue in resource-store.mjs.
 * The checkout page verifies the product, price, current login and ownership on
 * the server; this page only makes the catalogue easy to browse.
 */
(() => {
  const searchField = document.querySelector('#search');
  const sectionsRoot = document.querySelector('#resourceSections');
  const resultCount = document.querySelector('#found');
  const boardButtons = [...document.querySelectorAll('[data-filter]')];

  if (!searchField || !sectionsRoot || !resultCount) return;

  const subjectsByClass = {
    '10': ['Hindi', 'English', 'Mathematics', 'Science', 'Social Science', 'Data Entry Operations'],
    '12': ['Hindi', 'English', 'Mathematics', 'Physics', 'Chemistry', 'Biology', 'Economics', 'Business Studies', 'Accountancy', 'History', 'Geography', 'Political Science', 'Data Entry Operations']
  };

  // More subjects with previous-year papers.
  const pyqOnly = {
    '10': ['Accountancy', 'Business Studies', 'Economics', 'Home Science', 'Indian Culture and Heritage', 'Painting', 'Psychology', 'Tamil'],
    '12': ['Computer Science', 'Environmental Science', 'Home Science', 'Introduction to Law', 'Mass Communication', 'Military Studies', 'Painting', 'Physical Education and Yog', 'Psychology', 'Sociology', 'Tamil', 'Tourism']
  };
  // More subjects with a study guide.
  const guideSubjects = {
    '10': ['Accountancy', 'Business Studies', 'Economics', 'Home Science', 'Indian Culture and Heritage', 'Painting', 'Psychology', 'Sanskrit', 'Tamil'],
    '12': ['Computer Science', 'Environmental Science', 'Home Science', 'Mass Communication', 'Painting', 'Psychology', 'Sociology', 'Tamil']
  };
  // Important-question books. E is English medium, T is Tamil medium.
  const importantBooks = {
    '10': { English: 'E', Mathematics: 'E', Science: 'E', 'Social Science': 'E', 'Business Studies': 'ET', 'Home Science': 'ET', Painting: 'ET', 'Data Entry Operations': 'ET', Tamil: 'T' },
    '12': { English: 'E', Tamil: 'T', Mathematics: 'E', Physics: 'E', Chemistry: 'E', Biology: 'E', History: 'ET', Geography: 'ET', 'Political Science': 'ET', Economics: 'E', 'Business Studies': 'ET', Accountancy: 'ET', 'Home Science': 'ET', Psychology: 'E', 'Computer Science': 'E', Sociology: 'E', Painting: 'ET', 'Data Entry Operations': 'ET' }
  };
  const mediums = { E: 'English', T: 'Tamil' };
  // Filled from the server: which PDFs are uploaded, and what each one holds.
  let uploaded = new Map();
  let catalogueLoaded = false;
  // Filled from the server too. The combo takes the name of the festival by itself.
  let combos = [];

  const sections = [
    {
      id: 'combo',
      title: 'Combo Offer',
      singular: 'Combo',
      description: 'The study guide, PYQs and important questions for one subject, together for less than buying them one by one.'
    },
    {
      id: 'study',
      title: 'Study guides',
      singular: 'Study guide',
      description: 'Lesson-by-lesson questions with worked answers, for the whole subject.',
      price: 689
    },
    {
      id: 'pyq',
      title: 'PYQs',
      singular: 'PYQs',
      description: 'Previous-year question paper practice arranged by subject.',
      price: 789
    },
    {
      id: 'important',
      title: 'Important questions',
      singular: 'Important questions',
      description: 'The most important questions, lesson by lesson, with detailed answers. In English and Tamil medium.',
      price: 889
    }
  ];

  let activeBoard = 'All';
  let renderFrame = 0;

  const slug = value => value.toLowerCase().replaceAll(' ', '-');
  const availableBoard = () => activeBoard === 'All' || activeBoard === 'NIOS';
  const boardDisplayName = () => activeBoard === 'CBSE' ? 'CBSE Private' : activeBoard;

  function catalogueSection(section) {
    return `
      <section class="resource-section glass" data-kind="${section.id}" aria-labelledby="${section.id}Heading">
        <div class="resource-section__header">
          <div>
            <h2 class="resource-section__heading" id="${section.id}Heading">${section.title}</h2>
            <p class="resource-section__copy">${section.description}</p>
          </div>
          ${section.id === 'important' ? '<label class="class-control" for="importantMedium"><span>Medium</span><select id="importantMedium"><option value="ET">English and Tamil</option><option value="E">English</option><option value="T">Tamil</option></select></label>' : ''}
          <label class="class-control" for="${section.id}Class"><span>Choose class</span><select id="${section.id}Class" name="${section.id}Class"><option value="10">Class 10</option><option value="12">Class 12</option></select></label>
        </div>
        <div class="resource-cards" id="${section.id}List" aria-live="polite"></div>
      </section>`;
  }

  // One entry per PDF. Only the important-question books come in two mediums.
  function booksFor(section, level) {
    if (section.id === 'combo') return combos.filter(combo => combo.level === level);
    if (section.id === 'important') {
      const wanted = document.querySelector('#importantMedium').value;
      return Object.entries(importantBooks[level]).flatMap(([subject, letters]) => [...letters].filter(letter => wanted.includes(letter)).map(letter => ({ subject, medium: mediums[letter] })));
    }
    return [...subjectsByClass[level], ...(section.id === 'pyq' ? pyqOnly[level] : section.id === 'study' ? guideSubjects[level] : [])].map(subject => ({ subject, medium: '' }));
  }
  const bookId = (section, level, book) => book.id || `${section.id}-${level}-${slug(book.subject)}${book.medium ? `-${book.medium.toLowerCase()}` : ''}`;
  const bookTitle = (section, level, book) => book.title || `Class ${level} ${book.subject} ${section.singular}${book.medium && book.medium !== book.subject ? ` (${book.medium} medium)` : ''}`;

  function resourceCard(section, level, book) {
    const productId = bookId(section, level, book);
    const title = bookTitle(section, level, book);
    const details = uploaded.get(productId), notReady = catalogueLoaded && !details;
    const rupees = value => `₹${value.toLocaleString('en-IN')}`;
    const href = `/resource-checkout.html?product=${encodeURIComponent(productId)}`;
    if (section.id === 'combo') return `
      <article class="resource-card">
        <span class="offer-ribbon">Special offer</span>
        <span class="resource-card__tag">NIOS · Class ${level} · 3 PDFs</span>
        <h3>${title}</h3>
        <p>Study guide + PYQs + Important questions. ${rupees(book.separately)} if bought separately. <strong>You save ${rupees(book.saving)}.</strong></p>
        <div class="resource-card__footer">
          <span class="resource-price">${rupees(book.price)} <span class="resource-off">${book.percent}% off</span></span>
          <a class="resource-action" href="${href}" aria-label="View &amp; buy → ${title} for ${rupees(book.price)}">View &amp; buy →</a>
        </div>
      </article>`;
    return `
      <article class="resource-card">
        <span class="resource-card__tag">NIOS · Class ${level}${details ? ` · Code ${details.code}` : ''}</span>
        <h3>${title}</h3>
        <p>${details ? `<strong>Available now.</strong> ${details.detail ? `${details.detail}${details.questions ? '' : ', with worked answers'}.` : 'Single-subject PDF.'}` : 'Single-subject PDF.'} ${notReady ? '<strong>Not ready yet.</strong> You cannot buy it until the academy adds the PDF.' : 'Sign in and pay only for this resource.'}</p>
        <div class="resource-card__footer">
          <span class="resource-price">${rupees(section.price)}</span>
          <a class="resource-action" href="${href}" aria-label="${notReady ? 'View details' : 'View &amp; buy'} → ${title} for ${rupees(section.price)}">${notReady ? 'View details' : 'View &amp; buy'} →</a>
        </div>
      </article>`;
  }

  function emptyState() {
    if (availableBoard()) return 'No NIOS PDFs match this search. Clear the search or choose another class.';
    return `${boardDisplayName()} resources are being prepared. Choose NIOS to browse the current resource catalogue.`;
  }

  function render() {
    const query = searchField.value.trim().toLocaleLowerCase('en-IN');
    let total = 0;

    for (const section of sections) {
      const classSelect = document.querySelector(`#${section.id}Class`);
      const list = document.querySelector(`#${section.id}List`);
      if (!classSelect || !list) continue;

      const level = classSelect.value;
      const matches = availableBoard()
        ? booksFor(section, level).filter(book => `${section.title} NIOS ${bookTitle(section, level, book)}${section.id === 'study' ? ' study material' : ''}`.toLocaleLowerCase('en-IN').includes(query))
          .sort((a, b) => uploaded.has(bookId(section, level, b)) - uploaded.has(bookId(section, level, a)))
        : [];
      total += matches.length;
      list.innerHTML = matches.length
        ? matches.map(book => resourceCard(section, level, book)).join('')
        : `<p class="resource-empty">${emptyState()}</p>`;
    }

    resultCount.textContent = String(total);
  }

  function scheduleRender() {
    if (renderFrame) cancelAnimationFrame(renderFrame);
    renderFrame = requestAnimationFrame(() => {
      renderFrame = 0;
      render();
    });
  }

  sectionsRoot.innerHTML = sections.map(catalogueSection).join('');
  searchField.addEventListener('input', scheduleRender);
  sectionsRoot.querySelectorAll('select').forEach(select => select.addEventListener('change', scheduleRender));
  boardButtons.forEach(button => button.addEventListener('click', () => {
    activeBoard = button.dataset.filter || 'All';
    boardButtons.forEach(candidate => {
      const selected = candidate === button;
      candidate.classList.toggle('active', selected);
      candidate.setAttribute('aria-pressed', String(selected));
    });
    scheduleRender();
  }));

  render();
  const comboSection = sectionsRoot.querySelector('[data-kind="combo"]');
  fetch('/api/store/combos').then(response => response.ok ? response.json() : { combos: [] }).then(data => {
    combos = data.combos;
    comboSection.hidden = !combos.length;
    if (!combos.length) return;
    comboSection.querySelector('h2').textContent = data.name;
    render();
  }).catch(() => { comboSection.hidden = true; });
  fetch('/api/store/catalogue').then(response => response.ok ? response.json() : []).then(items => {
    uploaded = new Map(items.filter(item => item.available).map(item => [item.id, item]));
    catalogueLoaded = items.length > 0;
    if (catalogueLoaded) render();
  }).catch(() => { /* The list still works; checkout says whether a PDF is ready. */ });
})();
