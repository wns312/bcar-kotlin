(() => {
  const select = (query) => document.querySelector(query);
  const selectAll = (query) => [...document.querySelectorAll(query)];
  const backToTop = select('.back-to-top');
  if (backToTop) {
    const showBackToTop = () => { backToTop.hidden = window.scrollY < window.innerHeight; };
    window.addEventListener('scroll', showBackToTop, {passive: true});
    window.addEventListener('resize', showBackToTop);
    showBackToTop();
    backToTop.addEventListener('click', () => {
      select('.site-header .brand').focus({preventScroll: true});
      window.scrollTo({top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'});
    });
  }

  const storageKey = 'bcar-geo-preview-saved-v1';
  const savedPricesKey = 'bcar-saved-prices-v1';
  const searchForm = select('#search-form');
  const themePage = document.body.dataset.themePage;
  const initialCards = selectAll('[data-car]');
  const resultsStatus = select('#results-status');
  const notice = select('.toast');
  let saved = new Set();
  const savedPrices = new Map();
  const currentListing = document.body.dataset.vehicle;
  const params = () => new URLSearchParams(location.search);
  const isSavedView = () => Boolean(searchForm) && params().get('view') === 'saved';
  const page = () => currentListing ? 'detail' : !searchForm && !themePage ? 'home' : isSavedView() ? 'saved' : 'inventory';
  const visitorKey = 'bcar-browser-v1';
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  const visitKey = 'bcar-geo-visit-v2';
  const providers = [
    // Specific services must precede their parent domains.
    ['chatgpt', 'ai', 'chatgpt.com', 'chat.openai.com'],
    ['naver_blog', 'referral', 'blog.naver.com', 'blog.me'], ['naver_cafe', 'referral', 'cafe.naver.com'],
    ['naver_post', 'referral', 'post.naver.com'], ['naver_map', 'referral', 'map.naver.com'],
    ['naver_place', 'referral', 'place.naver.com'], ['naver_kin', 'referral', 'kin.naver.com'],
    ['daum_cafe', 'referral', 'cafe.daum.net'],
    ['kakaotalk', 'social', 'talk.kakao.com', 'open.kakao.com', 'pf.kakao.com', 'sharer.kakao.com', 'kakao.link'],
    ['kakaostory', 'social', 'story.kakao.com'], ['tistory', 'referral', 'tistory.com'],
    ['brunch', 'referral', 'brunch.co.kr'], ['daangn', 'referral', 'daangn.com', 'karrotmarket.com'],
    ['bobaedream', 'referral', 'bobaedream.co.kr'], ['encar', 'referral', 'encar.com'],
    ['kbchachacha', 'referral', 'kbchachacha.com'], ['kcar', 'referral', 'kcar.com'],
    ['heydealer', 'referral', 'heydealer.com'], ['danawa_auto', 'referral', 'auto.danawa.com'],
    ['thebestcar', 'referral', 'thebestcar.kr'], ['kyocharo', 'referral', 'kyocharo.com'],
    ['clien', 'referral', 'clien.net'], ['fmkorea', 'referral', 'fmkorea.com'],
    ['dcinside', 'referral', 'dcinside.com'], ['ppomppu', 'referral', 'ppomppu.co.kr'],
    ['clovax', 'ai', 'clova-x.naver.com'], ['notebooklm', 'ai', 'notebooklm.google.com'], ['wrtn', 'ai', 'wrtn.ai'],
    ['mistral', 'ai', 'chat.mistral.ai'], ['poe', 'ai', 'poe.com'], ['you', 'ai', 'you.com'],
    ['genspark', 'ai', 'genspark.ai'], ['felo', 'ai', 'felo.ai'], ['meta_ai', 'ai', 'meta.ai'],
    ['kimi', 'ai', 'kimi.com', 'kimi.moonshot.cn'], ['qwen', 'ai', 'chat.qwen.ai'],
    ['openai', 'referral', 'openai.com'], ['anthropic', 'referral', 'anthropic.com'],
    ['brave', 'search', 'search.brave.com'], ['yandex', 'search', 'yandex.ru', 'yandex.com'],
    ['baidu', 'search', 'baidu.com'], ['ecosia', 'search', 'ecosia.org'], ['meta', 'social', 'meta.com'],
    ['line', 'social', 'line.me', 'line-apps.com'], ['telegram', 'social', 't.me', 'telegram.me', 'telegram.org'],
    ['whatsapp', 'social', 'whatsapp.com', 'wa.me'],
    ['pinterest', 'social', 'pinterest.com', 'pinterest.co.kr', 'pin.it'],
    ['discord', 'social', 'discord.com', 'discord.gg'], ['slack', 'social', 'slack.com'],
    ['wechat', 'social', 'weixin.qq.com', 'wechat.com'], ['snapchat', 'social', 'snapchat.com'],
    ['naver', 'search', 'naver.com', 'naver.me'],
    ['gemini', 'ai', 'gemini.google.com', 'bard.google.com'], ['claude', 'ai', 'claude.ai'],
    ['copilot', 'ai', 'copilot.microsoft.com'], ['pickle', 'referral'],
    ['google', 'search', 'google.com', 'google.co.kr', 'google.co.jp', 'google.co.uk'],
    ['daum', 'search', 'daum.net'], ['bing', 'search', 'bing.com'], ['duckduckgo', 'search', 'duckduckgo.com'],
    ['yahoo', 'search', 'search.yahoo.com', 'search.yahoo.co.jp'], ['nate', 'search', 'search.nate.com'],
    ['zum', 'search', 'zum.com'], ['kakao', 'social', 'kakao.com', 'kakaocorp.com'],
    ['instagram', 'social', 'instagram.com'], ['facebook', 'social', 'facebook.com', 'fb.com', 'fb.me'],
    ['youtube', 'social', 'youtube.com', 'youtu.be'], ['x', 'social', 'x.com', 'twitter.com', 't.co'],
    ['threads', 'social', 'threads.net', 'threads.com'], ['band', 'social', 'band.us'],
    ['reddit', 'social', 'reddit.com'], ['linkedin', 'social', 'linkedin.com', 'lnkd.in'],
    ['tiktok', 'social', 'tiktok.com'], ['grok', 'ai', 'grok.com'], ['deepseek', 'ai', 'deepseek.com'],
    ['perplexity', 'ai', 'perplexity.ai']
  ];
  let activeVisit;
  let firstEvent = true;

  function providerFor(host) {
    return providers.find(([, , ...domains]) => domains.some(domain => host === domain || host.endsWith('.' + domain)));
  }

  function validHost(value) {
    return typeof value === 'string' && value.length <= 96 && !/\d{5}/.test(value)
      && !/(?:^|\.)(?:local|localhost|internal|lan|cloudflareaccess\.com)$/.test(value)
      && /^(?:[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\.)+[a-z]{2,24}$/.test(value);
  }

  function validTag(value) {
    return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value) && !/\d{5}/.test(value);
  }

  function externalHost() {
    if (!document.referrer) return;
    try {
      const ref = new URL(document.referrer);
      if (!['http:', 'https:'].includes(ref.protocol) || ref.hostname.replace(/^www\./, '') === location.hostname.replace(/^www\./, '')) return;
      const host = ref.hostname.replace(/^www\./, '');
      if (validHost(host)) return host;
    } catch { /* Ignore non-URL referrers from embedded browsers. */ }
  }

  // Click IDs may identify an individual. Retain only the platform and medium.
  function clickSource(query) {
    if (['gclid', 'gbraid', 'wbraid', 'dclid'].some(key => query.get(key))) return 'google';
    if (query.get('n_media') && query.get('n_ad')) return 'naver';
    for (const [key, channel] of [['msclkid', 'bing'], ['ttclid', 'tiktok'], ['twclid', 'x'],
      ['li_fat_id', 'linkedin'], ['ScCid', 'snapchat'], ['yclid', 'yandex']]) {
      if (query.get(key)) return channel;
    }
  }

  function attribution() {
    const query = params();
    const source = query.get('utm_source')?.toLowerCase();
    const medium = query.get('utm_medium')?.toLowerCase();
    const code = query.get('utm_campaign')?.toLowerCase();
    const sourceTag = validTag(source) || validHost(source) ? source : undefined;
    const mediumTag = validTag(medium) ? medium : undefined;
    const campaign = validCampaign(code) ? code : undefined;
    const referrerHost = externalHost();
    const ad = clickSource(query);
    // fbclid can accompany an unpaid share and doesn't distinguish Instagram from Facebook.
    const meta = !sourceTag && !ad && !referrerHost && query.get('fbclid');
    if (!sourceTag && !mediumTag && !campaign && !ad && !meta && !referrerHost) return;

    const aliases = {fb: 'facebook', ig: 'instagram', twitter: 'x', yt: 'youtube', kakao_talk: 'kakaotalk',
      katalk: 'kakaotalk', naverblog: 'naver_blog', navercafe: 'naver_cafe', karrot: 'daangn',
      clova_x: 'clovax', chat_gpt: 'chatgpt', gpt: 'chatgpt', bing_chat: 'copilot', perplexity_ai: 'perplexity'};
    const normalized = sourceTag?.replaceAll('-', '_');
    const sourceKey = Object.hasOwn(aliases, normalized) ? aliases[normalized] : normalized;
    const provider = sourceTag ? providers.find(([key]) => key === sourceKey) ?? providerFor(sourceTag)
      : referrerHost && providerFor(referrerHost);
    const channel = sourceTag ? provider?.[0] ?? 'other' : ad ?? provider?.[0] ?? (meta ? 'meta' : referrerHost ? 'external' : 'other');
    const types = {cpc: 'cpc', ppc: 'cpc', paid: 'cpc', paid_search: 'cpc', paid_social: 'display', display: 'display',
      banner: 'display', social: 'social', organic_social: 'social', organic: 'search', search: 'search', email: 'email',
      newsletter: 'email', referral: 'referral', qr: 'qr', ai: 'ai'};
    const defaultType = /^(?:m\.)?(?:blog|cafe|post)\.naver\.com$/.test(sourceTag ?? referrerHost) ? 'referral'
      : /^(?:mail|outlook)\./.test(sourceTag ?? referrerHost) ? 'email' : provider?.[1];
    return {
      channel, sourceTag, mediumTag, campaign, referrerHost,
      signal: sourceTag ? 'utm' : ad || meta ? 'ad' : referrerHost ? 'referral' : 'utm',
      medium: Object.hasOwn(types, mediumTag) ? types[mediumTag] : ad ? 'cpc' : meta ? 'social'
        : mediumTag ? 'campaign' : defaultType ?? (sourceTag || campaign ? 'campaign' : 'referral')
    };
  }

  function storedVisit() {
    try {
      const raw = sessionStorage.getItem(visitKey);
      if (!raw || raw.length > 720) return;
      const {last, visit} = JSON.parse(raw);
      // Only forward metadata from the fixed schema, even if tab storage was changed.
      if (!Number.isSafeInteger(last) || !Number.isInteger(visit?.step) || visit.step < 1 || visit.step >= 1e9 ||
          typeof visit.id !== 'string' ||
          !uuid.test(visit.id) ||
          !['home', 'inventory', 'saved', 'detail'].includes(visit.entryPage) ||
          (visit.entryPage === 'detail'
            ? typeof visit.entryListing !== 'string' || !/^[a-z][a-z0-9]{5,23}$/.test(visit.entryListing)
            : visit.entryListing !== undefined) ||
          (!['direct', 'other', 'external'].includes(visit.channel) && !providers.some(([key]) => key === visit.channel)) ||
          !['unknown', 'app', 'search', 'social', 'referral', 'ai', 'cpc', 'display', 'email', 'qr', 'campaign'].includes(visit.medium) ||
          (visit.sourceTag !== undefined && !validTag(visit.sourceTag) && !validHost(visit.sourceTag)) ||
          (visit.mediumTag !== undefined && !validTag(visit.mediumTag)) ||
          (visit.referrerHost !== undefined && !validHost(visit.referrerHost)) ||
          (visit.signal !== undefined && !['utm', 'ad', 'referral', 'direct'].includes(visit.signal)) ||
          (visit.campaign !== undefined && !validCampaign(visit.campaign))) return;
      const {id, visitorId, step, entryPage, entryListing, channel, medium, campaign, sourceTag, mediumTag, referrerHost, signal} = visit;
      if (visitorId !== undefined && (typeof visitorId !== 'string' || !uuid.test(visitorId))) return;
      return {last, visit: {id, visitorId, step, entryPage, entryListing, channel, medium, campaign, sourceTag, mediumTag, referrerHost, signal}};
    } catch { /* Use the page's in-memory visit when tab storage is unavailable. */ }
  }

  function validCampaign(code) {
    return typeof code === 'string' && /^bcar-[a-z][a-z0-9_-]{0,23}$/.test(code) && !/\d{5}/.test(code);
  }

  function browserId(now) {
    try {
      const saved = JSON.parse(localStorage.getItem(visitorKey));
      const lifetime = 30 * 86400000;
      if (typeof saved?.id === 'string' && uuid.test(saved.id) && Number.isFinite(saved.created) &&
          saved.created <= now && now - saved.created < lifetime) return saved.id;
      const id = crypto.randomUUID();
      localStorage.setItem(visitorKey, JSON.stringify({id, created: now}));
      return id;
    } catch { return undefined; }
  }

  function visitForEvent() {
    const now = Date.now();
    activeVisit = storedVisit() ?? activeVisit;
    const visitorId = browserId(now);
    const entry = firstEvent && attribution();
    const newNavigation = entry && performance.getEntriesByType('navigation')[0]?.type === 'navigate';
    firstEvent = false;
    if (!activeVisit || activeVisit.visit.visitorId !== visitorId || now < activeVisit.last ||
        now - activeVisit.last >= 30 * 60 * 1000 || newNavigation) {
      // The app is a fallback on visit creation, never a reason to restart a visit.
      const app = document.body.dataset.geoApp;
      const fallback = app && providers.some(([key]) => key === app)
        ? {channel: app, medium: 'app'} : {channel: 'direct', medium: 'unknown', signal: 'direct'};
      activeVisit = {visit: {
        id: crypto.randomUUID(), visitorId, step: 0, entryPage: page(), entryListing: currentListing,
        ...(entry || fallback)
      }};
    }
    activeVisit.last = now;
    activeVisit.visit.step++;
    try { sessionStorage.setItem(visitKey, JSON.stringify(activeVisit)); } catch {}
    return {...activeVisit.visit};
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
    if (link.matches('a[href="#inspection-report"]') && inspection) {
      if (inspection.open) recordEvent('inspection_open');
      inspection.open = true;
      return;
    }
    if (link.closest('[data-inspection-available]')) {
      recordEvent('inspection_open');
      return;
    }
    const listing = link.pathname.match(/^\/cars\/([a-z][a-z0-9]{5,23})\/$/);
    const pick = link.closest('[data-pick]')?.dataset.pick;
    if (link.dataset.theme) recordEvent('navigation', undefined, 'theme_click:' + link.dataset.theme);
    else if (listing) recordEvent('listing_click', listing[1], pick ? 'pick:' + pick : 'card');
    else if (link.pathname === '/cars/') recordEvent('navigation', currentListing, link.matches('.nav-saved') ? 'saved' : 'inventory');
    else if (link.pathname === '/' && !link.hash) recordEvent('navigation', currentListing, 'home');
  });
  for (const frame of selectAll('iframe.trade-info, iframe.notifier-info')) {
    // The frame loads without JavaScript. Fit wrapped dealer names after both documents load.
    window.addEventListener('load', () => {
      const rows = frame.contentDocument?.querySelector('body.disclosure');
      if (!rows) {
        const retry = document.createElement('a');
        retry.href = location.href;
        retry.textContent = frame.title + ' 내용을 불러오지 못했습니다. 페이지 다시 불러오기';
        frame.replaceWith(retry);
        return;
      }
      const fit = () => { frame.style.height = Math.ceil(rows.getBoundingClientRect().height) + 'px'; };
      fit();
      if ('ResizeObserver' in window) new ResizeObserver(fit).observe(rows);
    }, { once: true });
  }

  const inspection = select('[data-inspection-available]');
  let wasOpen = inspection?.open;
  inspection?.addEventListener('toggle', () => {
    if (!wasOpen && inspection.open) recordEvent('inspection_open');
    wasOpen = inspection.open;
  });
  if (inspection && 'IntersectionObserver' in window) {
    const observer = new IntersectionObserver((entries) => {
      if (entries.some(entry => entry.isIntersecting)) {
        recordEvent('inspection_view');
        observer.disconnect();
      }
    });
    observer.observe(inspection.querySelector('.inspection-pages'));
  }

  function readSaved() {
    try {
      const stored = JSON.parse(localStorage.getItem(storageKey) || '[]');
      if (Array.isArray(stored)) saved = new Set(stored.filter(id => typeof id === 'string'));
      savedPrices.clear();
      const prices = JSON.parse(localStorage.getItem(savedPricesKey) || '{}');
      for (const id of saved) {
        const price = prices?.[id];
        if (Number.isSafeInteger(price) && price > 0) savedPrices.set(id, price);
      }
    } catch {
      // Browser storage may be disabled. Keep the current session usable.
    }
  }

  function toggleSaved(button) {
    const id = button.dataset.save;
    if (saved.has(id)) {
      saved.delete(id);
      savedPrices.delete(id);
    } else {
      saved.add(id);
      // The public price includes the current margin. Older favorites have no baseline.
      const displayed = button.closest('[data-car]')?.dataset.price
        ?? select('.detail-price')?.firstChild?.textContent.replaceAll(',', '');
      const price = Number(displayed);
      if (Number.isSafeInteger(price) && price > 0) savedPrices.set(id, price);
    }
    try {
      localStorage.setItem(storageKey, JSON.stringify([...saved]));
      if (savedPrices.size) localStorage.setItem(savedPricesKey, JSON.stringify(Object.fromEntries(savedPrices)));
      else localStorage.removeItem(savedPricesKey);
    } catch { /* Continue in memory when storage is unavailable. */ }
  }

  function paintPriceChanges(grid, savedView) {
    grid.querySelectorAll('.saved-change').forEach(note => note.remove());
    if (!savedView || !savedPrices.size) return;
    for (const card of grid.querySelectorAll('[data-car]:not([hidden])')) {
      const before = savedPrices.get(card.dataset.car);
      const current = Number(card.dataset.price);
      if (!before || !Number.isSafeInteger(current) || current <= 0 || before === current) continue;
      const note = document.createElement('span');
      note.className = 'saved-change';
      note.title = '저장 당시 ' + before.toLocaleString('ko-KR') + '만 원';
      const difference = Math.abs(current - before).toLocaleString('ko-KR');
      note.textContent = '저장 후 ' + difference + '만 원 ' + (current < before ? '하락' : '상승');
      card.querySelector('.card-body').append(note);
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
    if (searchForm) select('.saved-help').hidden = !savedView;
    for (const link of selectAll('.header-inner nav a')) {
      const active = !home && !themePage && savedView === link.classList.contains('nav-saved');
      link.classList.toggle('current', active);
      if (active) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    }
  }

  const pageSize = Number(document.body.dataset.pageSize);
  const totalCars = Number(document.body.dataset.inventorySize);
  const inventoryBase = new URL(themePage ? '../../' : searchForm ? './' : 'cars/', location.href);
  const template = initialCards[0]?.cloneNode(true);
  let catalogRequest;
  let renderRevision = 0;

  async function fetchRows(file) {
    const response = await fetch(new URL(file, inventoryBase), {referrerPolicy: 'no-referrer'});
    if (!response.ok) throw new Error('Inventory unavailable');
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error('Invalid inventory');
    return rows;
  }

  function catalog() {
    return catalogRequest ??= fetchRows('catalog.json').catch(error => {
      catalogRequest = undefined;
      throw error;
    });
  }

  function matchesSearch(car, text) {
    if (!text) return true;
    if (/^[1-9]\d{2}-?\d{4}$/.test(text)) return car.number === text.replace('-', '');
    if (text === car.car) return true;
    return normalize(car.keywords ?? [car.name, car.trim, car.body, car.fuel].join(' ')).includes(text);
  }

  const fullName = car => [car.name, car.trim].filter(Boolean).join(' ');

  function carCard(car) {
    const card = template.cloneNode(true);
    const keywords = [car.name, car.trim, car.body, car.fuel].join(' ');
    Object.assign(card.dataset, {
      car: car.car, number: car.number || '', make: car.make, name: car.name, trim: car.trim,
      body: car.body, fuel: car.fuel, price: car.price, km: car.km, year: car.year ?? '', keywords
    });
    const link = card.querySelector('.card-link');
    link.href = new URL(car.car + '/', inventoryBase);
    link.setAttribute('aria-label', fullName(car) + ' 상세 보기');
    card.querySelector('h3').textContent = car.name;
    card.querySelector('.card-trim').textContent = car.trim;
    const specs = card.querySelectorAll('.card-specs li');
    specs[0].textContent = car.year ? car.year + '년식' : '연식 미확인';
    specs[1].textContent = car.km.toLocaleString('ko-KR') + 'km';
    specs[2].textContent = car.fuel;
    card.querySelector('.price').firstChild.nodeValue = car.price.toLocaleString('ko-KR');
    const photo = document.createElement(car.photo ? 'img' : 'span');
    if (car.photo) {
      photo.className = 'vehicle-photo vehicle-image';
      photo.loading = 'lazy';
      photo.decoding = 'async';
      photo.alt = car.name;
      photo.src = new URL('../photos/' + car.photo, inventoryBase);
    } else {
      photo.className = 'vehicle-photo missing-photo';
      photo.textContent = '차량 사진 준비 중';
    }
    card.querySelector('.card-photo').replaceChildren(photo);
    Object.assign(card.querySelector('[data-save]').dataset, {save: car.car, label: fullName(car)});
    return card;
  }

  // Keep comparison separate from favorites and preserve picks across filters and pages.
  const comparison = new Map();
  const compareBar = select('#compare-bar');
  const compareDialog = select('#compare-dialog');
  const compareOpen = select('#compare-open');
  const compareClear = select('#compare-clear');

  function paintComparison() {
    const count = comparison.size;
    compareClear.hidden = !count;
    compareOpen.disabled = count < 2;
    select('#compare-status').textContent = !count ? '2~3대를 선택해 주세요'
      : count === 1 ? '1대 더 선택해 주세요' : count + '대 선택 중';
    for (const button of selectAll('[data-compare]')) {
      const selected = comparison.has(button.dataset.compare);
      button.setAttribute('aria-pressed', String(selected));
      button.disabled = !selected && count >= 3;
      button.textContent = selected ? '비교 선택됨' : '비교 선택';
    }
  }

  function syncComparison(available) {
    if (!compareBar || (compareBar.hidden && available.size < 2)) return;
    for (const id of comparison.keys()) {
      if (!available.has(id)) {
        comparison.delete(id);
        compareDialog.close();
      }
    }
    compareBar.hidden = available.size < 2;
    for (const card of selectAll('#cards [data-car]')) {
      const button = card.querySelector('[data-compare]');
      if (compareBar.hidden || card.hidden) {
        button?.remove();
        continue;
      }
      if (button) continue;
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.dataset.compare = card.dataset.car;
      const label = [card.querySelector('[data-save]').dataset.label, optionNumber(card), '비교 선택'];
      toggle.setAttribute('aria-label', label.filter(Boolean).join(' '));
      toggle.addEventListener('click', () => {
        const id = card.dataset.car;
        if (comparison.has(id)) comparison.delete(id);
        else if (comparison.size < 3) comparison.set(id, card);
        paintComparison();
      });
      card.append(toggle);
    }
    if (!compareBar.hidden) paintComparison();
  }

  compareClear?.addEventListener('click', () => {
    comparison.clear();
    paintComparison();
    (select('#cards [data-compare]') || select('#empty-reset')).focus();
  });

  compareOpen?.addEventListener('click', () => {
    const cards = [...comparison.values()];
    if (cards.length < 2) return;
    const table = compareDialog.querySelector('table');
    table.replaceChildren();
    const header = table.createTHead().insertRow();
    const heading = (row, scope, text) => {
      const th = document.createElement('th');
      th.scope = scope;
      th.textContent = text;
      row.append(th);
      return th;
    };
    heading(header, 'row', '차량');
    for (const card of cards) {
      const th = heading(header, 'col', card.querySelector('h3').textContent);
      const photo = card.querySelector('.vehicle-photo').cloneNode(true);
      if (photo.tagName === 'IMG') photo.alt = '';
      th.prepend(photo);
      const trim = document.createElement('span');
      trim.textContent = card.querySelector('.card-trim').textContent;
      th.append(trim);
    }
    const body = table.createTBody();
    const addRow = (label, render) => {
      const row = body.insertRow();
      heading(row, 'row', label);
      for (const card of cards) row.insertCell().append(render(card.dataset, card));
    };
    const minimum = Math.min(...cards.map(card => Number(card.dataset.price)));
    const money = price => Number(price).toLocaleString('ko-KR') + '만 원';
    addRow('가격', car => money(car.price));
    if (cards.some(card => Number(card.dataset.price) !== minimum)) {
      addRow('가격 차이', car => Number(car.price) === minimum ? '최저가' : '+' + money(car.price - minimum));
    }
    addRow('연식', car => car.year ? car.year + '년식' : '미확인');
    addRow('주행거리', car => Number(car.km).toLocaleString('ko-KR') + 'km');
    addRow('연료', car => car.fuel || '미확인');
    addRow('차종', car => car.body || '미확인');
    addRow('매물번호', (_, card) => optionNumber(card) || '—');
    addRow('상세', (_, card) => {
      const link = card.querySelector('.card-link').cloneNode(false);
      link.className = 'btn secondary';
      if (optionNumber(card)) link.setAttribute('aria-label', optionNumber(card) + ' ' + link.getAttribute('aria-label'));
      link.textContent = '상세 보기';
      return link;
    });
    compareDialog.showModal();
    compareDialog.scrollTop = 0;
  });

  // Use the immutable link written by the publisher for the theme's outer limits.
  // URL options may only narrow these limits, even when someone edits a shared link.
  function themeFacets() {
    const seats = n => {
      const pattern = new RegExp('(?:^|[^0-9])' + n + '\\s*인승');
      return car => pattern.test(fullName(car));
    };
    switch (themePage) {
      case 'family-carnival':
        return [7, 9, 11].map(n => [String(n), n + '인승', seats(n)]);
      case 'weekend-suv':
        return [
          ['gasoline', '휘발유', car => car.fuel === '휘발유'],
          ['diesel', '경유', car => car.fuel === '경유'],
          ['hybrid', '하이브리드', car => car.fuel === '하이브리드'],
          ['electric', '전기', car => car.fuel === '전기'],
          ['lpg', 'LPG', car => car.fuel === 'LPG'],
          ['hydrogen', '수소', car => car.fuel === '수소']
        ];
      case 'first-car':
        return [
          ['low-km', '5만 km 이하', car => car.km <= 50000],
          ['no-van', '밴 제외', car => !fullName(car).includes('밴')]
        ];
      case 'work-porter':
        return [['truck', '화물차', car => car.body === '화물차'], ['special', '특장차', car => car.body === '특장차']];
      default:
        return [];
    }
  }

  const themeTools = select('.theme-tools');
  let themeRows;
  const featured = new Map(initialCards.filter(card => card.dataset.pick).map(card => [card.dataset.car, card]));
  if (themeTools && template) {
    delete template.dataset.pick;
    template.querySelector('.pick-reason')?.remove();
  }

  function setupTheme(rows) {
    const link = select('[data-all-theme]');
    const limits = new URL(link.href).searchParams;
    const budget = Number(limits.get('budget'));
    const distance = Number(limits.get('km'));
    const kind = limits.get('kind');
    const keyword = normalize(limits.get('q') || '');
    const cars = rows.filter(car => car.price <= budget && (!distance || car.km <= distance)
      && (kind ? car.body === kind : matchesSearch(car, keyword)));
    for (const car of cars) {
      const card = featured.get(car.car);
      if (card && (Number(card.dataset.price) !== car.price || Number(card.dataset.km) !== car.km ||
          Number(card.dataset.year) !== (car.year ?? 0))) featured.delete(car.car);
    }
    const ranks = new Map([...featured.keys()].map((key, index) => [key, index]));
    cars.sort((a, b) => (ranks.get(a.car) ?? ranks.size) - (ranks.get(b.car) ?? ranks.size));
    const facets = [['', '전체', () => true], ...themeFacets()];
    for (const [key, label] of facets) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.facet = key;
      button.append(label, document.createElement('span'));
      button.addEventListener('click', () => {
        updateQuery({facet: key});
        recordEvent('filter_change', undefined, key || 'all');
      });
      select('.theme-chips').append(button);
    }
    const options = (name, values, label) => {
      const field = themeTools.querySelector('[name=' + name + ']');
      for (const value of values) field.add(new Option(label(value), String(value)));
    };
    options('budget', [500, 750, 1000, 1250, 1500, 2000, 2500].filter(n => n < budget),
      n => n.toLocaleString('ko-KR') + '만 원 이하');
    options('km', [30000, 50000, 70000, 100000, 150000].filter(n => !distance || n < distance),
      n => n / 10000 + '만 km 이하');
    options('year', [...new Set(cars.map(car => car.year).filter(Boolean))].sort((a, b) => b - a), n => n + '년식부터');
    const sort = select('.theme-selects [name=sort]');
    if (!featured.size) sort.options[0].textContent = '기본순';
    for (const field of selectAll('.theme-selects select')) {
      field.addEventListener('change', () => {
        updateQuery({[field.name]: field.value});
        if (field === sort) recordEvent('sort_change', undefined, field.value || (featured.size ? 'best' : 'recent'));
        else recordEvent('filter_change', undefined, field.name);
      });
    }
    select('.theme-reset').addEventListener('click', () => {
      updateQuery({facet: '', budget: '', km: '', year: '', sort: ''});
      recordEvent('filter_reset');
    });
    select('.theme-note').hidden = themePage !== 'family-carnival';
    select('.theme-filter a').hidden = true;
    link.textContent = '전체 매물에서 다시 찾기';
    link.className = 'btn secondary';
    select('#pick-heading').setAttribute('aria-live', 'polite');
    themeTools.hidden = false;
    return {cars, facets};
  }

  function renderTheme(query) {
    const {cars, facets} = themeRows;
    const values = {};
    for (const field of selectAll('.theme-selects select')) {
      field.value = query.get(field.name) || '';
      if (field.selectedIndex < 0) field.selectedIndex = 0;
      values[field.name] = field.value;
    }
    const {budget, km, year, sort} = values;
    const rows = cars.filter(car => (!budget || car.price <= Number(budget)) && (!km || car.km <= Number(km))
      && (!year || car.year >= Number(year)));
    const selected = facets.find(([key]) => key === query.get('facet')) ?? facets[0];
    for (const [index, facet] of facets.entries()) {
      const button = select('.theme-chips').children[index];
      button.setAttribute('aria-pressed', String(facet === selected));
      button.querySelector('span').textContent = rows.filter(facet[2]).length.toLocaleString('ko-KR');
    }
    const matching = rows.filter(selected[2]);
    if (sort) matching.sort((a, b) => (sort === 'newest' ? (b.year ?? 0) - (a.year ?? 0) : a[sort] - b[sort]) || a.car.localeCompare(b.car));
    const pages = Math.ceil(matching.length / pageSize);
    const current = Math.max(1, Math.min(pages, Math.floor(Number(query.get('page'))) || 1));
    const items = matching.slice((current - 1) * pageSize, current * pageSize);
    const grid = select('.pick-grid');
    grid.replaceChildren(...items.map(car => featured.get(car.car) || carCard(car)));
    grid.hidden = !matching.length;
    select('#pick-heading').textContent = '매물 ' + inventoryCount(matching.length);
    select('.theme-reset').hidden = !(selected[0] || budget || km || year || sort);
    const feedback = select('#inventory-feedback');
    feedback.hidden = matching.length > 0;
    feedback.textContent = matching.length ? '' : '조건에 맞는 매물이 없어요. 다른 조건을 선택해 보세요.';
    paginate(current, pages);
    paintSavedButtons();
  }

  function paginate(current, pages) {
    const nav = select('#pagination');
    nav.hidden = pages <= 1;
    nav.replaceChildren();
    if (nav.hidden) return;
    function add(n, label) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label ?? String(n);
      button.setAttribute('aria-label', label ? label + ' 페이지' : n + '페이지');
      button.disabled = n < 1 || n > pages;
      if (current === n) button.setAttribute('aria-current', 'page');
      button.addEventListener('click', async () => {
        if (current === n) return;
        await updateQuery({page: n > 1 ? String(n) : ''}, true);
        recordView();
      });
      nav.append(button);
    }
    add(current - 1, '이전');
    const start = Math.max(1, Math.min(current - 2, pages - 4));
    for (let n = start; n <= Math.min(pages, start + 4); n++) add(n);
    add(current + 1, '다음');
  }

  function inventoryCount(count) {
    return count.toLocaleString('ko-KR') + '대';
  }

  // The publisher includes every make, even when only the first page of cards is embedded.
  const origins = new Map(selectAll('#make option[data-origin]').map(option => [option.value, option.dataset.origin]));
  const originButtons = selectAll('.origin-switch button');
  const modelName = car => car.name.slice(car.make.length + 1);

  function setChoices(field, values, selected, placeholder, unavailable) {
    const options = new Set(values);
    if (selected) options.add(selected);
    field.disabled = !options.size;
    field.replaceChildren(new Option(field.disabled ? unavailable : placeholder, ''));
    for (const value of [...options].sort((a, b) => a.localeCompare(b, 'ko', {numeric: true}))) {
      field.add(new Option(value, value));
    }
    field.value = selected;
  }

  async function renderInventory() {
    if (!searchForm) return;
    const revision = ++renderRevision;
    const query = params();
    const savedView = isSavedView();
    const origin = originButtons.find(button => button.dataset.origin === query.get('origin'))?.dataset.origin || '';
    const make = query.get('make') || '';
    const model = make && (query.get('model') || '');
    const trim = model && (query.get('trim') || '');
    const keyword = query.get('q') || '';
    const kind = query.get('kind') || '';
    const budget = query.get('budget') || '';
    const km = query.get('km') || '';
    const year = query.get('year') || '';
    const sort = query.get('sort') || 'recent';
    select('#keyword').value = keyword;
    select('#budget').value = budget;
    select('#distance').value = km;
    select('#year').value = year;
    select('#sort').value = sort;
    for (const chip of selectAll('[data-kind]')) {
      chip.setAttribute('aria-pressed', String(chip.dataset.kind === kind));
    }

    for (const button of originButtons) {
      button.setAttribute('aria-pressed', String(button.dataset.origin === origin));
    }
    select('.vehicle-filters').hidden = false;
    const normalizedKeyword = normalize(keyword);
    const available = new Set();
    const matches = car => {
      if (savedView) {
        if (!saved.has(car.car)) return false;
        available.add(car.car);
      }
      return (!origin || origins.get(car.make) === origin)
        && (!kind || kind === car.body || kind === car.fuel)
        && matchesSearch(car, normalizedKeyword)
        && (!budget || Number(car.price) <= Number(budget))
        && (!year || Number(car.year) >= Number(year))
        && (!km || Number(car.km) <= Number(km));
    };
    const matchesVehicle = car => (!make || car.make === make)
      && (!model || modelName(car) === model)
      && (!trim || car.trim === trim);

    function vehicleChoices(cars) {
      const makes = cars ? cars.map(car => car.make) : origins.keys();
      setChoices(select('#make'), makes, make, '제조사 전체', '제조사 없음');
      const byMake = make ? cars.filter(car => car.make === make) : [];
      setChoices(select('#model'), byMake.map(modelName), model, '모델 전체', make ? '모델 없음' : '모델 선택');
      const trims = model ? byMake.filter(car => modelName(car) === model).map(car => car.trim).filter(Boolean) : [];
      setChoices(select('#trim'), trims, trim, '트림 전체', model ? '트림 정보 없음' : '트림 선택');
    }

    const grid = select('#cards');
    const feedback = select('#inventory-feedback');
    const sorted = sort === 'price' || sort === 'km';
    const requested = Math.max(1, Math.floor(Number(query.get('page'))) || 1);
    let found;
    let current = 1;
    const hasConditions = Boolean(origin || make || keyword || kind || budget || km || year);
    const title = savedView ? '관심 매물' : hasConditions ? '검색 결과' : '전체 매물';
    select('#list-title').textContent = title;
    feedback.hidden = true;
    try {
      if (pageSize) {
        const filtered = hasConditions || savedView || sorted;
        if (filtered || requested > 1) {
          grid.hidden = true;
          select('#pagination').hidden = true;
          select('#empty').hidden = true;
          select('#count').textContent = '';
          select('#criteria').hidden = true;
          feedback.textContent = '매물 정보를 불러오는 중입니다.';
          feedback.hidden = false;
        }
        const candidates = savedView && !saved.size ? [] : filtered ? (await catalog()).filter(matches) : null;
        if (revision !== renderRevision) return;
        vehicleChoices(candidates);
        const rows = candidates?.filter(matchesVehicle);
        if (sorted) rows.sort((a, b) => a[sort] - b[sort]);
        found = rows?.length ?? totalCars;
        const pages = Math.ceil(found / pageSize);
        current = Math.max(1, Math.min(requested, pages));
        const offset = (current - 1) * pageSize;
        const items = rows ? rows.slice(offset, offset + pageSize)
          : current === 1 ? null : await fetchRows('pages/' + current + '.json');
        if (revision !== renderRevision) return;
        const cards = items ? items.map(carCard) : initialCards;
        if (grid.firstElementChild !== cards[0] || !cards.length) grid.replaceChildren(...cards);
        paginate(current, pages);
        paintSavedButtons();
      } else {
        const cards = [...initialCards];
        vehicleChoices(cards.map(card => card.dataset).filter(matches));
        if (sorted) cards.sort((a, b) => Number(a.dataset[sort]) - Number(b.dataset[sort]));
        found = 0;
        for (const card of cards) {
          card.hidden = !matches(card.dataset) || !matchesVehicle(card.dataset);
          if (!card.hidden) found++;
        }
        if (cards.some((card, index) => grid.children[index] !== card)) grid.append(...cards);
      }
    } catch {
      if (revision !== renderRevision) return;
      syncComparison(new Set());
      feedback.hidden = false;
      feedback.textContent = '매물 정보를 가져오지 못했습니다. ';
      const retry = document.createElement('button');
      retry.textContent = '다시 시도';
      retry.addEventListener('click', () => renderInventory());
      feedback.append(retry);
      return;
    }
    paintPriceChanges(grid, savedView);
    syncComparison(available);
    feedback.hidden = true;
    grid.hidden = false;
    const label = inventoryCount(found);
    select('#count').textContent = label;
    resultsStatus.textContent = title + ' ' + label;
    const criteria = [];
    if (origin) criteria.push(origin === 'domestic' ? '국산차' : '수입차');
    if (make) criteria.push([make, model, trim].filter(Boolean).join(' '));
    if (keyword) criteria.push('검색어 “' + keyword + '”');
    if (budget) criteria.push(Number(budget).toLocaleString('ko-KR') + '만 원 이하');
    if (km) criteria.push(Number(km).toLocaleString('ko-KR') + 'km 이하');
    if (year) criteria.push(year + '년식부터');
    if (kind) criteria.push(kind === '전기' ? '전기차' : kind);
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
        updateQuery({q: '', budget: '', km: '', kind: '', year: '', origin: '', make: '', model: '', trim: ''});
        recordEvent('filter_reset');
      });
      criteriaRow.append(summary, reset);
    }
    select('#empty').hidden = found > 0;
    const noSaved = savedView && !saved.size;
    const withdrawn = savedView && saved.size && !hasConditions;
    select('#empty-title').textContent = noSaved ? '아직 저장한 매물이 없습니다.'
      : withdrawn ? '저장한 차 중 지금 볼 수 있는 매물이 없습니다.' : '조건에 맞는 매물이 없습니다.';
    select('#empty-desc').textContent = noSaved ? '사진의 하트를 누르면 관심 매물에 저장됩니다.'
      : withdrawn ? '' : '검색어나 조건을 바꿔 보세요.';
    select('#empty-reset').textContent = withdrawn ? '다른 매물 보기' : '전체 매물 보기';
    paintNav();
    return found;
  }

  async function updateQuery(values, scrollToResults = false) {
    const url = new URL(location.href);
    if (!Object.hasOwn(values, 'page')) url.searchParams.delete('page');
    for (const [key, value] of Object.entries(values)) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    if (scrollToResults) url.hash = 'inventory';
    if (url.href !== location.href) history.pushState({}, '', url);
    if (themeRows) renderTheme(url.searchParams);
    const count = themeRows ? undefined : await renderInventory();
    if (scrollToResults) select('#inventory').scrollIntoView({block: 'start'});
    return count;
  }

  readSaved();
  paintSavedButtons();
  paintNav();
  renderInventory();

  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-save]');
    if (!button) return;
    const id = button.dataset.save;
    toggleSaved(button);
    paintSavedButtons();
    recordEvent(saved.has(id) ? 'favorite_add' : 'favorite_remove', id);
    notice.textContent = button.dataset.label + (saved.has(id) ? ' 관심 매물에 저장했습니다.' : ' 관심 매물에서 삭제했습니다.');
    if (isSavedView()) await renderInventory();
    if (isSavedView() && !button.getClientRects().length) {
      const next = select('#cards [data-car]:not([hidden]) [data-save]') || select('#empty-reset');
      next.focus({preventScroll: true});
    }
  });

  if (searchForm) {
    function searchValues() {
      return {
        q: select('#keyword').value.trim(),
        budget: select('#budget').value,
        km: select('#distance').value,
        year: select('#year').value
      };
    }
    for (const button of originButtons) {
      button.addEventListener('click', () => {
        const origin = button.dataset.origin;
        const clearMake = origin && origins.get(params().get('make')) !== origin;
        updateQuery({...searchValues(), origin, ...(clearMake ? {make: '', model: '', trim: ''} : {})});
        recordEvent('filter_change');
      });
    }
    for (const field of selectAll('.vehicle-filters select')) {
      field.addEventListener('change', () => {
        const changes = {[field.id]: field.value};
        if (field.id === 'make') changes.model = '';
        if (field.id !== 'trim') changes.trim = '';
        updateQuery({...searchValues(), ...changes});
        recordEvent('filter_change');
      });
    }
    searchForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const found = await updateQuery(searchValues(), true);
      if (found === undefined) return;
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
  if (themeTools && template) {
    const feedback = select('#inventory-feedback');
    async function loadTheme() {
      feedback.hidden = true;
      try {
        const rows = await fetchRows('themes/' + themePage + '/catalog.json');
        themeRows = setupTheme(rows);
        renderTheme(params());
      } catch {
        feedback.hidden = false;
        feedback.textContent = '테마 필터를 불러오지 못했어요. ';
        const retry = document.createElement('button');
        retry.textContent = '다시 시도';
        retry.addEventListener('click', loadTheme);
        feedback.append(retry);
      }
    }
    loadTheme();
    window.addEventListener('popstate', () => {
      if (themeRows) renderTheme(params());
      recordView();
    });
  }
  const sync = () => {
    readSaved();
    paintSavedButtons();
    renderInventory();
  };
  window.addEventListener('pageshow', event => { if (event.persisted) sync(); });
  window.addEventListener('storage', (event) => {
    if (!event.key || event.key === storageKey || event.key === savedPricesKey) sync();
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

  const consultSearch = select('#consult-search');
  const selection = select('#consult-selection');
  // Use the same retail prices as the cards, detail and public catalog. Never embed source prices in options.
  function optionNumber(option) {
    const digits = option.dataset.number;
    return digits ? digits.slice(0, 3) + '-' + digits.slice(3) : option.value;
  }

  function optionLabel(option) {
    const {name, year, km, price} = option.dataset;
    option.textContent = [year, price, name, km, optionNumber(option)].filter(Boolean).join(' · ');
  }

  const copyNumber = select('.copy-number');
  if (copyNumber?.dataset.number) {
    copyNumber.hidden = false;
    let resetCopy;
    copyNumber.addEventListener('click', async () => {
      clearTimeout(resetCopy);
      try {
        await navigator.clipboard.writeText(copyNumber.dataset.number);
        copyNumber.textContent = '복사됨';
      } catch {
        const range = document.createRange();
        range.selectNodeContents(select('.listing-reference strong'));
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        copyNumber.textContent = '선택한 번호를 복사해 주세요';
      }
      resetCopy = setTimeout(() => { copyNumber.textContent = '복사'; }, 2800);
    });
  }

  const detailPrice = select('.detail-price')?.textContent.trim();
  const description = select('meta[name="description"]');
  if (detailPrice && description) description.content = '판매가 ' + detailPrice + '. ' + description.content;
  const cardPrices = new Map(initialCards.map(card => [card.dataset.car, card.querySelector('.price').textContent]));
  for (const option of consultVehicle.options) {
    if (!option.value) continue;
    const price = currentListing ? detailPrice : cardPrices.get(option.value);
    if (price) option.dataset.price = price;
    optionLabel(option);
  }

  function showSelection() {
    const option = consultVehicle.selectedOptions[0];
    selection.hidden = !option?.value;
    if (selection.hidden) return;
    const {name, year, km, price} = option.dataset;
    selection.querySelector('strong').textContent = name;
    selection.querySelector('span').textContent = [year, price, km].filter(Boolean).join(' · ');
    selection.querySelector('small').textContent = '매물번호 ' + optionNumber(option);
  }

  function populateOptions(rows) {
    const text = normalize(consultSearch.value);
    let count = 0;
    const options = [new Option('문의할 차를 선택해 주세요', '')];
    for (const car of rows) {
      if (!matchesSearch(car, text)) continue;
      if (++count > 50) continue;
      const option = new Option('', car.car);
      Object.assign(option.dataset, {
        number: car.number || '', name: fullName(car), year: car.year ? car.year + '년식' : '연식 미확인',
        price: car.price.toLocaleString('ko-KR') + '만 원', km: car.km.toLocaleString('ko-KR') + 'km'
      });
      optionLabel(option);
      options.push(option);
    }
    const selected = consultVehicle.value;
    consultVehicle.replaceChildren(...options);
    if (options.some(o => o.value === selected)) consultVehicle.value = selected;
    showSelection();
    select('#consult-matches').textContent = count > 50
      ? '검색 결과 ' + inventoryCount(count) + ' 중 50대만 표시됩니다. 차 이름을 더 입력해 주세요.'
      : '검색 결과 ' + inventoryCount(count);
  }

  async function findConsultVehicles() {
    if (!consultSearch || lastAttempt || submitting) return;
    const hint = select('#consult-matches');
    hint.textContent = '차량 목록을 불러오는 중입니다.';
    try {
      const rows = await catalog();
      if (!lastAttempt && !submitting) populateOptions(rows);
    } catch {
      hint.textContent = '차량 검색을 불러올 수 없습니다. 매물 상세에서도 상담할 수 있습니다.';
    }
  }
  consultSearch?.addEventListener('input', findConsultVehicles);

  consult.addEventListener('close', () => recordEvent('consultation_close'));
  consultVehicle.addEventListener('change', () => {
    showSelection();
    if (consultVehicle.value) recordEvent('consultation_select', consultVehicle.value);
  });
  if (inbox) consultMessage.maxLength = 1500;
  consultContact?.addEventListener('input', () => consultContact.setCustomValidity(''));
  consultMessage.addEventListener('input', () => consultMessage.setCustomValidity(''));
  if (currentListing) {
    const questions = select('.question-chips');
    questions.hidden = false;
    questions.addEventListener('click', event => {
      const question = event.target.dataset.question;
      if (!question || submitting || consultMessage.readOnly) return;
      if (!consultMessage.value.includes(question)) {
        const text = [consultMessage.value.trimEnd(), question].filter(Boolean).join('\n');
        if (consultMessage.maxLength < 0 || text.length <= consultMessage.maxLength) {
          consultMessage.value = text;
          consultMessage.dispatchEvent(new Event('input', {bubbles: true}));
        }
      }
      consultMessage.focus();
    });
    if ('IntersectionObserver' in window) {
      const primary = select('.detail-consult');
      const dock = document.createElement('div');
      dock.className = 'detail-dock';
      dock.hidden = true;
      dock.append(select('.summary .favorite').cloneNode(true), primary.cloneNode(true));
      select('main').append(dock);
      new IntersectionObserver(([entry]) => {
        dock.hidden = entry.isIntersecting || entry.boundingClientRect.bottom > 0;
      }).observe(primary);
    }
  }
  selectAll('[data-consult]').forEach((button) => {
    button.addEventListener('click', () => {
      if (!lastAttempt && !submitting) {
        consultForm.reset();
        consultMessage.setCustomValidity('');
        consultContact?.setCustomValidity('');
        setConsultFeedback('');
        if (currentListing) consultVehicle.value = currentListing;
        showSelection();
        select('#consult-heading').textContent = currentListing ? '이 차 문의하기' : '구매 상담';
        select('.dialog-description').hidden = true;
        consultForm.hidden = false;
        consultResult.hidden = true;
      }
      consult.showModal();
      findConsultVehicles();
      const placement = button.closest('.detail-dock') ? 'dock' : button.matches('.header-contact') ? 'header' : currentListing ? 'summary' : 'hero';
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
      ['상담 차량', listing.dataset.name], ['매물번호', optionNumber(listing)], ['문의 내용', message]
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
    select('.dialog-description').hidden = false;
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
          lastAttempt = undefined;
          setConsultFeedback('이 매물은 지금 문의할 수 없습니다. ');
          const other = document.createElement('a');
          other.href = select('.nav-inventory').href;
          other.textContent = '다른 매물 보기';
          consultFeedback.append(other);
          return;
        }
        throw new Error('Consultation receipt unavailable');
      }
      lastAttempt = undefined;
      consultForm.reset();
      showConsultResult('문의가 접수됐습니다.', '입력하신 연락처로 답변드립니다.', [['접수번호', result.receipt]]);
    } catch {
      recordEvent('consultation_failed', listingId, 'unconfirmed');
      setConsultFeedback('접수 여부를 확인하지 못했습니다. 내용을 바꾸지 말고 ‘문의 보내기’를 다시 눌러 주세요.');
    } finally {
      submitting = consultSubmit.disabled = consultVehicle.disabled = consultMessage.readOnly = consultContact.readOnly = false;
    }
  }

  const optionList = select('.vehicle-options');
  const optionToggle = select('.options-toggle');
  if (optionList && optionToggle) {
    const items = [...optionList.children];
    let overflow = [];
    let expanded = false;

    function showOptions() {
      for (const item of overflow) item.hidden = !expanded;
      optionToggle.hidden = !overflow.length;
      optionToggle.setAttribute('aria-expanded', String(expanded));
      optionToggle.querySelector('span').textContent = expanded ? '접기' : '더보기';
    }

    function measureOptions() {
      // Measure complete flex rows, including chips hidden at the previous width.
      for (const item of overflow) item.hidden = false;
      const rows = new Set();
      const fourthRow = items.findIndex(item => rows.add(item.offsetTop).size > 3);
      overflow = fourthRow < 0 ? [] : items.slice(fourthRow);
      showOptions();
    }

    optionToggle.addEventListener('click', () => {
      expanded = !expanded;
      showOptions();
      // Keep the remaining rows in view after collapsing a long list from its bottom.
      if (!expanded && optionToggle.getBoundingClientRect().top < 0) {
        select('.options-section').scrollIntoView({block: 'start'});
      }
    });
    measureOptions();
    document.fonts?.ready.then(measureOptions);
    if ('ResizeObserver' in window) {
      new ResizeObserver(measureOptions).observe(select('#options-title'));
    } else {
      window.addEventListener('resize', measureOptions);
    }
  }

  function loadDeferred(target) {
    if (target?.dataset.src) {
      target.src = target.dataset.src;
      delete target.dataset.src;
    }
  }

  function deferUntilVisible(targets, settings) {
    if (!targets.length) return;
    if (!('IntersectionObserver' in window)) return targets.forEach(loadDeferred);
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        loadDeferred(entry.target);
        observer.unobserve(entry.target);
      }
    }, settings);
    targets.forEach(target => observer.observe(target));
  }
  const rounds = selectAll('.pick-grid');
  const more = select('.pick-more');
  if (more && rounds.length > 1) {
    let index = 0;
    more.hidden = false;
    more.addEventListener('click', () => {
      rounds[index].hidden = true;
      index = (index + 1) % rounds.length;
      rounds[index].hidden = false;
      more.querySelector('span').textContent = (index + 1) + ' / ' + rounds.length;
      if (rounds[index].getBoundingClientRect().top < 0) select('#picks').scrollIntoView();
    });
  }
  const explanation = select('.pick-explanation');
  if (explanation) {
    explanation.addEventListener('toggle', () => {
      const rules = explanation.querySelector('details');
      if (!explanation.open && rules) rules.open = false;
    });
    document.addEventListener('click', event => {
      if (!explanation.contains(event.target)) explanation.open = false;
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && explanation.open) {
        explanation.open = false;
        explanation.querySelector('summary').focus();
      }
    });
  }
  if ('IntersectionObserver' in window && document.body.hasAttribute('data-geo-events')) {
    const seen = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting || entry.intersectionRatio < 0.5) continue;
        const {theme, pick} = entry.target.dataset;
        recordEvent('navigation', undefined, theme ? 'theme_seen:' + theme : 'pick_seen:' + pick);
        seen.unobserve(entry.target);
      }
    }, {threshold: 0.5});
    selectAll('[data-theme], [data-pick]').forEach(card => seen.observe(card));
  }
  deferUntilVisible(selectAll('.home-grid img[data-src], .pick-grid img[data-src]'), {rootMargin: '220px 0px'});
  deferUntilVisible(selectAll('.gallery-thumbnail img[data-src]'), {root: select('.gallery-thumbnails'), rootMargin: '0px 48px'});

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
      loadDeferred(thumbnail.firstElementChild);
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
