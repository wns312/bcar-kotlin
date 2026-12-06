(() => {
  const select = (query) => document.querySelector(query);
  const selectAll = (query) => [...document.querySelectorAll(query)];
  const storageKey = 'bcar-geo-preview-saved-v1';
  const searchForm = select('#search-form');
  const initialCards = selectAll('[data-car]');
  const resultsStatus = select('#results-status');
  const notice = select('.toast');
  let saved = new Set();

  function readSaved() {
    try {
      const stored = JSON.parse(localStorage.getItem(storageKey) || '[]');
      if (Array.isArray(stored)) saved = new Set(stored.filter(id => typeof id === 'string'));
    } catch {
      // Browser storage may be disabled. Keep the current session usable.
    }
  }

  function paintSavedButtons() {
    selectAll('[data-save]').forEach((button) => {
      const active = saved.has(button.dataset.save);
      button.setAttribute('aria-pressed', String(active));
      button.setAttribute('aria-label', button.dataset.label + (active ? ' 관심 매물에서 삭제' : ' 관심 매물로 저장'));
    });
    const count = select('.nav-count');
    count.textContent = String(saved.size);
    count.hidden = saved.size === 0;
  }

  const normalize = (value) => value.replace(/\s+/g, '').toLocaleLowerCase('ko-KR');
  const params = () => new URLSearchParams(location.search);
  const isSavedView = () => Boolean(searchForm) && params().get('view') === 'saved';

  function paintNav() {
    const savedView = isSavedView();
    document.body.classList.toggle('saved', savedView);
    for (const link of selectAll('.header-inner nav a')) {
      const active = savedView === link.classList.contains('nav-saved');
      link.classList.toggle('current', active);
      if (active) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    }
  }

  function renderInventory() {
    if (!searchForm) return;
    const query = params();
    const savedView = isSavedView();
    const keyword = query.get('q') || '';
    const kind = query.get('kind') || '';
    const budget = query.get('budget') || '';
    const km = query.get('km') || '';
    const sort = query.get('sort') || 'recent';
    select('#keyword').value = keyword;
    select('#budget').value = budget;
    select('#distance').value = km;
    select('#sort').value = sort;
    for (const chip of selectAll('[data-kind]')) {
      chip.setAttribute('aria-pressed', String(chip.dataset.kind === kind));
    }

    const cards = [...initialCards];
    if (sort === 'price' || sort === 'km') {
      cards.sort((a, b) => Number(a.dataset[sort]) - Number(b.dataset[sort]));
    }
    const normalizedKeyword = normalize(keyword);
    let found = 0;
    for (const card of cards) {
      const car = card.dataset;
      const match = (!savedView || saved.has(car.car))
        && (!kind || kind === car.body || kind === car.fuel)
        && (!normalizedKeyword || normalize(car.keywords).includes(normalizedKeyword))
        && (!budget || Number(car.price) <= Number(budget))
        && (!km || Number(car.km) <= Number(km));
      card.hidden = !match;
      if (match) found++;
    }
    // Reorder only for a sort change to preserve keyboard focus on a saved button.
    const grid = select('#cards');
    if (cards.some((card, index) => grid.children[index] !== card)) grid.append(...cards);

    const title = savedView ? '관심 매물' : '전체 매물';
    select('#list-title').textContent = title;
    select('#count').textContent = found + '대';
    resultsStatus.textContent = title + ' ' + found + '대가 표시됩니다.';
    const criteria = [];
    if (keyword) criteria.push('검색어 “' + keyword + '”');
    if (budget) criteria.push(Number(budget).toLocaleString('ko-KR') + '만 원 이하');
    if (km) criteria.push(Number(km).toLocaleString('ko-KR') + 'km 이하');
    const criteriaRow = select('#criteria');
    criteriaRow.hidden = !criteria.length;
    criteriaRow.replaceChildren();
    if (criteria.length) {
      const summary = document.createElement('span');
      summary.textContent = criteria.join(' · ');
      const reset = document.createElement('button');
      reset.type = 'button';
      reset.textContent = '조건 초기화';
      reset.addEventListener('click', () => updateQuery({q: '', budget: '', km: '', kind: ''}));
      criteriaRow.append(summary, reset);
    }
    select('#empty').hidden = found > 0;
    const noSaved = savedView && !saved.size;
    select('#empty-title').textContent = noSaved ? '아직 저장한 매물이 없어요' : '조건에 맞는 매물이 없어요';
    select('#empty-desc').textContent = noSaved ? '매물 사진의 하트를 누르면 여기에 모아 볼 수 있어요.' : '차종이나 검색 조건을 바꿔 다시 확인해 보세요.';
    paintNav();
  }

  function updateQuery(values, scrollToResults = false) {
    const url = new URL(location.href);
    for (const [key, value] of Object.entries(values)) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    if (scrollToResults) url.hash = 'inventory';
    if (url.href !== location.href) history.pushState({}, '', url);
    renderInventory();
    if (scrollToResults) select('#inventory').scrollIntoView({block: 'start'});
  }

  readSaved();
  paintSavedButtons();
  paintNav();
  renderInventory();

  for (const button of selectAll('[data-save]')) {
    button.addEventListener('click', () => {
      const id = button.dataset.save;
      if (saved.has(id)) saved.delete(id);
      else saved.add(id);
      try { localStorage.setItem(storageKey, JSON.stringify([...saved])); } catch {}
      paintSavedButtons();
      renderInventory();
      notice.textContent = button.dataset.label + (saved.has(id) ? ' 관심 매물에 저장했습니다.' : ' 관심 매물에서 삭제했습니다.');
      if (isSavedView() && !button.getClientRects().length) {
        const next = select('#cards [data-car]:not([hidden]) [data-save]') || select('#empty-reset');
        next.focus({preventScroll: true});
      }
    });
  }

  if (searchForm) {
    searchForm.addEventListener('submit', (event) => {
      event.preventDefault();
      updateQuery({
        q: select('#keyword').value.trim(),
        budget: select('#budget').value,
        km: select('#distance').value
      }, true);
    });
    for (const chip of selectAll('[data-kind]')) {
      chip.addEventListener('click', () => updateQuery({kind: chip.dataset.kind}));
    }
    select('#sort').addEventListener('change', (event) => {
      const value = event.target.value;
      updateQuery({sort: value === 'recent' ? '' : value});
    });
    window.addEventListener('popstate', renderInventory);
  }
  const sync = () => {
    readSaved();
    paintSavedButtons();
    renderInventory();
  };
  window.addEventListener('pageshow', sync);
  window.addEventListener('storage', (event) => {
    if (!event.key || event.key === storageKey) sync();
  });

  const consult = select('#consult-dialog');
  const consultForm = select('#consult-form');
  const consultResult = select('#consult-result');
  selectAll('[data-consult]').forEach((button) => {
    button.addEventListener('click', () => {
      consultForm.reset();
      if (document.body.dataset.vehicle) select('#consult-vehicle').value = document.body.dataset.vehicle;
      select('#consult-heading').textContent = '구매 상담';
      select('.dialog-description').textContent = '상담할 차량과 궁금한 내용을 선택해 주세요.';
      consultForm.hidden = false;
      consultResult.hidden = true;
      consult.showModal();
    });
  });

  consultForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const selection = select('#consult-vehicle').selectedOptions[0];
    if (!selection) return;
    const topic = new FormData(consultForm).get('topic');
    const configuredDestination = consultForm.dataset.destination;
    if (configuredDestination) {
      const destination = new URL(configuredDestination);
      destination.searchParams.set('listingId', selection.value);
      if (typeof topic === 'string') destination.searchParams.set('topic', topic);
      window.location.assign(destination.href);
      return;
    }
    const vehicle = selection.textContent.split(' · ')[0];
    const summary = select('.consult-summary');
    summary.replaceChildren();
    for (const [key, value] of [['상담 차량', vehicle], ['문의 내용', topic]]) {
      const row = document.createElement('p');
      const label = document.createElement('span');
      const result = document.createElement('strong');
      label.textContent = key;
      result.textContent = value;
      row.append(label, result);
      summary.append(row);
    }
    select('#consult-heading').textContent = '상담 내용 미리보기';
    select('.dialog-description').textContent = '선택한 예시 상담 내용입니다. 실제 상담 요청은 전송되지 않습니다.';
    consultForm.hidden = true;
    consultResult.hidden = false;
    consultResult.querySelector('button').focus();
  });

  select('#zoom')?.addEventListener('click', () => select('#photo-dialog').showModal());
  selectAll('[data-close]').forEach((button) => {
    button.addEventListener('click', () => button.closest('dialog').close());
  });
  selectAll('dialog').forEach((dialog) => {
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog) return;
      const bounds = dialog.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
    });
  });
})();
