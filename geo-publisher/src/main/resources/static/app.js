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
  const originCards = selectAll('#origin-cards [data-car]');
  select('#origin-cards')?.remove();
  const initialCards = selectAll('[data-car]');
  const resultsStatus = select('#results-status');
  const notice = select('.toast');
  let saved = new Set();
  const savedPrices = new Map();
  const currentListing = document.body.dataset.vehicle;
  const params = () => new URLSearchParams(location.search);
  const isSavedView = () => Boolean(searchForm) && params().get('view') === 'saved';
  const page = () => currentListing ? 'detail' : !searchForm && !themePage ? 'home' : isSavedView() ? 'saved' : 'inventory';
  // Carry only inventory filters in the fragment. No arbitrary return URLs or tracking parameters.
  const listFilters = ['origin', 'make', 'model', 'trim', 'q', 'kind', 'fuel', 'budget', 'km', 'year', 'sort', 'page', 'view'];
  function listQuery(source) {
    const query = new URLSearchParams();
    for (const key of listFilters) {
      for (const value of source.getAll(key)) if (value) query.append(key, value);
    }
    return query;
  }

  if (currentListing && location.hash.startsWith('#list?')) {
    const previous = listQuery(new URLSearchParams(location.hash.slice(6)));
    const back = select('#back-to-list');
    back.search = previous.toString();
    back.textContent = previous.get('view') === 'saved' ? '관심 매물' : '검색 결과';
    for (const link of selectAll('.breadcrumbs a:not(#back-to-list)')) {
      const url = new URL(link.href);
      for (const key of ['origin', 'kind', 'fuel', 'budget', 'km', 'year', 'sort']) {
        if (previous.has(key)) url.searchParams.set(key, previous.get(key));
      }
      link.href = url.href;
    }
  }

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

  // Match direct-visit.ts. Neither arbitrary keys nor values leave the browser.
  const directKeys = new Set([
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'utm_id',
    'gclid', 'gbraid', 'wbraid', 'dclid', 'fbclid', 'msclkid', 'ttclid', 'twclid', 'li_fat_id', 'sccid', 'yclid',
    'n_media', 'n_ad', 'n_query', 'n_keyword', 'n_rank', 'n_campaign', 'n_ad_group', 'n_keyword_id', 'n_campaign_type',
    'ref', 'referrer', 'source', 'from', 'share', 'si', 'igsh', 'igshid', 'srsltid', 'campaign', 'src',
    ...listFilters, 'other',
  ]);
  function directEntry() {
    const keys = new Set();
    let other = false;
    for (const raw of params().keys()) {
      const key = raw.toLowerCase();
      if (!directKeys.has(key) || key === 'other') other = true;
      else keys.add(key);
    }
    const queryKeys = [...keys].sort();
    if (other || queryKeys.length > 12) queryKeys.splice(11, Infinity, 'other');
    return {channel: 'direct', medium: 'unknown', signal: 'direct', queryKeys,
      webdriver: globalThis.navigator?.webdriver === true || undefined};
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
      const {id, visitorId, step, entryPage, entryListing, channel, medium, campaign, sourceTag, mediumTag,
        referrerHost, signal, queryKeys, webdriver} = visit;
      if ((queryKeys !== undefined || webdriver !== undefined) &&
          (channel !== 'direct' || medium !== 'unknown' || !Array.isArray(queryKeys) || queryKeys.length > 12 ||
           new Set(queryKeys).size !== queryKeys.length || !queryKeys.every(key => directKeys.has(key)) ||
           (webdriver !== undefined && webdriver !== true))) return;
      if (visitorId !== undefined && (typeof visitorId !== 'string' || !uuid.test(visitorId))) return;
      return {last, visit: {id, visitorId, step, entryPage, entryListing, channel, medium, campaign, sourceTag, mediumTag, referrerHost, signal, queryKeys, webdriver}};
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
      const origin = entry || (app && providers.some(([key]) => key === app)
        ? {channel: app, medium: 'app'} : directEntry());
      activeVisit = {visit: {
        id: crypto.randomUUID(), visitorId, step: 0, entryPage: page(), entryListing: currentListing,
        ...origin
      }};
    }
    activeVisit.last = now;
    activeVisit.visit.step++;
    try { sessionStorage.setItem(visitKey, JSON.stringify(activeVisit)); } catch {}
    return {...activeVisit.visit};
  }

  // Send contiguous bursts as one row, preserving the number of actions. Flush
  // before any other action so the visit step on a consultation stays exact.
  let pending;
  let flushTimer;
  function flushEvents() {
    if (!pending) return;
    clearTimeout(flushTimer);
    const batch = pending;
    pending = undefined;
    sendEvent(batch);
  }

  window.addEventListener('pagehide', flushEvents);
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushEvents(); });

  function recordEvent(name, listingId = currentListing, detail, lastPhoto) {
    if (!document.body.hasAttribute('data-geo-events') || !globalThis.crypto?.randomUUID) return;
    const currentPage = page();
    if (pending && (pending.name !== name || pending.listingId !== listingId || pending.page !== currentPage)) flushEvents();
    if (name !== 'photo_change' && name !== 'filter_change') return sendEvent({name, listingId, page: currentPage, detail});
    if (pending) clearTimeout(flushTimer);
    pending = {name, listingId, page: currentPage, detail, lastPhoto, actionCount: (pending?.actionCount ?? 0) + 1};
    if (pending.actionCount >= 50) flushEvents();
    else flushTimer = setTimeout(flushEvents, 600);
  }

  function sendEvent(event) {
    if (!document.body.hasAttribute('data-geo-events') || !globalThis.crypto?.randomUUID) return;
    try {
      const visit = visitForEvent();
      const body = JSON.stringify({id: crypto.randomUUID(), version: 2, ...event, visit});
      fetch('/api/events', {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body, keepalive: true, referrerPolicy: 'no-referrer'
      }).catch(() => {});
      return visit;
    } catch { /* Analytics must not block browsing or submission. */ }
  }

  function recordView() {
    // Ignore only immediate repeated reloads. Back/forward and new campaigns
    // still represent genuine returns to a vehicle.
    const key = 'bcar-last-detail';
    if (document.body.hasAttribute('data-geo-events')) {
      try {
        const prior = JSON.parse(sessionStorage.getItem(key));
        const now = Date.now();
        if (currentListing && prior?.listing === currentListing && prior.visit === storedVisit()?.visit.id &&
            now >= prior.at && now - prior.at < 5000 && performance.getEntriesByType('navigation')[0]?.type === 'reload') return;
      } catch {}
    }
    const visit = recordEvent(currentListing ? 'listing_view' : 'page_view');
    if (visit) {
      try { sessionStorage.setItem(key, JSON.stringify({listing: currentListing, visit: visit.id, at: Date.now()})); } catch {}
    }
  }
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

  // The first page for each origin can be displayed without downloading the full catalog.
  const makes = selectAll('#make option').map(({value, dataset}) => ({
    name: value, origin: dataset.origin, count: Number(dataset.count), logo: dataset.logo
  }));
  const origins = new Map(makes.map(make => [make.name, make.origin]));
  const originButtons = selectAll('.origin-switch button');
  const filterGroups = selectAll('.finder-panel [data-filter]');
  const modelName = car => car.name.slice(car.make.length + 1);
  const makeDialog = select('#make-dialog');
  let availableMakes = makes;

  function countValues(values) {
    const counts = new Map();
    for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
    return counts;
  }

  function setModels(values, selected, unavailable) {
    const field = select('#model');
    const counts = countValues(values);
    const placeholder = counts.size ? '전체 (' + counts.size + '종)' : unavailable;
    if (selected && !counts.has(selected)) counts.set(selected, 0);
    field.disabled = !counts.size;
    field.replaceChildren(new Option(placeholder, ''));
    for (const [value, count] of [...counts].sort(([a], [b]) => a.localeCompare(b, 'ko', {numeric: true}))) {
      field.add(new Option(value + ' (' + inventoryCount(count) + ')', value));
    }
    field.value = selected;
    field.title = selected || '모델';
    field.parentElement.dataset.picked = selected;
  }

  function showMakeChoices() {
    const list = select('#make-list');
    const search = normalize(select('#make-search').value);
    const current = params().get('make');
    list.replaceChildren();
    const matching = availableMakes.filter(make => {
      const alias = make.logo?.split('/').pop().replace('.png', '').replaceAll('-', '') || '';
      return normalize(make.name).includes(search) || alias.includes(search.replaceAll('-', ''));
    });
    function group(title, entries, compact = false) {
      if (!entries.length) return;
      const heading = document.createElement('h3');
      heading.textContent = title;
      const grid = document.createElement('div');
      grid.className = compact ? 'make-grid compact' : 'make-grid';
      for (const {name, count, logo} of entries) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.make = name;
        button.setAttribute('aria-pressed', String(current === name));
        if (logo) {
          const image = new Image();
          image.alt = '';
          image.loading = 'lazy';
          image.src = logo;
          button.append(image);
        }
        const text = document.createElement('span');
        text.textContent = name;
        const total = document.createElement('small');
        total.textContent = inventoryCount(count);
        button.append(text, total);
        grid.append(button);
      }
      list.append(heading, grid);
    }
    const domestic = matching.filter(make => make.origin === 'domestic');
    const imported = matching.filter(make => make.origin === 'imported');
    const domesticTop = domestic.filter(make => make.logo).slice(0, 6);
    const importedTop = imported.filter(make => make.logo).slice(0, 6);
    group('국산차', domesticTop);
    group('수입차', importedTop);
    const shown = new Set([...domesticTop, ...importedTop]);
    group('기타 제조사', matching.filter(make => !shown.has(make)), true);
    if (!matching.length) list.textContent = '일치하는 제조사가 없습니다.';
    list.scrollTop = 0;
  }

  const trimDialog = select('#trim-dialog');
  const trimList = select('#trim-list');
  const trimSearch = select('#trim-search');
  const trimApply = select('#trim-apply');
  let trimCars;
  let trimOptions;
  let pendingTrims;

  function trimSummary() {
    const count = pendingTrims.size;
    const total = count ? [...pendingTrims].reduce((sum, name) => sum + trimOptions.get(name), 0) : trimCars.length;
    select('#trim-count').textContent = count ? count + '종 선택' : '여러 트림을 함께 선택할 수 있어요';
    select('#trim-clear').disabled = !count;
    trimApply.textContent = inventoryCount(total) + ' 보기';
    trimApply.disabled = !total && count > 0;
  }

  function showTrims() {
    const words = trimSearch.value.trim().split(/\s+/).map(normalize);
    const matches = [...trimOptions].filter(([name]) => words.every(word => normalize(name).includes(word)));
    matches.sort(([a, x], [b, y]) => Number(pendingTrims.has(b)) - Number(pendingTrims.has(a))
      || y - x || a.localeCompare(b, 'ko', {numeric: true}));
    trimList.replaceChildren();
    trimList.scrollTop = 0;
    if (!matches.length) {
      trimList.textContent = '일치하는 트림이 없습니다.';
      return;
    }
    // Search all grades, but only build a page of controls at a time for unfiltered inventory.
    let offset = 0;
    const more = document.createElement('button');
    more.type = 'button';
    more.textContent = '트림 더보기';
    function appendPage() {
      const fragment = document.createDocumentFragment();
      for (const [name, count] of matches.slice(offset, offset + 50)) {
        const label = document.createElement('label');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.value = name;
        box.checked = pendingTrims.has(name);
        const total = document.createElement('small');
        total.textContent = inventoryCount(count);
        label.append(box, document.createTextNode(name), total);
        fragment.append(label);
      }
      offset += 50;
      const next = fragment.querySelector('input');
      trimList.insertBefore(fragment, more.parentNode ? more : null);
      if (offset > 50) next.focus({preventScroll: true});
      if (offset < matches.length) trimList.append(more);
      else more.remove();
    }
    more.addEventListener('click', appendPage);
    appendPage();
  }

  async function openTrims() {
    const query = params();
    const origin = query.get('origin');
    const scope = [query.get('make'), query.get('model')].filter(Boolean).join(' ')
      || ({domestic: '국산차', imported: '수입차'}[origin] || '전체 매물');
    const revision = renderRevision;
    pendingTrims = new Set(query.getAll('trim').filter(Boolean));
    trimList.replaceChildren();
    select('#trim-scope').textContent = scope;
    trimSearch.value = '';
    trimSearch.disabled = trimApply.disabled = select('#trim-clear').disabled = true;
    trimApply.textContent = '매물 보기';
    select('#trim-count').textContent = '';
    trimList.setAttribute('aria-busy', 'true');
    if (!trimDialog.open) trimDialog.showModal();
    try {
      // With only the first page embedded, defer the catalog until the picker actually opens.
      if (!trimCars) {
        const rows = await catalog();
        if (revision !== renderRevision || !trimDialog.open) return;
        trimCars = origin === 'domestic' || origin === 'imported' ? rows.filter(car => origins.get(car.make) === origin) : rows;
      }
      trimOptions = countValues(trimCars.map(car => car.trim).filter(Boolean));
      select('#trim-scope').textContent = scope + ' · 트림 ' + trimOptions.size.toLocaleString('ko-KR') + '종';
      for (const name of pendingTrims) if (!trimOptions.has(name)) trimOptions.set(name, 0);
      trimSearch.disabled = false;
      showTrims();
      trimSummary();
    } catch {
      trimList.textContent = '트림을 불러오지 못했습니다.';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = '다시 시도';
      retry.addEventListener('click', openTrims);
      trimList.append(retry);
    } finally {
      trimList.removeAttribute('aria-busy');
    }
  }

  function inventoryParams() {
    const url = new URL(location.href);
    const query = url.searchParams;
    // Old links used kind for both body types and electric cars.
    const legacy = query.get('kind');
    if (legacy && (legacy === '전기' || selectAll('#fuel-options button').some(button => button.dataset.fuel === legacy))) {
      if (!query.has('fuel')) query.set('fuel', legacy);
      query.delete('kind');
      history.replaceState(history.state, '', url);
    }
    return query;
  }

  // Apply the same constraints to the inventory, the saved filter count and the paged results.
  function matchesFilters(car, {origin, kind, fuel, normalizedKeyword, budget, year, km}) {
    return (!origin || origins.get(car.make) === origin)
      && (!kind || kind === car.body)
      && (!fuel || fuel === car.fuel)
      && matchesSearch(car, normalizedKeyword)
      && (!budget || Number(car.price) <= Number(budget))
      && (!year || Number(car.year) >= Number(year))
      && (!km || Number(car.km) <= Number(km));
  }

  const savedTools = searchForm && window.bcarSaved?.({
    modelName, origins, normalize, matchesFilters, updateQuery, recordEvent, inventoryBase,
    detailHash: () => 'list?' + listQuery(params()).toString()
  });

  async function renderInventory() {
    if (!searchForm) return;
    const revision = ++renderRevision;
    if (trimDialog.open) trimDialog.close();
    const query = inventoryParams();
    const savedView = isSavedView();
    savedTools?.show(savedView);
    const origin = originButtons.find(button => button.dataset.origin === query.get('origin'))?.dataset.origin || '';
    const make = query.get('make') || '';
    const model = make && (query.get('model') || '');
    const trims = new Set(query.getAll('trim').filter(Boolean));
    const keyword = query.get('q') || '';
    const kind = query.get('kind') || '';
    const fuel = query.get('fuel') || '';
    const budget = query.get('budget') || '';
    const km = query.get('km') || '';
    const year = query.get('year') || '';
    const newest = select('#sort option[value="newest"]');
    if (savedView && !newest) select('#sort').add(new Option('최신 연식순', 'newest'));
    if (!savedView) newest?.remove();
    const sort = query.get('sort') || 'recent';
    select('#keyword').value = keyword;
    select('#budget').value = budget;
    select('#distance').value = km;
    select('#year').value = year;
    select('#sort').value = sort;
    for (const group of filterGroups) {
      const key = group.dataset.filter;
      for (const chip of group.querySelectorAll('.filter-options button')) {
        chip.setAttribute('aria-pressed', String(chip.dataset[key] === (query.get(key) || '')));
      }
    }

    for (const button of originButtons) {
      button.setAttribute('aria-pressed', String(button.dataset.origin === origin));
    }
    select('.vehicle-filters').hidden = false;
    select('#filter-reset').hidden = false;
    select('#make-value').textContent = make || '전체';
    const logo = makes.find(entry => entry.name === make)?.logo;
    select('#make-logo').hidden = !logo;
    if (logo) select('#make-logo').src = logo;
    for (const field of selectAll('.range-filters select')) {
      field.parentElement.dataset.picked = field.value ? field.selectedOptions[0].text.replace('년식부터', '년식~') : '';
    }
    const conditions = {origin, kind, fuel, normalizedKeyword: normalize(keyword), budget, year, km};
    const available = new Map();
    const matches = car => {
      if (savedView) {
        if (!saved.has(car.car)) return false;
        available.set(car.car, car);
      }
      return matchesFilters(car, conditions);
    };
    const matchesModel = car => (!make || car.make === make) && (!model || modelName(car) === model);
    const matchesVehicle = car => matchesModel(car) && (!trims.size || trims.has(car.trim));

    function vehicleChoices(cars) {
      const counts = cars && countValues(cars.map(car => car.make));
      availableMakes = counts
        ? makes.filter(entry => counts.has(entry.name)).map(entry => ({...entry, count: counts.get(entry.name)}))
        : makes.filter(entry => !origin || entry.origin === origin);
      select('#make-toggle').disabled = !availableMakes.length && !make;
      if (makeDialog.open) showMakeChoices();
      const byMake = make ? cars.filter(car => car.make === make) : [];
      setModels(byMake.map(modelName), model, make ? '모델 없음' : '선택');
      trimCars = model ? byMake.filter(matchesModel) : make ? byMake : cars;
      const variants = trimCars && new Set(trimCars.map(car => car.trim).filter(Boolean)).size;
      select('#trim').disabled = !trims.size && (variants === 0 || !availableMakes.length);
      select('#trim-value').textContent = trims.size > 1 ? trims.size + '종 선택' : trims.size ? [...trims][0]
        : variants === 0 || !availableMakes.length ? '트림 정보 없음' : variants ? '전체 ' + variants.toLocaleString('ko-KR') + '종' : '검색 · 복수 선택';
    }

    const grid = select('#cards');
    const feedback = select('#inventory-feedback');
    const sorted = sort === 'price' || sort === 'km' || (savedView && sort === 'newest');
    const bySort = (a, b) => sort === 'newest' ? Number(b.year || 0) - Number(a.year || 0) : Number(a[sort]) - Number(b[sort]);
    const requested = Math.max(1, Math.floor(Number(query.get('page'))) || 1);
    let found;
    let current = 1;
    const otherFilters = Boolean(make || trims.size || keyword || kind || fuel || budget || km || year);
    const hasConditions = Boolean(origin || otherFilters);
    const loading = select('#inventory-loading');
    loading.hidden = true;
    grid.removeAttribute('aria-busy');
    const title = savedView ? '관심 매물' : hasConditions ? '검색 결과' : '전체 매물';
    select('.finder-title').textContent = savedView ? '관심 매물 검색' : '중고차 찾기';
    select('#list-title').textContent = title;
    feedback.hidden = true;
    try {
      if (pageSize) {
        const originPage = origin && requested === 1 && !otherFilters && !savedView && !sorted;
        const filtered = !originPage && (hasConditions || savedView || sorted);
        if (filtered || requested > 1) {
          grid.hidden = true;
          select('#pagination').hidden = true;
          select('#empty').hidden = true;
          select('#count').textContent = '';
          grid.setAttribute('aria-busy', 'true');
          loading.hidden = false;
          select('#model').disabled = true;
          select('#trim').disabled = true;
          select('#make-toggle').disabled = true;
        }
        const candidates = savedView && !saved.size ? [] : filtered ? (await catalog()).filter(matches) : null;
        if (revision !== renderRevision) return;
        vehicleChoices(candidates);
        const rows = candidates?.filter(matchesVehicle);
        if (sorted) rows.sort(bySort);
        found = originPage ? availableMakes.reduce((total, entry) => total + entry.count, 0) : rows?.length ?? totalCars;
        const pages = Math.ceil(found / pageSize);
        current = Math.max(1, Math.min(requested, pages));
        const offset = (current - 1) * pageSize;
        const items = rows ? rows.slice(offset, offset + pageSize)
          : current === 1 ? null : await fetchRows('pages/' + current + '.json');
        if (revision !== renderRevision) return;
        const cards = items ? items.map(carCard) : originPage
          ? [...initialCards, ...originCards].filter(card => origins.get(card.dataset.make) === origin)
          : initialCards;
        if (grid.children.length !== cards.length || cards.some((card, i) => grid.children[i] !== card)) {
          grid.replaceChildren(...cards);
          for (const card of cards) loadDeferred(card.querySelector('img[data-src]'));
        }
        paginate(current, pages);
        paintSavedButtons();
      } else {
        const cards = [...initialCards];
        vehicleChoices(cards.map(card => card.dataset).filter(matches));
        if (sorted) cards.sort((a, b) => bySort(a.dataset, b.dataset));
        found = 0;
        for (const card of cards) {
          card.hidden = !matches(card.dataset) || !matchesVehicle(card.dataset);
          if (!card.hidden) found++;
        }
        if (cards.some((card, index) => grid.children[index] !== card)) grid.append(...cards);
      }
    } catch {
      if (revision !== renderRevision) return;
      savedTools?.sync(savedView, new Map(), query);
      feedback.hidden = false;
      feedback.textContent = '매물 정보를 가져오지 못했습니다. ';
      const retry = document.createElement('button');
      retry.textContent = '다시 시도';
      retry.addEventListener('click', () => renderInventory());
      feedback.append(retry);
      return;
    } finally {
      if (revision === renderRevision) {
        grid.removeAttribute('aria-busy');
        loading.hidden = true;
      }
    }
    const filters = listQuery(query).toString();
    for (const link of grid.querySelectorAll('.card-link')) link.hash = filters ? 'list?' + filters : '';
    paintPriceChanges(grid, savedView);
    feedback.hidden = true;
    grid.hidden = false;
    const label = inventoryCount(found);
    select('#count').textContent = label;
    resultsStatus.textContent = title + ' ' + label;
    select('#empty').hidden = found > 0;
    const noSaved = savedView && !saved.size;
    const withdrawn = savedView && saved.size && !hasConditions;
    select('#empty-title').textContent = noSaved ? '아직 저장한 매물이 없습니다.'
      : withdrawn ? '저장한 차 중 지금 볼 수 있는 매물이 없습니다.' : '조건에 맞는 매물이 없습니다.';
    select('#empty-desc').textContent = noSaved ? '사진의 하트를 누르면 관심 매물에 저장됩니다.'
      : withdrawn ? '' : '검색어나 조건을 바꿔 보세요.';
    select('#empty-reset').textContent = withdrawn ? '다른 매물 보기' : '전체 매물 보기';
    const resetSaved = savedView && hasConditions && saved.size > 0;
    const reset = select('#empty-reset');
    reset.href = (resetSaved ? '?view=saved' : './') + '#inventory';
    if (resetSaved) reset.textContent = '필터 초기화';
    reset.onclick = resetSaved && savedTools ? event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      updateQuery(savedTools.reset(), true);
    } : null;
    paintNav();
    savedTools?.sync(savedView, available, query);
    return found;
  }

  async function updateQuery(values, scrollToResults = false) {
    const url = new URL(location.href);
    if (!Object.hasOwn(values, 'page')) url.searchParams.delete('page');
    for (const [key, value] of Object.entries(values)) {
      if (Array.isArray(value)) {
        url.searchParams.delete(key);
        for (const item of value) url.searchParams.append(key, item);
      } else if (value) url.searchParams.set(key, value);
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
        const make = params().get('make');
        const clearMake = origin && make && origins.get(make) !== origin;
        updateQuery({...searchValues(), origin, ...(clearMake ? {make: '', model: '', trim: ''} : {})});
        recordEvent('filter_change');
      });
    }
    select('#filter-reset').addEventListener('click', () => {
      updateQuery({q: '', budget: '', km: '', kind: '', fuel: '', year: '', origin: '', make: '', model: '', trim: ''});
      recordEvent('filter_reset');
    });
    select('#make-toggle').addEventListener('click', () => {
      select('#make-search').value = '';
      showMakeChoices();
      makeDialog.showModal();
      if (pageSize && !navigator.connection?.saveData) catalog().catch(() => {});
    });
    select('#make-search').addEventListener('input', showMakeChoices);
    function chooseMake(make) {
      makeDialog.close();
      if (make !== (params().get('make') || '')) {
        updateQuery({...searchValues(), make, model: '', ...(params().has('make') ? {trim: ''} : {})});
        recordEvent('filter_change');
      }
    }
    select('#make-list').addEventListener('click', event => {
      const button = event.target.closest('button[data-make]');
      if (button) chooseMake(button.dataset.make);
    });
    select('#make-clear').addEventListener('click', () => chooseMake(''));
    for (const field of selectAll('.range-filters select')) {
      field.addEventListener('change', () => {
        updateQuery(searchValues());
        recordEvent('filter_change');
      });
    }
    select('#keyword').addEventListener('input', event => {
      if (!event.target.value && params().has('q')) updateQuery(searchValues());
    });
    select('#model').addEventListener('change', event => {
      updateQuery({...searchValues(), model: event.target.value, ...(params().has('model') ? {trim: ''} : {})});
      recordEvent('filter_change');
    });
    select('#trim').addEventListener('click', async () => {
      const search = searchValues();
      if (search.q !== (params().get('q') || '')) {
        const found = await updateQuery(search);
        if (found === undefined || select('#trim').disabled) return;
      }
      openTrims();
    });
    trimSearch.addEventListener('input', showTrims);
    trimList.addEventListener('change', event => {
      const box = event.target;
      if (box.checked) pendingTrims.add(box.value);
      else pendingTrims.delete(box.value);
      trimSummary();
    });
    select('#trim-clear').addEventListener('click', () => {
      pendingTrims.clear();
      trimSearch.value = '';
      showTrims();
      trimSummary();
    });
    trimApply.addEventListener('click', () => {
      trimDialog.close();
      updateQuery({trim: [...pendingTrims]});
      recordEvent('filter_change');
    });
    searchForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const found = await updateQuery(searchValues(), true);
      if (found === undefined) return;
      recordEvent('search_submit', undefined, found === 0 ? 'none' : found < 10 ? 'few' : 'many');
    });
    const filterEvents = new Map(Object.entries({
      '': 'all', '세단': 'sedan', SUV: 'suv', '경차': 'compact', '화물차': 'truck', '특장차': 'special',
      '전기': 'electric', '하이브리드': 'hybrid', '휘발유': 'gasoline', '경유': 'diesel', LPG: 'lpg', '수소': 'hydrogen'
    }));
    for (const group of filterGroups) {
      const key = group.dataset.filter;
      const expand = group.querySelector('.filter-expand');
      expand.addEventListener('click', () => {
        const open = expand.getAttribute('aria-expanded') !== 'true';
        const label = open ? '접기' : '더보기';
        expand.setAttribute('aria-expanded', String(open));
        expand.setAttribute('aria-label', group.getAttribute('aria-label') + ' ' + label);
        expand.querySelector('span').textContent = label;
      });
      for (const chip of group.querySelectorAll('.filter-options button')) {
        chip.addEventListener('click', () => {
          const value = chip.getAttribute('aria-pressed') === 'true' ? '' : chip.dataset[key];
          updateQuery({...searchValues(), [key]: value});
          recordEvent('filter_change', undefined, filterEvents.get(value));
        });
      }
    }
    select('#sort').addEventListener('change', (event) => {
      const value = event.target.value;
      updateQuery({...(isSavedView() ? {} : searchValues()), sort: value === 'recent' ? '' : value});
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
      const floating = select('.consult-float');
      const dock = document.createElement('div');
      dock.className = 'detail-dock';
      dock.hidden = true;
      dock.append(select('.summary .favorite').cloneNode(true), primary.cloneNode(true));
      select('main').append(dock);
      new IntersectionObserver(([entry]) => {
        floating.hidden = entry.isIntersecting;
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
      const placement = button.closest('.detail-dock, .consult-float') ? 'dock' : currentListing ? 'summary' : 'hero';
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
      recordEvent('photo_change', currentListing, undefined, photoIndex + 1);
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
