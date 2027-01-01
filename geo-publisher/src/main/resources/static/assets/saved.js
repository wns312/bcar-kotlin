// Inventory-only controls. The catalog and the saved-price snapshots stay in app.js.
window.bcarSaved = function ({modelName, origins, normalize, matchesFilters, updateQuery, recordEvent, inventoryBase, detailHash}) {
  const get = id => document.getElementById(id);
  const format = n => Number(n).toLocaleString('ko-KR');
  const number = car => car.number ? car.number.slice(0, 3) + '-' + car.number.slice(3) : '';
  const text = (tag, value, style) => {
    const node = document.createElement(tag);
    if (value != null) node.textContent = value;
    if (style) node.className = style;
    return node;
  };
  function button(label, action, style) {
    const node = text('button', label, style);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }
  const icons = {
    close: 'M6 6l12 12M18 6 6 18', next: 'm9 5 7 7-7 7', down: 'm5 9 7 7 7-7',
    tick: 'm4 12 5 5 11-11', plus: 'M12 4v16M4 12h16',
    sliders: 'M3 7h3m6 0h9M3 17h9m6 0h3M12 7a3 3 0 1 0-6 0 3 3 0 1 0 6 0M18 17a3 3 0 1 0-6 0 3 3 0 1 0 6 0',
    compare: 'M2 5h7v14H2zM15 5h7v14h-7zM12 2v2m0 3v2m0 3v2m0 3v2m0 2v1'
  };
  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', icons[name]);
    svg.append(path);
    return svg;
  }

  const filter = get('saved-filter');
  const dialog = get('compare-dialog');
  const start = get('compare-start');
  const open = get('compare-open');
  let cars = new Map();
  let selecting = false;
  // Only the active, publicly listed favorites are eligible. Never derive eligibility from a page slice.
  const picks = new Map();
  const fields = {q:'검색어', budget:'차량 가격', year:'연식', km:'주행거리', origin:'구분', make:'제조사', model:'모델', trim:'트림', kind:'차종', fuel:'연료'};
  const ranges = {budget:'budget', year:'year', km:'distance'};
  const originLabels = {domestic:'국산차', imported:'수입차'};
  let current = {};
  function caption(key, value) {
    if (key === 'origin') return originLabels[value] || value;
    if (key === 'budget') return format(value) + '만 원 이하';
    if (key === 'year') return value + '년식 이상';
    if (key === 'km') return format(value / 10000) + '만 km 이하';
    return value;
  }
  const filterKeys = Object.keys(fields);
  function reset() {
    return Object.fromEntries(filterKeys.map(key => [key, key === 'trim' ? [] : '']));
  }
  function change(draft, key, value) {
    draft[key] = value;
    if (key === 'origin') draft.make = '';
    if (key === 'origin' || key === 'make') draft.model = '';
    if (['origin', 'make', 'model'].includes(key)) draft.trim = [];
  }
  function apply(draft) {
    filter.close();
    updateQuery(draft);
    recordEvent('filter_change');
  }
  function filterHeading(title) {
    const heading = text('div', null, 'saved-sheet-head');
    const h = text('h2', title);
    h.id = 'saved-filter-title';
    const close = button('', () => filter.close());
    close.setAttribute('aria-label', '필터 닫기');
    close.append(icon('close'));
    heading.append(h, close);
    filter.replaceChildren(heading);
  }
  function rangeValues(key) {
    const values = Array.from(get(ranges[key]).options, item => item.value).filter(Boolean);
    if (key === 'year') {
      for (const car of cars.values()) if (car.year) values.push(String(car.year));
    }
    return [...new Set(values)].sort((a, b) => key === 'year' ? b - a : a - b);
  }
  function quick(key) {
    filterHeading(fields[key]);
    for (const value of ['', ...rangeValues(key)]) {
      const option = button(value ? caption(key, value) : '전체', () => apply({[key]:value}), 'saved-option');
      option.setAttribute('aria-pressed', String(value === current[key]));
      if (value === current[key]) option.append(icon('tick'));
      filter.append(option);
    }
    filter.showModal();
    filter.scrollTop = 0;
  }
  function allFilters() {
    const draft = {...current};
    const rows = [...cars.values()];
    filterHeading('필터');
    const form = document.createElement('form');
    const input = document.createElement('input');
    input.type = 'search';
    input.autocomplete = 'off';
    input.placeholder = '차명, 트림, 매물번호 검색';
    input.setAttribute('aria-label', '관심 매물 검색');
    input.value = draft.q;
    const choices = text('div');
    const actions = text('div', null, 'saved-actions');
    const submit = text('button', '', 'saved-apply');
    submit.type = 'submit';
    actions.append(button('초기화', () => {
      Object.assign(draft, reset());
      input.value = '';
      populate();
      filter.scrollTop = 0;
    }), submit);
    function count() {
      const criteria = {...draft, normalizedKeyword:normalize(draft.q.trim())};
      const found = rows.filter(car => matchesFilters(car, criteria)
        && (!draft.make || car.make === draft.make) && (!draft.model || modelName(car) === draft.model)
        && (!draft.trim.length || draft.trim.includes(car.trim)));
      submit.textContent = format(found.length) + '대 보기';
    }
    function addSelect(key, values) {
      const label = text('label', fields[key], 'saved-field');
      const select = document.createElement('select');
      select.name = key;
      select.add(new Option('전체', ''));
      for (const value of new Set([...values, draft[key]])) if (value) select.add(new Option(caption(key, value), value));
      select.value = draft[key];
      select.classList.toggle('set', !!draft[key]);
      select.addEventListener('change', () => {
        change(draft, key, select.value);
        if (['origin','make','model'].includes(key)) {
          populate();
          form.elements.namedItem(key).focus({preventScroll:true});
        } else {
          select.classList.toggle('set', !!select.value);
          count();
        }
      });
      label.append(select, icon('next'));
      choices.append(label);
    }
    function populate() {
      choices.replaceChildren();
      for (const key of Object.keys(ranges)) addSelect(key, rangeValues(key));
      choices.append(document.createElement('hr'));
      const byOrigin = rows.filter(r => !draft.origin || origins.get(r.make) === draft.origin);
      const byMake = byOrigin.filter(r => !draft.make || r.make === draft.make);
      const sort = items => [...new Set(items.filter(Boolean))].sort((a,b) => a.localeCompare(b, 'ko', {numeric:true}));
      addSelect('origin', Object.keys(originLabels));
      addSelect('make', sort(byOrigin.map(r => r.make)));
      if (draft.make) addSelect('model', sort(byMake.map(modelName)));
      const trims = sort([...draft.trim, ...byMake.filter(r => !draft.model || modelName(r) === draft.model).map(r => r.trim)]);
      if (trims.length) {
        const group = text('details', null, 'saved-trims');
        const summary = text('summary', '트림', 'saved-field');
        const status = text('span');
        const tally = () => { status.textContent = draft.trim.length ? draft.trim.length + '종 선택' : '전체'; };
        tally();
        summary.append(status, icon('next'));
        const search = document.createElement('input');
        search.type = 'search';
        search.placeholder = '트림 검색 · 복수 선택';
        search.setAttribute('aria-label','트림 검색');
        group.append(summary, search);
        const list = text('div');
        function show() {
          list.replaceChildren();
          for (const trim of trims.filter(value => normalize(value).includes(normalize(search.value)))) {
            const label = text('label');
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.checked = draft.trim.includes(trim);
            checkbox.onchange = () => {
              draft.trim = checkbox.checked ? [...draft.trim, trim] : draft.trim.filter(t => t !== trim);
              tally();
              count();
            };
            label.append(checkbox, trim);
            list.append(label);
          }
          if (!list.childElementCount) list.textContent = '검색 결과가 없어요.';
        }
        search.oninput = show;
        group.ontoggle = () => { if (group.open) show(); };
        group.append(list);
        choices.append(group);
      }
      addSelect('kind', sort(rows.map(r => r.body)));
      addSelect('fuel', sort(rows.map(r => r.fuel)));
      count();
    }
    input.oninput = () => { draft.q = input.value; count(); };
    form.onsubmit = event => { event.preventDefault(); apply({...draft, q:draft.q.trim()}); };
    form.append(input, choices, actions);
    filter.append(form);
    populate();
    filter.showModal();
    filter.scrollTop = 0;
  }
  function filters(query) {
    current = reset();
    for (const key of filterKeys) current[key] = key === 'trim' ? query.getAll(key).filter(Boolean) : query.get(key) || '';
    const active = filterKeys.filter(k => current[k].length);
    const bar = get('saved-filters');
    const show = button('필터' + (active.length ? ' ' + active.length : ''), allFilters);
    show.prepend(icon('sliders'));
    show.setAttribute('aria-haspopup', 'dialog');
    bar.replaceChildren(show);
    for (const key of active) {
      const value = current[key];
      const title = key === 'trim' ? value.join(', ') : caption(key, value);
      const drop = button('', () => {
        const draft = {...current};
        change(draft, key, '');
        apply(draft);
      }, 'saved-condition');
      drop.append(text('span', title), icon('close'));
      drop.setAttribute('aria-label', title + ' 조건 해제');
      bar.append(drop);
    }
    if (active.length) bar.append(button('초기화', () => apply(reset()), 'saved-reset'));
    else for (const key of Object.keys(ranges)) {
      const entry = button(key === 'budget' ? '가격' : fields[key], () => quick(key));
      entry.setAttribute('aria-haspopup', 'dialog');
      entry.append(icon('down'));
      bar.append(entry);
    }
  }

  function paintPicks() {
    const n = picks.size;
    document.body.classList.toggle('picking', selecting);
    get('saved-toolbar').querySelector('h2').textContent = selecting ? '비교할 매물 선택' : '관심 매물';
    start.hidden = cars.size < 2;
    start.textContent = selecting ? '취소' : '비교하기';
    if (!selecting) start.prepend(icon('compare'));
    get('compare-bar').hidden = !selecting;
    open.disabled = n < 2;
    open.textContent = n < 2 ? (n ? '1대 더 선택' : '2~3대 선택') : n + '대 비교하기';
    const tray = get('compare-picks');
    tray.replaceChildren();
    let hidden = n;
    for (const card of get('cards').querySelectorAll('[data-car]')) {
      const id = card.dataset.car;
      const active = selecting && !card.hidden;
      const picked = picks.has(id);
      if (active && picked) hidden--;
      const link = card.querySelector('.card-link');
      link.inert = active;
      card.classList.toggle('picked', active && picked);
      let control = card.querySelector('[data-compare]');
      if (!active) {
        control?.remove();
        continue;
      }
      if (!control) {
        control = button('', () => {
          if (picks.has(id)) picks.delete(id);
          else if (picks.size < 3) picks.set(id, card.querySelector('.vehicle-photo').cloneNode(true));
          else return;
          paintPicks();
        });
        control.dataset.compare = id;
        control.setAttribute('aria-label', [link.querySelector('h3').textContent, number(card.dataset), '비교 선택'].join(' '));
        card.append(control);
      }
      control.setAttribute('aria-pressed', String(picked));
      control.setAttribute('aria-disabled', String(!picked && n >= 3));
      const mark = text('span');
      if (picked) mark.append(icon('tick'));
      control.replaceChildren(mark);
    }
    for (const [id, photo] of picks) {
      const remove = button('', () => {
        picks.delete(id);
        paintPicks();
        (tray.querySelector('button') || start).focus({preventScroll:true});
      });
      remove.setAttribute('aria-label', cars.get(id).name + ' ' + number(cars.get(id)) + ' 선택 해제');
      remove.append(photo.cloneNode(true), icon('close'));
      tray.append(remove);
    }
    for (let i = n; i < 3; i++) {
      const slot = text('span');
      slot.append(icon('plus'));
      tray.append(slot);
    }
    const hint = hidden ? '목록 밖 ' + hidden + '대도 비교에 포함돼요.' : n === 3 ? '최대 3대까지 선택할 수 있어요.' : '비교할 차를 2~3대 골라주세요.';
    get('compare-status').textContent = n + '대 선택. ' + hint;
    get('list-title').textContent = selecting ? hint : filterKeys.some(key => current[key].length) ? '검색 결과' : '전체';
    get('count').hidden = selecting;
  }
  start.addEventListener('click', () => {
    selecting = !selecting;
    picks.clear();
    paintPicks();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && selecting && !document.querySelector('dialog[open]')) start.click();
  });

  // Read only the selected public pages. An inert template keeps their scripts, frames and photos unloaded.
  const unknown = '미확인';
  const pending = '검수 필요';
  const listingURL = car => new URL(car.car + '/', inventoryBase);
  async function readDetails(car, signal) {
    const response = await fetch(listingURL(car), {signal, referrerPolicy:'no-referrer', redirect:'error'});
    if (!response.ok) throw new Error('Listing unavailable');
    const template = document.createElement('template');
    template.innerHTML = await response.text();
    const root = template.content;
    const listing = root.querySelector('.summary [data-save]');
    const price = root.querySelector('.detail-price')?.firstChild?.textContent.replace(/[^0-9]/g, '');
    if (listing?.dataset.save !== car.car || !root.querySelector('#history-title') || Number(price) !== Number(car.price)) {
      throw new Error('Listing changed');
    }
    const specs = new Map();
    for (const key of root.querySelectorAll('.spec-table dt')) {
      const value = key.nextElementSibling?.textContent.trim();
      if (value) specs.set(key.textContent.trim(), value);
    }
    const repairs = Array.from(root.querySelectorAll('.part-repairs li'), el => el.textContent.trim().replace(/ \([WX]\)$/, ''));
    const review = Boolean(root.querySelector('#vehicle-options [data-option-review="pending"]'));
    const options = new Set(review ? [] : Array.from(root.querySelectorAll('#vehicle-options li'), el => el.textContent.trim()).filter(Boolean));
    return {specs, repairs, options, review};
  }

  const products = get('compare-products');
  const groups = get('compare-groups');
  const feedback = get('compare-feedback');
  const difference = get('compare-diff');
  const tabs = get('compare-tabs');
  let chosen = [], section = 'all', expanded = false, only = false, request;
  const sticky = typeof ResizeObserver === 'function' ? new ResizeObserver(entries => {
    const photo = entries[0].target;
    if (!photo.isConnected) return;
    const travel = Math.ceil(photo.getBoundingClientRect().bottom - products.getBoundingClientRect().top);
    dialog.style.setProperty('--travel', travel + 'px');
  }) : null;
  function productHeader() {
    const min = Math.min(...chosen.map(car => Number(car.price)));
    const same = chosen.every(car => Number(car.price) === min);
    dialog.style.setProperty('--vehicles', chosen.length);
    dialog.classList.toggle('three', chosen.length === 3);
    products.replaceChildren();
    for (const car of chosen) {
      const link = text('a');
      link.href = listingURL(car);
      link.hash = detailHash();
      link.target = '_blank';
      link.rel = 'noopener';
      link.setAttribute('aria-label', car.name + ' ' + number(car) + ' 상세 보기 (새 창)');
      const name = text('span', null, 'compare-name');
      name.append(text('span', car.name), icon('next'));
      const price = text('strong', format(car.price));
      price.append(text('small', '만 원'));
      const photo = picks.get(car.car).cloneNode(true);
      if (photo.tagName === 'IMG') photo.loading = 'eager';
      link.append(photo, name, price);
      if (!same) {
        const delta = car.price - min;
        link.append(text('span', delta ? '+' + format(delta) + '만 원' : '최저가', delta ? 'delta' : 'delta best'));
      }
      products.append(link);
    }
    sticky?.observe(products.querySelector('.vehicle-photo'));
  }
  const optionNames = new Map([
    ['후방카메라','후방 카메라'], ['통풍시트(운전석)','운전석 통풍'], ['열선시트(앞)','앞좌석 열선'],
    ['열선시트(뒤)','뒷좌석 열선'], ['스마트키','스마트키'], ['크루즈컨트롤','크루즈 컨트롤'],
    ['네비게이션','내비게이션'], ['후측방경보시스템(BSD/BSW)','후측방 경보'],
    ['전방감지센서','전방 감지 센서'], ['후방감지센서','후방 감지 센서'], ['차선이탈방지(LDWS)','차선 이탈 방지']
  ]);
  function repairList(items) {
    if (!items.length) return unknown;
    const detail = text('details', null, 'compare-parts');
    detail.open = section === 'history';
    const head = text('summary', items.length + '개 부위');
    head.append(icon('down'));
    const list = text('ul');
    for (const item of items) list.append(text('li', item));
    detail.append(head, list);
    return detail;
  }
  function chooseSection(key) {
    section = key;
    expanded = false;
    drawGroups();
    dialog.scrollTop = 0;
  }
  function drawGroups() {
    difference.setAttribute('aria-checked', String(only));
    for (const tab of tabs.children) tab.setAttribute('aria-pressed', String(tab.dataset.group === section));
    groups.replaceChildren();
    const all = section === 'all';
    const field = key => car => car.details?.specs.get(key);
    // Compare underlying values (including individual repair locations), not just their displayed counts.
    function row(label, read, render = value => value, metric) {
      const values = chosen.map(car => read(car) || unknown);
      const valuesEqual = values.every(value => JSON.stringify(value) === JSON.stringify(values[0]));
      if (only && valuesEqual) return null;
      const item = text('div', null, 'compare-row');
      const title = text('dt', label);
      item.append(title);
      const numbers = metric && chosen.map(car => car[metric] === '' || car[metric] == null ? NaN : Number(car[metric]));
      const range = metric && Math.max(...numbers) - Math.min(...numbers);
      if (range > 0) {
        const suffix = metric === 'year' ? '년' : 'km';
        title.append(text('small', (chosen.length === 3 ? '최대 ' : '') + format(range) + suffix + ' 차이'));
      }
      values.forEach((value, i) => {
        const cell = text('dd');
        const content = value === unknown || value === pending || value === '미기재' ? text('span', value, 'unverified') : render(value);
        cell.append(text('span', chosen[i].name + ' ' + label + ' ', 'sr-only'), content);
        if (metric === 'km' && range > 0) {
          const bar = text('span', null, 'mileage-bar');
          const fill = text('span', null, numbers[i] === Math.min(...numbers) ? 'shortest' : '');
          fill.style.width = numbers[i] / Math.max(...numbers) * 100 + '%';
          bar.setAttribute('aria-hidden','true');
          bar.append(fill);
          cell.append(bar);
        }
        item.append(cell);
      });
      return item;
    }
    function block(key, label, source, rows, note, action) {
      if (!all && section !== key) return;
      const shown = rows.filter(Boolean);
      if (!shown.length && all) return;
      const group = text('section', null, 'compare-section');
      const head = text('div', null, 'compare-label');
      head.append(text('h3', label));
      if (source) head.append(text('small', source));
      if (all && key === 'basic') {
        const more = button('더보기', () => {
          chooseSection(key);
          tabs.querySelector('[data-group=basic]').focus({preventScroll:true});
        });
        more.append(icon('next'));
        head.append(more);
      }
      group.append(head);
      if (shown.length) {
        const list = text('dl');
        list.append(...shown);
        group.append(list);
        if (action) group.append(action);
        if (note) group.append(text('p', note, 'compare-note'));
      } else {
        const missing = key === 'options' && !chosen.some(car => car.details?.review || car.details?.options.size);
        group.append(text('p', missing ? '등록된 옵션 정보가 없어요.' : '비교할 항목에 차이가 없어요.', 'compare-note'));
      }
      groups.append(group);
    }
    const flag = value => value === '있음' ? text('span', value, 'compare-alert') : value;
    const quantity = value => {
      const result = text('span', value.number);
      result.append(text('span', value.unit, 'compare-unit'));
      return result;
    };
    block('basic', '기본 정보', '', [
      row('연식', car => car.year && {number:String(car.year), unit:'년식'}, quantity, 'year'),
      row('주행거리', car => car.km != null && car.km !== '' && {number:format(car.km), unit:'km'}, quantity, 'km'),
      row('연료', car => car.fuel),
      ...all ? [] : [
        row('최초 등록', field('최초 등록')), row('트림', car => car.trim), row('차종', car => car.body),
        row('변속기', field('변속기')), row('색상', field('차량 색상')), row('승차 정원', field('승차 정원')),
        row('동력원', field('동력원')), row('매물번호', number)
      ]
    ]);
    block('history', '사고·수리 이력', '성능기록부 기준', [
      row('사고 이력', field('사고이력'), flag),
      row('단순 수리', field('단순수리'), flag),
      row('교환·판금·용접', car => car.details?.repairs.length ? car.details.repairs : unknown, repairList)
    ], all ? '' : '단순 수리는 사고 이력과 별도로 기록돼요. 미확인은 기록부에서 확인되지 않은 항목이에요.');
    const liens = [row('압류', field('압류'), flag), row('저당', field('저당'), flag)];
    if (!all && liens.some(Boolean)) liens.push(row('기준 시각', car => field('압류·저당 기준 시각')(car)?.split(' (')[0]));
    block('lien', '압류·저당', '매물 정보 기준', liens,
      all ? '' : '등록 상태는 바뀔 수 있어요. 계약 전에 최신 원부를 확인해 주세요.');
    if (all || section === 'options') {
      const available = new Set(chosen.flatMap(car => [...(car.details?.options || [])]));
      const keys = [...new Set([...optionNames.keys(), ...available])].filter(key => available.has(key));
      const listed = keys.map(key => row(optionNames.get(key) || key, car => {
        if (car.details?.review) return pending;
        const options = car.details?.options;
        return !options?.size ? unknown : options.has(key) ? '있음' : '미기재';
      }, value => {
        const yes = text('span', value, 'compare-equipped');
        yes.prepend(icon('tick'));
        return yes;
      })).filter(Boolean);
      const hasReview = chosen.some(car => car.details?.review);
      if (hasReview) {
        const status = row('검수 상태', car => car.details ? (car.details.review ? pending : '등록 정보') : unknown);
        if (status) listed.unshift(status);
      }
      const fold = all && listed.length > 6 && button(expanded ? '옵션 접기' : '옵션 ' + listed.length + '개 모두 보기', () => {
        expanded = !expanded;
        drawGroups();
        const control = groups.querySelector('.compare-fold');
        control.focus({preventScroll:true});
        if (!expanded) control.scrollIntoView({block:'center'});
      }, 'compare-fold');
      if (fold) fold.setAttribute('aria-expanded', String(expanded));
      block('options', all && !expanded ? '주요 옵션' : '차량 옵션', '매물 상세 기준',
        all && !expanded ? listed.slice(0, 6) : listed, hasReview
          ? '검수가 필요한 차량은 옵션 비교에서 제외했어요. 장착 여부는 상담할 때 확인해 주세요.'
          : '미기재 옵션은 장착 여부를 확인해 주세요.', fold);
    }
    if (!groups.childElementCount) groups.append(text('p', '비교할 항목에 차이가 없어요.', 'compare-note'));
  }
  async function load() {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), 12000);
    feedback.textContent = '상세 정보를 확인하고 있어요.';
    groups.setAttribute('aria-busy', 'true');
    const results = await Promise.allSettled(chosen.map(car => readDetails(car, controller.signal)));
    clearTimeout(timeout);
    if (request !== controller || !dialog.open) return;
    const failed = [];
    results.forEach((result, i) => {
      chosen[i].details = result.value;
      if (result.status === 'rejected') failed.push(chosen[i].name);
    });
    feedback.replaceChildren();
    if (failed.length) {
      feedback.append(failed.join(', ') + ' 상세 정보를 확인할 수 없어요. 가격과 판매 여부를 다시 확인해 주세요. ',
        button('다시 시도', load));
    }
    groups.removeAttribute('aria-busy');
    drawGroups();
  }
  open.addEventListener('click', () => {
    if (!selecting || picks.size < 2 || dialog.open) return;
    chosen = [...picks.keys()].map(id => ({...cars.get(id)}));
    only = false;
    productHeader();
    chooseSection('all');
    dialog.showModal();
    dialog.scrollTop = 0;
    load();
  });
  dialog.addEventListener('close', () => {
    request?.abort();
    request = null;
    sticky?.disconnect();
    chosen = [];
    groups.replaceChildren();
    products.replaceChildren();
  });
  difference.addEventListener('click', () => {
    only = !only;
    drawGroups();
    dialog.scrollTop = 0;
  });
  tabs.addEventListener('click', event => {
    const tab = event.target.closest('[data-group]');
    if (tab) chooseSection(tab.dataset.group);
  });

  function show(enabled) {
    document.body.classList.toggle('saved-ready', enabled);
    get('saved-toolbar').hidden = !enabled;
  }
  function sync(enabled, available, query) {
    cars = available;
    if (!enabled || cars.size < 2) selecting = false;
    for (const id of picks.keys()) {
      if (!selecting || !cars.has(id)) {
        picks.delete(id);
        dialog.close();
      }
    }
    if (enabled) {
      filters(query);
      paintPicks();
    } else {
      document.body.classList.remove('picking');
      get('compare-bar').hidden = true;
      get('count').hidden = false;
      filter.close();
      for (const control of get('cards').querySelectorAll('[data-compare]')) {
        const card = control.closest('.card');
        card.querySelector('.card-link').inert = false;
        card.classList.remove('picked');
        control.remove();
      }
    }
  }
  return {show, sync, reset};
};
