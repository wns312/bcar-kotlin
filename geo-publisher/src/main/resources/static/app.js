(() => {
  const select = (query) => document.querySelector(query);
  const selectAll = (query) => [...document.querySelectorAll(query)];
  const storageKey = 'bcar-geo-preview-saved-v1';
  const searchForm = select('#search-form');
  const initialCards = selectAll('[data-car]');
  const resultsStatus = select('#results-status');
  const notice = select('.toast');
  let saved = new Set();
  const currentListing = document.body.dataset.vehicle;
  const params = () => new URLSearchParams(location.search);
  const isSavedView = () => Boolean(searchForm) && params().get('view') === 'saved';
  const page = () => currentListing ? 'detail' : !searchForm ? 'home' : isSavedView() ? 'saved' : 'inventory';
  const visitKey = 'bcar-geo-visit-v2';
  const providers = [
    ['naver', 'search', 'naver.com', 'naver.me'],
    ['gemini', 'ai', 'gemini.google.com', 'bard.google.com'], ['claude', 'ai', 'claude.ai'],
    ['copilot', 'ai', 'copilot.microsoft.com'], ['pickle', 'referral'],
    ['google', 'search', 'google.com', 'google.co.kr'],
    ['daum', 'search', 'daum.net'], ['bing', 'search', 'bing.com'],
    ['kakao', 'social', 'kakao.com', 'kakao.link'], ['instagram', 'social', 'instagram.com'],
    ['facebook', 'social', 'facebook.com', 'fb.com'], ['youtube', 'social', 'youtube.com', 'youtu.be'],
    ['chatgpt', 'ai', 'chatgpt.com', 'chat.openai.com'], ['perplexity', 'ai', 'perplexity.ai']
  ];
  let activeVisit;
  let firstEvent = true;

  function providerFor(host) {
    return providers.find(([, , ...domains]) => domains.some(domain => host === domain || host.endsWith('.' + domain)));
  }

  function attribution() {
    const query = params();
    const source = query.get('utm_source')?.toLowerCase();
    const medium = query.get('utm_medium')?.toLowerCase();
    const code = query.get('utm_campaign')?.toLowerCase();
    if (source || medium || code) {
      const aliases = {cpc: 'cpc', ppc: 'cpc', paid: 'cpc', display: 'display', social: 'social', organic: 'search',
        search: 'search', email: 'email', referral: 'referral', qr: 'qr', ai: 'ai'};
      const tagged = providers.find(([key]) => key === source) ?? providerFor(source ?? '');
      return {
        channel: tagged?.[0] ?? 'other',
        medium: Object.hasOwn(aliases, medium) ? aliases[medium] : tagged?.[1] === 'ai' ? 'ai' : 'campaign',
        campaign: validCampaign(code) ? code : undefined
      };
    }
    if (query.has('gclid')) return {channel: 'google', medium: 'cpc'};
    if (query.has('n_media') && query.has('n_ad')) return {channel: 'naver', medium: 'cpc'};
    if (!document.referrer) return;
    const referrer = new URL(document.referrer);
    if (referrer.origin === location.origin) return;
    if (/^(?:m\.)?(?:blog|cafe)\.naver\.com$/.test(referrer.hostname)) return {channel: 'naver', medium: 'referral'};
    const match = providerFor(referrer.hostname);
    return match ? {channel: match[0], medium: match[1]} : {channel: 'external', medium: 'referral'};
  }

  function storedVisit() {
    try {
      const raw = sessionStorage.getItem(visitKey);
      if (!raw || raw.length > 400) return;
      const {last, visit} = JSON.parse(raw);
      // Only forward metadata from the fixed schema, even if tab storage was changed.
      if (!Number.isSafeInteger(last) || !Number.isInteger(visit?.step) || visit.step < 1 || visit.step >= 1e9 ||
          typeof visit.id !== 'string' ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(visit.id) ||
          !['home', 'inventory', 'saved', 'detail'].includes(visit.entryPage) ||
          (visit.entryPage === 'detail'
            ? typeof visit.entryListing !== 'string' || !/^[a-z][a-z0-9]{5,23}$/.test(visit.entryListing)
            : visit.entryListing !== undefined) ||
          (!['direct', 'other', 'external'].includes(visit.channel) && !providers.some(([key]) => key === visit.channel)) ||
          !['unknown', 'search', 'social', 'referral', 'ai', 'cpc', 'display', 'email', 'qr', 'campaign'].includes(visit.medium) ||
          (visit.campaign !== undefined && !validCampaign(visit.campaign))) return;
      const {id, step, entryPage, entryListing, channel, medium, campaign} = visit;
      return {last, visit: {id, step, entryPage, entryListing, channel, medium, campaign}};
    } catch { /* Use the page's in-memory visit when tab storage is unavailable. */ }
  }

  function validCampaign(code) {
    return typeof code === 'string' && /^bcar-[a-z][a-z0-9_-]{0,23}$/.test(code) && !/\d{5}/.test(code);
  }

  function visitForEvent() {
    const now = Date.now();
    activeVisit = storedVisit() ?? activeVisit;
    const entry = firstEvent && attribution();
    const newNavigation = entry && performance.getEntriesByType('navigation')[0]?.type === 'navigate';
    firstEvent = false;
    if (!activeVisit || now < activeVisit.last || now - activeVisit.last >= 30 * 60 * 1000 || newNavigation) {
      activeVisit = {visit: {
        id: crypto.randomUUID(), step: 0, entryPage: page(), entryListing: currentListing,
        ...(entry || {channel: 'direct', medium: 'unknown'})
      }};
    }
    activeVisit.last = now;
    activeVisit.visit.step++;
    try { sessionStorage.setItem(visitKey, JSON.stringify(activeVisit)); } catch {}
    return activeVisit.visit;
  }

  function recordEvent(name, listingId = currentListing, detail) {
    if (!document.body.hasAttribute('data-geo-events') || !globalThis.crypto?.randomUUID) return;
    try {
      const visit = visitForEvent();
      const body = JSON.stringify({id: crypto.randomUUID(), version: 2, name, page: page(), listingId, detail, visit});
      fetch('/api/events', {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body, keepalive: true, referrerPolicy: 'no-referrer'
      }).catch(() => {});
      return visit;
    } catch { /* Analytics must not block browsing or submission. */ }
  }

  const recordView = () => recordEvent(currentListing ? 'listing_view' : 'page_view');
  recordView();
  window.addEventListener('pageshow', event => { if (event.persisted) recordView(); });
  document.addEventListener('click', event => {
    const link = event.target.closest('a[href]:not(.skip)');
    if (!link) return;
    if (link.closest('[data-inspection-available]')) {
      recordEvent('inspection_open');
      return;
    }
    const listing = link.pathname.match(/^\/cars\/([a-z][a-z0-9]{5,23})\/$/);
    if (listing) recordEvent('listing_click', listing[1], link.matches('.card-link') ? 'card' : 'feature');
    else if (link.pathname === '/cars/') recordEvent('navigation', currentListing, link.matches('.nav-saved') ? 'saved' : 'inventory');
    else if (link.pathname === '/' && !link.hash) recordEvent('navigation', currentListing, 'home');
  });
  const inspection = select('[data-inspection-available]');
  if (inspection && 'IntersectionObserver' in window) {
    const observer = new IntersectionObserver((entries) => {
      if (entries.some(entry => entry.isIntersecting)) {
        recordEvent('inspection_view');
        observer.disconnect();
      }
    });
    observer.observe(inspection);
  }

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

  function paintNav() {
    const savedView = isSavedView();
    const home = document.body.classList.contains('home-page');
    document.body.classList.toggle('saved', savedView);
    for (const link of selectAll('.header-inner nav a')) {
      const active = !home && savedView === link.classList.contains('nav-saved');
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
      reset.addEventListener('click', () => {
        updateQuery({q: '', budget: '', km: '', kind: ''});
        recordEvent('filter_reset');
      });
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
      recordEvent(saved.has(id) ? 'favorite_add' : 'favorite_remove', id);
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
      const found = initialCards.filter(card => !card.hidden).length;
      recordEvent('search_submit', undefined, found === 0 ? 'none' : found < 10 ? 'few' : 'many');
    });
    for (const chip of selectAll('[data-kind]')) {
      chip.addEventListener('click', () => {
        updateQuery({kind: chip.dataset.kind});
        const kinds = {'': 'all', '세단': 'sedan', SUV: 'suv', '경차': 'compact', '전기': 'electric'};
        recordEvent('filter_change', undefined, kinds[chip.dataset.kind]);
      });
    }
    select('#sort').addEventListener('change', (event) => {
      const value = event.target.value;
      updateQuery({sort: value === 'recent' ? '' : value});
      recordEvent('sort_change', undefined, value);
    });
    window.addEventListener('popstate', () => { renderInventory(); recordView(); });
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
  const consultMessage = select('#consult-message');
  const consultVehicle = select('#consult-vehicle');
  const consultContact = select('#consult-contact');
  const consultFeedback = select('#consult-feedback');
  const consultSubmit = consultForm.querySelector('button[type="submit"]');
  const inbox = consultForm.dataset.inbox;
  let lastAttempt;
  let submitting = false;

  consult.addEventListener('close', () => recordEvent('consultation_close'));
  consultVehicle.addEventListener('change', () => {
    if (consultVehicle.value) recordEvent('consultation_select', consultVehicle.value);
  });
  if (inbox) consultMessage.maxLength = 1500;
  consultContact?.addEventListener('input', () => consultContact.setCustomValidity(''));
  consultMessage.addEventListener('input', () => consultMessage.setCustomValidity(''));
  selectAll('[data-consult]').forEach((button) => {
    button.addEventListener('click', () => {
      if (!lastAttempt && !submitting) {
        consultForm.reset();
        consultMessage.setCustomValidity('');
        consultContact?.setCustomValidity('');
        setConsultFeedback('');
        if (currentListing) consultVehicle.value = currentListing;
        select('#consult-heading').textContent = '구매 상담';
        select('.dialog-description').textContent = '상담할 매물을 고르고 궁금한 점을 적어 주세요.';
        consultForm.hidden = false;
        consultResult.hidden = true;
      }
      consult.showModal();
      const placement = button.matches('.header-contact') ? 'header' : currentListing ? 'summary' : 'hero';
      recordEvent('consultation_open', currentListing, placement);
    });
  });

  consultForm.addEventListener('submit', async (event) => {
    const message = consultMessage.value.trim();
    if (!message) {
      event.preventDefault();
      consultMessage.setCustomValidity('문의 내용을 적어 주세요.');
      consultMessage.reportValidity();
      return;
    }
    consultMessage.value = message;
    if (consultForm.method === 'post') {
      recordEvent('consultation_submit', consultVehicle.value);
      return;
    }

    event.preventDefault();
    const listing = consultVehicle.selectedOptions[0];
    if (inbox) {
      const contact = consultContact.value.trim();
      const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(contact);
      const phone = /^[0-9+(). -]{7,40}$/u.test(contact) && contact.replace(/\D/g, '').length >= 7;
      if (!email && !phone) {
        consultContact.setCustomValidity('답변받을 수 있는 전화번호 또는 이메일을 입력해 주세요.');
        consultContact.reportValidity();
        return;
      }
      await receiveConsultation(listing.value, contact, message);
      return;
    }
    recordEvent('consultation_submit', listing.value);
    showConsultResult('상담 내용 미리보기', '검토용 상담 내용입니다.', [
      ['상담 차량', listing.dataset.name], ['매물번호', listing.value], ['문의 내용', message]
    ]);
  });

  function setConsultFeedback(message) {
    consultFeedback.textContent = message;
    consultFeedback.hidden = !message;
  }

  function showConsultResult(title, description, rows) {
    const summary = select('.consult-summary');
    summary.replaceChildren();
    for (const [key, value] of rows) {
      const row = document.createElement('p');
      const label = document.createElement('span');
      const result = document.createElement('strong');
      label.textContent = key;
      result.textContent = value;
      row.append(label, result);
      summary.append(row);
    }
    select('#consult-heading').textContent = title;
    select('.dialog-description').textContent = description;
    consultForm.hidden = true;
    consultResult.hidden = false;
    if (consult.open) consultResult.querySelector('button').focus();
  }

  async function receiveConsultation(listingId, contact, message) {
    if (submitting) return;
    if (!globalThis.crypto?.randomUUID) {
      setConsultFeedback('이 주소에서는 상담을 접수할 수 없습니다.');
      return;
    }
    const body = JSON.stringify({listingId, contact, message});
    if (lastAttempt?.body !== body) lastAttempt = {body, id: crypto.randomUUID()};
    setConsultFeedback('상담을 접수하고 있습니다.');
    submitting = consultSubmit.disabled = consultVehicle.disabled = consultMessage.readOnly = consultContact.readOnly = true;
    const visit = recordEvent('consultation_submit', listingId);
    try {
      const response = await fetch(inbox, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'Idempotency-Key': lastAttempt.id,
          ...(visit ? {'X-Geo-Visit': JSON.stringify(visit)} : {})},
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(12000)
      });
      const result = await response.json();
      if (!response.ok || !/^BCAR-[0-9A-F]{16}$/.test(result.receipt)) {
        if (result.error === 'unknown_listing') {
          recordEvent('consultation_failed', listingId, 'unavailable');
          setConsultFeedback('현재 매물에 문의할 수 없습니다. 매물 목록에서 다시 선택해 주세요.');
          return;
        }
        throw new Error('Consultation receipt unavailable');
      }
      lastAttempt = undefined;
      consultForm.reset();
      showConsultResult('상담이 접수되었습니다', 'BCAR가 남겨주신 연락처로 답변드립니다.', [['접수번호', result.receipt]]);
    } catch {
      recordEvent('consultation_failed', listingId, 'unconfirmed');
      setConsultFeedback('접수 결과를 확인하지 못했습니다. 같은 내용으로 다시 눌러 확인해 주세요.');
    } finally {
      submitting = consultSubmit.disabled = consultVehicle.disabled = consultMessage.readOnly = consultContact.readOnly = false;
    }
  }

  const thumbnails = selectAll('[data-photo-index]');
  if (thumbnails.length > 1) {
    const photoFrames = selectAll('#gallery-photo, #dialog-photo');
    const photoCounts = selectAll('[data-photo-count]');
    let photoIndex = 0;

    function showPhoto(index) {
      const next = (index + thumbnails.length) % thumbnails.length;
      if (next === photoIndex) return;
      thumbnails[photoIndex].setAttribute('aria-pressed', 'false');
      photoIndex = next;
      recordEvent('photo_change');
      const thumbnail = thumbnails[photoIndex];
      thumbnail.setAttribute('aria-pressed', 'true');
      for (const frame of photoFrames) {
        const photo = thumbnail.firstElementChild.cloneNode(true);
        photo.removeAttribute('loading');
        frame.replaceChildren(photo);
      }
      for (const count of photoCounts) count.textContent = (photoIndex + 1) + ' / ' + thumbnails.length;

      const strip = thumbnail.parentElement;
      const stripBounds = strip.getBoundingClientRect();
      const thumbBounds = thumbnail.getBoundingClientRect();
      if (thumbBounds.left < stripBounds.left) strip.scrollLeft += thumbBounds.left - stripBounds.left;
      if (thumbBounds.right > stripBounds.right) strip.scrollLeft += thumbBounds.right - stripBounds.right;
    }

    for (const thumbnail of thumbnails) {
      thumbnail.addEventListener('click', () => showPhoto(Number(thumbnail.dataset.photoIndex)));
    }
    for (const button of selectAll('[data-photo-step]')) {
      button.addEventListener('click', () => showPhoto(photoIndex + Number(button.dataset.photoStep)));
    }
    for (const gallery of selectAll('.detail-visual, #photo-dialog')) {
      gallery.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        showPhoto(photoIndex + (event.key === 'ArrowLeft' ? -1 : 1));
      });
    }
  }

  select('#photo-dialog')?.addEventListener('close', () => recordEvent('gallery_close'));
  select('#zoom')?.addEventListener('click', () => {
    select('#photo-dialog').showModal();
    recordEvent('gallery_open');
  });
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
