(() => {
  const $ = (selector) => document.querySelector(selector);
  const inbox = $('#inbox');
  const inboxForm = $('#inbox-filter');
  const reportForm = $('#report-filter');
  const more = $('#more');
  const kst = new Intl.DateTimeFormat('ko-KR', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Seoul'});
  const statuses = {new: '신규', in_progress: '상담 중', complete: '완료'};
  const events = {
    page_view: '홈·목록 조회', listing_view: '매물 상세 조회', listing_click: '매물 선택',
    navigation: '화면 이동', filter_change: '매물 필터', filter_reset: '조건 초기화', sort_change: '정렬 변경',
    favorite_add: '관심 매물 추가', favorite_remove: '관심 매물 삭제',
    photo_change: '사진 넘기기', gallery_close: '사진 닫기', inspection_open: '기록부 열기',
    consultation_select: '상담 차량 선택', consultation_close: '상담창 닫기', consultation_failed: '접수 미확인',
    search_submit: '검색', gallery_open: '사진 열기', inspection_view: '기록부 노출',
    consultation_open: '상담창 열기', consultation_submit: '제출 시도', consultation_received: '실제 접수'
  };
  const channels = {
    naver_blog: '네이버 블로그', naver_cafe: '네이버 카페', naver_post: '네이버 포스트', naver_map: '네이버 지도',
    naver_place: '네이버 플레이스', naver_kin: '네이버 지식iN', daum_cafe: '다음 카페', kakaotalk: '카카오톡', kakaostory: '카카오스토리',
    tistory: '티스토리', brunch: '브런치', daangn: '당근', bobaedream: '보배드림', encar: '엔카', kbchachacha: 'KB차차차',
    kcar: 'K Car', heydealer: '헤이딜러', danawa_auto: '다나와자동차', thebestcar: '더베스트카', kyocharo: '교차로', clien: '클리앙',
    fmkorea: '에펨코리아', dcinside: '디시인사이드', ppomppu: '뽐뿌', clovax: 'CLOVA X', notebooklm: 'NotebookLM', wrtn: '뤼튼',
    mistral: 'Le Chat', poe: 'Poe', you: 'You.com', genspark: 'Genspark', felo: 'Felo', meta_ai: 'Meta AI',
    kimi: 'Kimi', qwen: 'Qwen', openai: 'OpenAI', anthropic: 'Anthropic', brave: 'Brave 검색', yandex: '얀덱스',
    baidu: '바이두', ecosia: 'Ecosia', meta: 'Meta', line: 'LINE', telegram: '텔레그램', whatsapp: 'WhatsApp',
    pinterest: 'Pinterest', discord: 'Discord', slack: 'Slack', wechat: '위챗', snapchat: 'Snapchat',
    x: 'X', threads: 'Threads', linkedin: 'LinkedIn', tiktok: '틱톡', reddit: 'Reddit', band: '밴드',
    duckduckgo: 'DuckDuckGo', yahoo: '야후', nate: '네이트', zum: '줌', grok: 'Grok', deepseek: 'DeepSeek',
    direct: '직접·미확인', naver: '네이버', google: '구글', daum: '다음', bing: '빙', kakao: '카카오',
    instagram: '인스타그램', facebook: '페이스북', youtube: '유튜브', chatgpt: 'ChatGPT 링크',
    gemini: 'Gemini', claude: 'Claude', copilot: 'Copilot', pickle: '피클', perplexity: 'Perplexity', external: '기타 외부 사이트', other: '기타 캠페인'
  };
  const media = {unknown: '미확인', app: '앱 내 열람', search: '검색', social: '소셜', referral: '외부 링크', ai: 'AI',
    cpc: '클릭 광고', display: '디스플레이 광고', email: '이메일', qr: 'QR', campaign: '캠페인'};
  const pages = {home: '홈', inventory: '전체 매물', saved: '관심 매물', detail: '매물 상세', receipt: '서버 접수'};
  const details = {
    home: '홈', inventory: '전체 매물', saved: '관심 매물', card: '목록 카드', feature: '추천 매물',
    header: '상단 메뉴', hero: '홈 배너', summary: '매물 정보',
    all: '전체', sedan: '세단', suv: 'SUV', compact: '경차', electric: '전기차',
    price: '낮은 가격순', km: '주행거리', recent: '기본순', best: '추천 먼저', newest: '최신 연식순',
    dock: '하단 고정 문의', '7': '7인승', '9': '9인승', '11': '11인승', truck: '화물차', special: '특장차',
    gasoline: '휘발유', diesel: '경유', hybrid: '하이브리드', lpg: 'LPG', hydrogen: '수소',
    'low-km': '5만 km 이하', 'no-van': '밴 제외', budget: '가격', year: '연식',
    none: '결과 없음', few: '결과 1~9대', many: '결과 10대 이상',
    unavailable: '매물 없음', unconfirmed: '응답 미확인'};
  const themes = {'first-car': '경차', 'weekend-suv': 'SUV', 'family-carnival': '카니발', 'work-porter': '포터'};
  for (const [slug, title] of Object.entries(themes)) {
    details['theme_seen:' + slug] = title + ' 테마 노출';
    details['theme_click:' + slug] = title + ' 테마 클릭';
    details['pick_seen:' + slug] = title + ' 추천 노출';
    details['pick:' + slug] = title + ' 추천 클릭';
  }
  let nextPage = null;
  let inboxRequest;
  let reportRequest;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  const staff = location.pathname === '/staff/';
  const portal = staff ? '/staff/' : '/admin/';
  const accountsLink = $('#account-admin');
  if (accountsLink) accountsLink.hidden = staff || document.body.dataset.inventory !== 'public';
  $('#staff-logout').hidden = !staff;
  $('#staff-logout').addEventListener('click', async event => {
    event.currentTarget.disabled = true;
    try {
      const response = await fetch('/staff/logout', {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}',
      });
      if (!response.ok) throw new Error();
      location.replace('/staff/');
    } catch {
      $('#staff-logout').disabled = false;
      alert('로그아웃하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.');
    }
  });
  if (staff) window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

  async function api(path, options = {}) {
    if (path.startsWith('events?')) await window.bcarTrafficReady;
    const response = await fetch((staff ? '/staff/api/' : '/api/admin/') + path, {cache: 'no-store', ...options});
    if (staff && response.status === 401) location.reload();
    if (!response.ok) throw response.status;
    return response.json();
  }

  // URLs and API records retain the original ID. Only the authenticated dashboard has the history index.
  const listingNumbers = JSON.parse($('#listing-numbers').textContent);
  const numberIndex = new Map(Object.entries(listingNumbers).map(([id, digits]) => [digits, id]));

  function labelNumber(id) {
    const digits = listingNumbers[id];
    return digits ? digits.slice(0, 3) + '-' + digits.slice(3) : id;
  }

  function listingId(raw) {
    const value = raw.trim();
    if (/^[a-z][a-z0-9]{5,23}$/.test(value)) return value;
    if (/^[1-9]\d{2}[- ]?\d{4}$/.test(value)) return numberIndex.get(value.replace(/[- ]/, ''));
  }

  function validNumber(input) {
    input.setCustomValidity(input.value && !listingId(input.value) ? '등록된 매물번호 7자리를 확인해 주세요.' : '');
    return input.reportValidity();
  }

  for (const input of [$('#lookup-number'), $('#listing'), $('#log-listing'), $('#request-listing')]) {
    input.addEventListener('input', () => input.setCustomValidity(''));
    input.form.addEventListener('reset', () => input.setCustomValidity(''));
  }
  $('#lookup-form').hidden = !numberIndex.size;
  $('#lookup-form').addEventListener('submit', event => {
    event.preventDefault();
    const input = $('#lookup-number');
    if (validNumber(input)) listingLink(listingId(input.value)).click();
  });

  function filterQuery(form) {
    const query = new URLSearchParams(new FormData(form));
    for (const [key, value] of [...query]) if (!value) query.delete(key);
    if (query.has('listing')) query.set('listing', listingId(query.get('listing')));
    return query;
  }

  function feedback(code) {
    return code === 401 || code === 403 ? '관리자 로그인을 확인해 주세요.' : '조회할 수 없습니다. 잠시 뒤 다시 시도해 주세요.';
  }

  function listingLink(id, at) {
    const link = element('a', labelNumber(id), 'listing-link');
    if (document.body.dataset.inventory === 'public') {
      const query = new URLSearchParams({id});
      if (at) query.set('at', String(at));
      link.href = (staff ? '/staff/api/' : '/api/admin/') + 'listing?' + query;
      link.title = '관리자용 매물 정보 보기';
    } else link.href = '/cars/' + encodeURIComponent(id) + '/';
    link.target = '_blank';
    link.rel = 'noopener';
    return link;
  }

  function listingCell(item) {
    const cell = document.createElement('td');
    cell.append(item.listingId ? listingLink(item.listingId, item.receivedAt) : '—');
    return cell;
  }

  function labelCells(table) {
    const headers = [...table.tHead.rows[0].cells].map(cell => cell.textContent);
    for (const row of table.tBodies[0].rows) {
      for (const cell of row.cells) cell.dataset.label = headers[cell.cellIndex];
    }
  }

  function row(item) {
    const entry = document.createElement('li');
    const meta = element('div', '', 'inquiry-meta');
    const badge = element('span', statuses[item.status], 'badge ' + item.status);
    meta.append(badge, element('span', item.receipt), element('time', kst.format(item.createdAt)));
    const contact = element('p', '', 'contact');
    contact.append(element('strong', item.contact), listingLink(item.listingId, item.createdAt));
    entry.append(meta, contact, element('p', item.message, 'message'));
    const form = document.createElement('form');
    const label = element('label', '처리 상태');
    const status = document.createElement('select');
    status.id = 'status-' + item.receipt;
    label.htmlFor = status.id;
    for (const [value, text] of Object.entries(statuses)) {
      const option = element('option', text);
      option.value = value;
      status.append(option);
    }
    status.value = item.status;
    const save = element('button', '변경 저장', 'btn secondary');
    const note = element('span', '');
    note.setAttribute('role', 'status');
    form.append(label, status, save, note);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      save.disabled = status.disabled = true;
      note.textContent = '';
      try {
        const result = await api('consultations/' + item.receipt, {
          method: 'PATCH',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({status: status.value, version: item.version})
        });
        item.version = result.version;
        status.value = result.status;
        badge.className = 'badge ' + result.status;
        badge.textContent = statuses[result.status];
        if ($('#status').value && $('#status').value !== result.status) {
          await loadInbox();
          $('#inbox-feedback').textContent = '처리 상태를 저장했습니다.';
          return;
        }
        note.textContent = '저장했습니다.';
      } catch (code) {
        note.textContent = code === 409 ? '다른 관리자가 수정했습니다. 문의를 다시 조회해 주세요.' : feedback(code);
      } finally {
        save.disabled = status.disabled = false;
      }
    });
    entry.append(form);
    return entry;
  }

  async function loadInbox(append = false) {
    inboxRequest?.abort();
    const controller = new AbortController();
    inboxRequest = controller;
    const note = $('#inbox-feedback');
    const query = filterQuery(inboxForm);
    if (append && nextPage) query.set('before', nextPage);
    more.hidden = true;
    if (!append) inbox.replaceChildren();
    note.textContent = '문의함을 불러오고 있습니다.';
    try {
      const result = await api('consultations?' + query, {signal: controller.signal});
      if (controller.signal.aborted) return;
      inbox.append(...result.consultations.map(row));
      nextPage = result.next;
      more.hidden = nextPage === null;
      note.textContent = inbox.children.length ? '' : '문의가 없습니다.';
    } catch (code) {
      if (!controller.signal.aborted) note.textContent = feedback(code);
    }
  }

  const logForm = $('#log-filter');
  const logBack = $('#log-back');
  const logMore = $('#log-more');
  const logTable = $('#activity');
  const logTime = new Intl.DateTimeFormat('ko-KR', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', timeZone: 'Asia/Seoul'
  });
  let logFilters = filterQuery(logForm);
  let logRequest;
  let selectedVisit;
  let selectedVisitor;
  let requestLog;
  const activityHead = logTable.tHead.rows[0];
  const activityLabels = Array.from(activityHead.cells, cell => cell.textContent);
  const visitorLabels = ['마지막 활동 (KST)', '방문자', '최근 유입', '방문 · 행동', '마지막 행동', '매물번호'];
  let nextLog;
  let partialLog = false;

  const crawlerWarning = '자동 수집 로그를 불러오지 못해 일부 봇 기록이 빠졌습니다. 새로고침해 주세요.';
  const requestCategories = {chatgpt: 'ChatGPT 열람', other_ai: '기타 AI 열람', automated: '수집·미리보기 등'};
  const agentLabels = {
    'ChatGPT-User': 'ChatGPT 사용자 요청', 'ChatGPT-Agent': 'ChatGPT 에이전트',
    'OAI-SearchBot': 'OpenAI 검색 봇', GPTBot: 'OpenAI 수집 봇',
    'Claude-User': 'Claude 사용자 요청', 'Claude-SearchBot': 'Claude 검색 봇', ClaudeBot: 'Claude 수집 봇',
    'Perplexity-User': 'Perplexity 사용자 요청', PerplexityBot: 'Perplexity 검색 봇',
    'MistralAI-User': 'Mistral 사용자 요청', DuckAssistBot: 'DuckAssist 사용자 요청',
    'meta-externalagent': 'Meta 수집 봇', 'meta-externalfetcher': 'Meta 사용자 요청',
    'kakaotalk-scrap': '카카오톡 미리보기', facebookexternalhit: 'Meta 미리보기',
    Twitterbot: 'X 미리보기', Discordbot: 'Discord 미리보기', TelegramBot: '텔레그램 미리보기',
    'Slackbot-LinkExpanding': 'Slack 미리보기', LinkedInBot: 'LinkedIn 미리보기',
    Yeti: '네이버 검색 봇', Daumoa: '다음 검색 봇', Googlebot: '구글 검색 봇', GoogleOther: '구글 일반 수집 봇',
    Bingbot: '빙 검색 봇', YandexBot: '얀덱스 검색 봇', Baiduspider: '바이두 검색 봇',
    CCBot: 'Common Crawl 수집 봇', HeadlessChrome: '자동화 브라우저',
    curl: '명령줄 요청', wget: '파일 다운로드 도구', 'python-requests': 'Python 요청',
    'python-httpx': 'Python 요청', 'go-http-client': 'Go 요청', axios: 'HTTP 요청 도구'
  };

  function agentCell(tag, agent) {
    const label = agent === 'other-bot' ? '기타 봇' : agentLabels[agent] ?? agent;
    const cell = document.createElement(tag);
    if (tag === 'th') {
      const button = element('button', label, 'text-link');
      button.type = 'button';
      button.setAttribute('aria-label', label + ' (' + agent + ') 요청 기록 보기');
      button.addEventListener('click', () => openRequestLog('agent:' + agent, label));
      cell.append(button);
    } else cell.textContent = label;
    if (agentLabels[agent]) cell.append(element('small', agent));
    return cell;
  }

  function visitorRow(item) {
    const line = document.createElement('tr');
    const user = document.createElement('td');
    const short = item.visitorId.slice(0, 8);
    const link = element('button', short, 'visit-link');
    link.type = 'button';
    link.setAttribute('aria-label', '방문자 ' + short + '의 행동 보기');
    link.addEventListener('click', () => {
      selectedVisitor = item;
      loadLog();
      logBack.focus();
      window.scrollTo(0, 0);
    });
    user.append(link);
    if (item.internal) user.append(element('small', '관리자'));
    if (item.visitOnly) user.append(element('small', '단일 방문'));
    const origin = originCell(item);
    const action = element('td', events[item.name]);
    action.append(element('small', pages[item.page]));
    line.append(element('td', logTime.format(item.receivedAt)), user, origin,
      element('td', item.visitCount + '회 · ' + item.actionCount + '건'), action, listingCell(item));
    return line;
  }

  function activityRow(item) {
    const line = document.createElement('tr');
    if (requestLog) {
      line.append(element('td', logTime.format(item.receivedAt)), agentCell('td', item.detail),
        element('td', pages[item.page]), listingCell(item));
      return line;
    }
    const visit = element('td', '—');
    if (item.visitId) {
      const short = item.visitId.slice(0, 8);
      if (selectedVisit) visit.textContent = short;
      else {
        const button = element('button', short, 'visit-link');
        button.type = 'button';
        button.setAttribute('aria-label', '방문 ' + short + '의 전체 행동 보기');
        button.addEventListener('click', () => {
          selectedVisit = item;
          loadLog();
          logBack.focus();
          window.scrollTo(0, 0);
        });
        visit.replaceChildren(button);
      }
    }
    if (item.internal) visit.append(element('small', '관리자'));
    const origin = originCell(item);
    const action = element('td', events[item.name] ?? item.name);
    if (item.actionCount > 1) action.append(element('small', item.actionCount + '회 연속'));
    if (item.lastPhoto) action.append(element('small', '마지막 사진 ' + item.lastPhoto + '번'));
    if (item.detail) action.append(element('small', details[item.detail]));
    line.append(element('td', logTime.format(item.receivedAt)), visit, origin,
      element('td', pages[item.page]), action, listingCell(item));
    return line;
  }

  const directLabels = ['접속 국가', '기기', '브라우저', '앱 단서', '첫 주소 매개변수 이름', '봇 의심 근거'];
  const devices = {mobile: '모바일', tablet: '태블릿', desktop: 'PC', unknown: '기기 미확인'};
  const botHints = {verified: 'Cloudflare 인증 봇', score: 'Cloudflare 자동화 점수',
    webdriver: 'WebDriver', headless: 'Headless Chrome', ua_conflict: '브라우저 버전 불일치'};
  const countries = Intl.DisplayNames && new Intl.DisplayNames('ko', {type: 'region'});
  function directValues(item) {
    if (item.channel !== 'direct' || !item.directDevice) return directLabels.map(() => '');
    const keys = item.directQueryKeys;
    return [
      item.directCountry ? countries?.of(item.directCountry) ?? item.directCountry : '국가 미확인',
      devices[item.directDevice], item.directBrowser === 'unknown' ? '브라우저 미확인' : item.directBrowser,
      item.directApp === 'webview' ? '앱 내 웹뷰' : channels[item.directApp] ?? '',
      keys == null ? '' : keys.split(',').map(key => key === 'other' ? '기타' : key).join(', ') || '없음',
      botHints[item.directBotHint] ?? '',
    ];
  }
  function appendDirectContext(cell, item) {
    if (item.channel !== 'direct' || !item.directDevice) return;
    const [country, device, browser, app, keys, bot] = directValues(item);
    cell.append(element('small', [country, device, browser, app].filter(Boolean).join(' · ')));
    if (keys) cell.append(element('small', '주소 매개변수 ' + keys));
    if (bot) cell.append(element('small', '봇 의심 · ' + bot));
  }

  const exportLog = $('#export-log');
  const exportAgents = $('#export-agents');
  let exportQuery;
  let exporting;

  function csvRow(fields) {
    return fields.map(value => {
      let text = String(value ?? '');
      if (/^\s*[=+@-]/.test(text)) text = "'" + text;
      return '"' + text.replaceAll('"', '""') + '"';
    }).join(',') + '\r\n';
  }
  function downloadCsv(name, chunks) {
    const url = URL.createObjectURL(new Blob(['\uFEFF', ...chunks], {type: 'text/csv;charset=utf-8'}));
    const link = document.createElement('a');
    link.href = url;
    link.download = name + '-' + periodTitle().replaceAll(' ', '') + '.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  // Use the applied filters (including visitor/visit drill-down), not just the
  // visible rows. Always stop on partial reads instead of exporting a truncated file.
  exportLog.addEventListener('click', async () => {
    if (exporting) return exporting.abort();
    const controller = new AbortController();
    const query = new URLSearchParams(exportQuery);
    if (query.has('days')) {
      const now = Date.now();
      query.set('from', kstDay(now - (Number(query.get('days')) - 1) * 86400000));
      query.set('to', kstDay(now));
      query.delete('days');
    }
    query.set('export', '1');
    const grouped = query.get('view') === 'visitors';
    const requests = Boolean(requestLog);
    const chunks = [csvRow(requests ? ['수신 시각 (KST)', '요청 주체', '화면', '매물번호'] : grouped
      ? ['마지막 활동 (KST)', '방문자 ID', '최근 유입', '방문 수', '행동 수', '마지막 행동', '매물번호', ...directLabels]
      : ['수신 시각 (KST)', '방문 ID', '유입 경로', '화면', '행동', '세부 항목', '행동 수', '마지막 사진', '매물번호', '관리자', ...directLabels])];
    const progress = $('#export-feedback');
    let count = 0;
    exporting = controller;
    exportLog.textContent = '다운로드 취소';
    progress.textContent = 'CSV를 준비하고 있습니다.';
    try {
      for (;;) {
        const result = await api('events?' + query, {signal: controller.signal});
        if (controller.signal.aborted) return;
        if (result.crawlerUnavailable || (result.next && result.next === query.get('before'))) throw new Error();
        const rows = grouped ? result.visitors : result.events;
        const lines = rows.map(item => {
          const time = kstString(item.receivedAt).slice(0, 23).replace('T', ' ');
          const channel = channels[item.channel] ?? item.channel;
          const number = item.listingId ? labelNumber(item.listingId) : '';
          if (requests) return csvRow([time, item.detail, pages[item.page], number]);
          const action = events[item.name] ?? item.name;
          return csvRow(grouped
            ? [time, item.visitorId, channel, item.visitCount, item.actionCount, action, number, ...directValues(item)]
            : [time, item.visitId, channel, pages[item.page],
              action, details[item.detail] ?? item.detail, item.actionCount, item.lastPhoto, number, item.internal ? '예' : '', ...directValues(item)]);
        });
        chunks.push(new Blob([lines.join('')]));
        count += rows.length;
        progress.textContent = format(count) + '행을 준비했습니다.';
        if (!result.next) break;
        query.set('before', result.next);
      }
      downloadCsv(requests ? '요청기록' : grouped ? '방문자' : '행동로그', chunks);
      progress.textContent = format(count) + '행의 CSV를 생성했습니다.';
    } catch {
      if (!controller.signal.aborted) progress.textContent = '모든 기록을 불러오지 못해 CSV를 생성하지 않았습니다. 다시 시도해 주세요.';
    } finally {
      if (exporting === controller) {
        if (controller.signal.aborted) progress.textContent = '';
        exporting = null;
        exportLog.textContent = 'CSV 다운로드';
      }
    }
  });

  async function fetchLog(query, signal) {
    for (;;) {
      const result = await api('events?' + query, {signal});
      if (!result.next || result.crawlerUnavailable || result.visitors || result.events.length) return result;
      if (query.get('before') === result.next) throw new Error();
      query.set('before', result.next);
    }
  }

  async function loadLog(append = false) {
    logRequest?.abort();
    const controller = new AbortController();
    logRequest = controller;
    const query = periodQuery();
    query.set('view', 'log');
    if (!requestLog) query.set('scope', 'visits');
    if (!append) {
      exporting?.abort();
      exportLog.disabled = true;
      $('#export-feedback').textContent = '';
    }
    const note = $('#log-feedback');
    const body = logTable.tBodies[0];
    const grouped = !requestLog && !selectedVisit && !selectedVisitor && logFilters.get('view') === 'visitors';
    const scope = [periodTitle(),
      grouped ? '마지막 활동 최신순' : selectedVisit ? '행동 순서' : '수신 최신순'];
    const labels = requestLog ? ['수신 시각 (KST)', '요청 주체', '화면', '매물번호'] : grouped ? visitorLabels : activityLabels;
    activityHead.replaceChildren(...labels.map(label => {
      const heading = element('th', label);
      heading.scope = 'col';
      return heading;
    }));
    logForm.hidden = Boolean(requestLog || selectedVisit || selectedVisitor);
    logBack.hidden = !logForm.hidden;
    logBack.textContent = selectedVisit?.fromAcquisition ? '← 방문 경로로' : selectedVisitor && selectedVisit ? '← 방문자 기록으로' : '← 목록으로';
    if (requestLog) {
      query.set('name', requestLog.name);
      if (requestLog.listing) query.set('listing', requestLog.listing);
      scope.push(requestLog.label);
      logBack.textContent = '← AI·봇 요청으로';
    } else if (selectedVisitor) {
      query.set('visitor', selectedVisitor.visitorId);
      scope.push('방문자 ' + selectedVisitor.visitorId.slice(0, 8));
    }
    if (selectedVisit) {
      query.set('visit', selectedVisit.visitId);
      scope.push('방문 ' + selectedVisit.visitId.slice(0, 8), '첫 화면 ' +
        [pages[selectedVisit.entryPage], labelNumber(selectedVisit.entryListing)].filter(Boolean).join(' '));
    } else if (selectedVisitor) {
      scope.push('방문 ID를 선택하면 해당 방문의 행동을 순서대로 볼 수 있습니다.');
    } else if (!requestLog) {
      for (const [key, value] of logFilters) query.set(key, value);
      if (query.has('listing')) scope.push('매물 ' + labelNumber(query.get('listing')));
      scope.push(grouped
        ? '같은 브라우저의 30일간 활동을 익명 ID로 묶습니다. ID가 없는 방문은 따로 표시합니다.'
        : '방문과 상담 행동만 표시합니다. 방문 ID를 누르면 해당 방문의 전체 행동을 볼 수 있습니다.');
    }
    if (!requestLog && $('#include-internal').checked) query.set('includeInternal', '1');
    $('#log-scope').textContent = scope.join(' · ');
    if (append) query.set('before', nextLog);
    else {
      partialLog = false;
      exportQuery = new URLSearchParams(query);
      body.replaceChildren();
      logTable.hidden = true;
    }
    logMore.textContent = selectedVisit ? '다음 행동 더 보기' : '이전 기록 더 보기';
    logMore.hidden = true;
    note.textContent = requestLog ? '요청 기록을 불러오고 있습니다.' : '행동 로그를 불러오고 있습니다.';
    try {
      const result = await fetchLog(query, controller.signal);
      if (controller.signal.aborted) return;
      body.append(...(grouped ? result.visitors.map(visitorRow) : result.events.map(activityRow)));
      labelCells(logTable);
      logTable.hidden = !body.children.length;
      partialLog ||= Boolean(result.crawlerUnavailable);
      exportLog.disabled = logTable.hidden || partialLog;
      nextLog = result.next;
      logMore.hidden = !nextLog;
      note.textContent = partialLog ? crawlerWarning : logTable.hidden ? '조건에 맞는 기록이 없습니다.' : '';
    } catch (code) {
      if (controller.signal.aborted) return;
      note.textContent = feedback(code);
      logMore.hidden = !append;
    }
  }

  for (const [selector, labels] of [['#channel', channels], ['#event-name', events]]) {
    const options = Object.entries(labels);
    if (selector === '#channel') options.sort((a, b) => a[1].localeCompare(b[1], 'ko'));
    for (const [value, label] of options) $(selector).add(new Option(value === 'chatgpt' ? 'ChatGPT 링크·앱' : label, value));
  }
  $('#include-internal').addEventListener('change', () => {
    selectedVisitor = selectedVisit = null;
    loadLog();
  });
  $('#log-view').addEventListener('change', () => logForm.requestSubmit());
  logForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!validNumber($('#log-listing'))) return;
    logFilters = filterQuery(logForm);
    loadLog();
  });
  logBack.addEventListener('click', () => {
    if (requestLog) {
      closeRequestLog();
      $('#traffic-mode [data-mode="agents"]').focus();
      loadTraffic();
      return;
    }
    if (selectedVisit?.fromAcquisition) {
      selectedVisit = null;
      location.hash = '/acquisition';
      return;
    }
    if (selectedVisit) selectedVisit = null;
    else selectedVisitor = null;
    loadLog();
    (selectedVisitor ? logBack : $('#log-view')).focus();
  });
  logMore.addEventListener('click', () => loadLog(true));

  const format = count => (count ?? 0).toLocaleString('ko-KR');

  function renderDiscovery(rows) {
    const report = $('#discovery-report');
    if (!report) return;
    const table = report.querySelector('table');
    const byTheme = new Map(rows.map(item => [item.theme, item]));
    const body = table.tBodies[0];
    body.replaceChildren();
    for (const [slug, title] of Object.entries(themes)) {
      const item = byTheme.get(slug);
      if (!item) continue;
      const row = body.insertRow();
      const heading = element('th', title);
      heading.scope = 'row';
      row.append(heading);
      for (const key of ['impressions', 'clicks', 'pickImpressions', 'pickClicks']) {
        row.append(element('td', format(item[key])));
      }
      row.append(element('td', format(item.receipts) + '건', item.receipts > 0 ? 'received' : ''));
    }
    labelCells(table);
    report.hidden = !body.rows.length;
  }

  function renderActions(totals) {
    const names = ['search_submit', 'gallery_open', 'inspection_view', 'favorite_add', 'consultation_open', 'consultation_submit'];
    const max = Math.max(1, ...names.map(name => totals[name] ?? 0));
    const actions = $('#actions');
    const all = $('#event-totals');
    actions.replaceChildren();
    all.replaceChildren();
    for (const name of names) {
      const row = document.createElement('div');
      const value = element('dd', '');
      const bar = document.createElement('progress');
      bar.setAttribute('aria-hidden', 'true');
      bar.max = max;
      bar.value = totals[name] ?? 0;
      value.append(bar, element('span', format(totals[name])));
      row.append(element('dt', events[name]), value);
      actions.append(row);
    }
    for (const [name, label] of Object.entries(events)) {
      const row = document.createElement('div');
      row.append(element('dt', label), element('dd', format(totals[name])));
      all.append(row);
    }
    $('#show-events').hidden = false;
  }

  $('#show-events').addEventListener('click', event => {
    const expanded = $('#breakdown').hidden;
    $('#breakdown').hidden = !expanded;
    $('#actions').hidden = expanded;
    event.currentTarget.setAttribute('aria-expanded', String(expanded));
    event.currentTarget.querySelector('span').textContent = expanded ? '주요 행동만' : '전체 보기';
  });

  function renderSources(sources, visits) {
    const grouped = new Map();
    for (const item of sources) {
      const name = sourceName(item);
      grouped.set(name, (grouped.get(name) ?? 0) + item.visits);
    }
    const sorted = [...grouped].sort((a, b) => b[1] - a[1]);
    const parts = sorted.slice(0, 5);
    // Include the long tail in the total even when only the top sources are returned.
    if (parts.reduce((sum, [, n]) => sum + n, 0) < visits) {
      const top = parts.slice(0, 4);
      parts.splice(4, parts.length, ['그 외 경로', visits - top.reduce((sum, [, n]) => sum + n, 0)]);
    }
    const donut = $('.donut');
    const svg = donut.querySelector('svg');
    const legend = $('#source-legend');
    svg.replaceChildren();
    legend.replaceChildren();
    donut.hidden = legend.hidden = !visits;
    $('#source-chart .empty').hidden = Boolean(visits);
    if (!visits) return;
    $('#source-total').textContent = format(visits);
    let offset = 0;
    parts.forEach(([label, count], index) => {
      const percent = count / visits * 100;
      const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      const gap = parts.length > 1 ? Math.min(0.55, percent / 4) : 0;
      const attributes = {cx: 60, cy: 60, r: 50, pathLength: 100,
        'stroke-dasharray': (percent - gap) + ' 100', 'stroke-dashoffset': -offset, class: 'series-' + index};
      for (const [key, value] of Object.entries(attributes)) circle.setAttribute(key, value);
      svg.append(circle);
      offset += percent;
      const item = element('li', '', 'series-' + index);
      item.append(element('span', label), element('strong', format(count)),
        element('small', percent > 0 && percent < 0.1 ? '<0.1%' : +percent.toFixed(1) + '%'));
      legend.append(item);
    });
  }

  function renderListings(rows) {
    const listings = new Map();
    for (const event of rows) {
      if (!listings.has(event.listingId)) listings.set(event.listingId, {});
      listings.get(event.listingId)[event.name] = event.count;
    }
    const table = $('#listing-totals');
    const body = table.tBodies[0];
    body.replaceChildren();
    const ordered = [...listings].sort(([, a], [, b]) => (b.listing_view ?? 0) - (a.listing_view ?? 0));
    for (const [listing, counts] of ordered) {
      const line = document.createElement('tr');
      const id = document.createElement('th');
      id.scope = 'row';
      id.append(listingLink(listing));
      line.append(id);
      for (const name of ['listing_view', 'gallery_open', 'inspection_view', 'consultation_submit', 'consultation_received']) {
        line.append(element('td', format(counts[name])));
      }
      const cell = document.createElement('td');
      const logs = element('button', '로그 보기', 'text-link');
      logs.type = 'button';
      logs.setAttribute('aria-label', labelNumber(listing) + ' 행동 로그 보기');
      logs.addEventListener('click', () => {
        logForm.reset();
        $('#log-listing').value = labelNumber(listing);
        logFilters = filterQuery(logForm);
        selectedVisitor = selectedVisit = null;
        location.hash = '/log';
      });
      cell.append(logs);
      line.append(cell);
      body.append(line);
    }
    labelCells(table);
    table.hidden = !body.children.length;
    $('#listing-empty').hidden = !table.hidden;
  }

  const sourceForm = $('#source-filters');
  const sourceViews = $('#source-view');
  const sourceTable = $('#acquisition');
  const sourceBack = $('#source-back');
  const sourcePager = $('#source-pager');
  const kinds = Object.fromEntries([...$('#source-kind').options].map(option => [option.value, option.text]));
  const signals = {utm: 'UTM', ad: '클릭 식별자', referral: '외부 도메인', direct: '출처 단서 없음'};
  const dimensions = {source: '출처', type: '유입 유형', entry: '첫 화면', campaign: '캠페인', paths: '방문 경로'};
  let group = 'source';
  let sourcePage = 0;
  let drill;
  let trafficRequest;
  let trafficMode = 'visits';

  function conversion(row) {
    return row.visits ? (row.converted / row.visits * 100).toLocaleString('ko-KR', {maximumFractionDigits: 2}) + '%' : '—';
  }

  const appVisit = row => row.kind === 'app' || row.medium === 'app';
  function sourceName(row) {
    if (row.channel === 'chatgpt' && !row.medium && !row.kind) return 'ChatGPT';
    if (appVisit(row)) return (row.channel === 'chatgpt' ? 'ChatGPT' : channels[row.channel]) + ' 앱';
    const key = row.sourceKey ?? row.sourceTag ?? (row.signal === 'referral' ? row.referrerHost : null);
    return !key || key === row.channel ? channels[row.channel] ?? '정보 없음' : key;
  }

  function providerLabel(row) {
    if (appVisit(row)) return '';
    return !['external', 'other'].includes(row.channel) && sourceName(row) !== channels[row.channel] ? channels[row.channel] : '';
  }

  function originCell(row) {
    const title = sourceName(row);
    const cell = element('td', title, 'origin');
    const extra = [providerLabel(row), row.mediumTag ?? (row.channel === 'direct' ? '' : media[row.medium]), row.campaign];
    if (row.referrerHost && row.referrerHost !== title) extra.push(row.referrerHost);
    if (row.entryPage) extra.push('첫 화면 ' + pages[row.entryPage]);
    cell.append(element('small', extra.filter(Boolean).join(' · ')));
    appendDirectContext(cell, row);
    return cell;
  }

  function addPathRow(item) {
    const row = document.createElement('tr');
    const rawSource = {...item, sourceKey: undefined};
    const title = sourceName(rawSource);
    const origin = element('th', title);
    const evidence = appVisit(item) ? '앱 식별 정보' : signals[item.signal] ?? (item.channel === 'direct' ? signals.direct : '기존 분류');
    const kind = kinds[item.kind] ?? media[item.medium];
    origin.append(element('small', [providerLabel(rawSource), evidence, kind !== title && kind].filter(Boolean).join(' · ')));
    if (item.referrerHost && item.referrerHost !== title) origin.append(element('small', item.referrerHost));
    appendDirectContext(origin, item);
    const medium = element('td', item.mediumTag ?? media[item.medium]);
    medium.append(element('small', item.campaign ?? '캠페인 없음'));
    const path = element('td', '', 'journey');
    const steps = [{page: item.entryPage, listingId: item.entryListing, receivedAt: item.startedAt}, ...item.nextPages];
    steps.forEach((step, index) => {
      if (index) path.append(' → ');
      const label = pages[step.page];
      if (step.listingId) {
        const link = listingLink(step.listingId, step.receivedAt);
        link.title = '매물번호 ' + labelNumber(step.listingId);
        link.textContent = label + ' ' + labelNumber(step.listingId);
        path.append(link);
      } else path.append(label);
    });
    if (item.views > steps.length) path.append(' …');
    const visit = element('td', logTime.format(item.startedAt));
    visit.append(element('small', item.visitId.slice(0, 8)));
    const action = document.createElement('td');
    const logs = element('button', '행동 보기', 'text-link');
    logs.type = 'button';
    logs.addEventListener('click', () => {
      selectedVisitor = null;
      selectedVisit = {...item, fromAcquisition: true};
      location.hash = '/log';
    });
    action.append(logs);
    row.append(origin, medium, visit, path, element('td', format(item.receipts)), action);
    sourceTable.tBodies[0].append(row);
  }

  function addSourceRow(item) {
    const row = document.createElement('tr');
    const labels = {source: sourceName(item), type: kinds[item.kind] ?? '미확인',
      entry: pages[item.entryPage], campaign: item.campaign ?? '캠페인 없음'};
    const label = labels[group];
    const origin = element('th', label);
    row.append(origin);
    for (const field of ['visitors', 'visits', 'views', 'opens', 'receipts']) row.append(element('td', format(item[field])));
    row.append(element('td', conversion(item)));
    const action = document.createElement('td');
    const show = element('button', '경로 보기', 'text-link');
    show.type = 'button';
    show.setAttribute('aria-label', label + ' 방문 경로 보기');
    show.addEventListener('click', () => {
      const filters = {source: {source: item.sourceKey, channel: item.channel},
        type: {kind: item.kind}, entry: {entry: item.entryPage}, campaign: {campaign: item.campaign ?? '-'}};
      drill = {label, group, page: sourcePage, filters: filters[group]};
      group = 'paths';
      sourcePage = 0;
      loadTraffic();
      window.scrollTo(0, 0);
      sourceBack.focus({preventScroll: true});
    });
    action.append(show);
    row.append(action);
    sourceTable.tBodies[0].append(row);
  }

  // Reuse the paginated log and CSV reader without adding a second bot entry
  // to the visit log. The two sets of filters stay independent.
  function openRequestLog(name, label) {
    requestLog = {name, label};
    selectedVisitor = selectedVisit = null;
    $('#agent-summary').hidden = true;
    $('#request-history').hidden = false;
    $('#request-history').append($('#log-surface'));
    logTable.setAttribute('aria-label', label + ' 요청 기록');
    logTable.removeAttribute('aria-labelledby');
    $('#request-filter').hidden = false;
    $('#request-filter').reset();
    loadLog();
    logBack.focus();
  }

  function closeRequestLog() {
    if (!requestLog) return;
    logRequest?.abort();
    exporting?.abort();
    requestLog = null;
    $('#panel-log').append($('#log-surface'));
    logTable.removeAttribute('aria-label');
    logTable.setAttribute('aria-labelledby', 'tab-log');
    $('#request-filter').hidden = $('#request-history').hidden = true;
    $('#agent-summary').hidden = false;
  }

  $('#request-filter').addEventListener('submit', event => {
    event.preventDefault();
    if (!requestLog || !validNumber($('#request-listing'))) return;
    requestLog.listing = filterQuery(event.currentTarget).get('listing');
    loadLog();
  });
  $('#all-requests').addEventListener('click', () => openRequestLog('agent_view', '전체 요청'));
  $('#chatgpt-requests').addEventListener('click', () => openRequestLog('chatgpt_view', 'ChatGPT 열람'));

  function renderAgents({agents, crawlerUnavailable}) {
    const table = $('#agents');
    table.tBodies[0].replaceChildren();
    for (const item of agents) {
      const line = document.createElement('tr');
      line.append(agentCell('th', item.agent), element('td', requestCategories[item.category]));
      for (const value of [item.count - item.listings, item.listings, item.count]) line.append(element('td', format(value)));
      table.tBodies[0].append(line);
    }
    labelCells(table);
    table.hidden = !agents.length;
    const counts = {chatgpt: 0, other_ai: 0, automated: 0};
    for (const row of agents) counts[row.category] += row.count;
    const total = counts.chatgpt + counts.other_ai + counts.automated;
    const metrics = [total, counts.chatgpt, counts.other_ai, counts.automated];
    $('#agent-metrics').querySelectorAll('strong').forEach((node, i) => {
      node.textContent = crawlerUnavailable ? '—' : format(metrics[i]);
    });
    $('#agent-feedback').textContent = crawlerUnavailable ? crawlerWarning : total ? '' : '이 기간에 식별된 자동 요청이 없습니다.';
    $('.request-links').hidden = !total;
    $('#chatgpt-requests').hidden = !counts.chatgpt;
    exportAgents.hidden = crawlerUnavailable || !total;
    exportAgents.onclick = () => downloadCsv('자동요청', [
      csvRow(['요청 주체', '분류', '홈·목록', '매물 상세', '전체 요청']),
      ...agents.map(row => csvRow([row.agent, requestCategories[row.category], row.count - row.listings, row.listings, row.count])),
    ]);
  }

  async function loadTraffic() {
    trafficRequest?.abort();
    if (requestLog) return loadLog();
    const controller = new AbortController();
    trafficRequest = controller;
    exportAgents.hidden = true;
    if (trafficMode === 'agents') {
      const query = periodQuery();
      query.set('view', 'agents');
      $('#agents').hidden = $('.request-links').hidden = true;
      $('#agent-metrics').querySelectorAll('strong').forEach(node => { node.textContent = '—'; });
      const note = $('#agent-feedback');
      note.textContent = '요청 기록을 불러오고 있습니다.';
      try {
        const result = await api('events?' + query, {signal: controller.signal});
        if (!controller.signal.aborted) renderAgents(result);
      } catch (code) {
        if (!controller.signal.aborted) note.textContent = feedback(code);
      }
      return;
    }
    const query = filterQuery(sourceForm);
    for (const [key, value] of periodQuery()) query.set(key, value);
    query.set('scope', 'visits');
    query.set('view', 'acquisition');
    query.set('group', group);
    query.set('page', sourcePage);
    if (drill) for (const [key, value] of Object.entries(drill.filters)) query.set(key, value);
    for (const button of sourceViews.children) button.setAttribute('aria-pressed', String(button.dataset.group === group));
    const note = $('#source-feedback');
    note.textContent = '유입 경로를 불러오고 있습니다.';
    sourceBack.hidden = !drill;
    sourceBack.textContent = drill ? '← ' + drill.label + ' · ' + dimensions[drill.group] + ' 목록으로' : '';
    sourceTable.hidden = sourcePager.hidden = true;
    $('#source-help').textContent = '';
    $('#source-chart').hidden = true;
    $('#suspect-count').textContent = '';
    $('#missing-clues').hidden = true;
    const metrics = $('#source-metrics').querySelectorAll('strong');
    metrics.forEach(node => { node.textContent = '—'; });
    try {
      const result = await api('events?' + query, {signal: controller.signal});
      if (controller.signal.aborted) return;
      const {totals, rows} = result;
      $('#source-chart').hidden = false;
      renderSources(result.topSources, totals.visits);
      if (totals.visitsWithClues) {
        $('#suspect-count').textContent = '접속 단서 ' + format(totals.visitsWithClues) + '회 중 봇 의심 ' + format(totals.suspectedVisits) + '회';
      }
      if (totals.missingClues) {
        $('#missing-clues').textContent = '직접·미확인 중 ' + format(totals.missingClues) + '회는 접속 단서가 없어 봇 여부를 알 수 없습니다.';
        $('#missing-clues').hidden = false;
      }
      const values = [format(totals.visitors), format(totals.visits), format(totals.aiVisits), conversion(totals)];
      metrics.forEach((node, i) => { node.textContent = values[i]; });
      const paths = group === 'paths';
      const labels = paths ? ['출처 · 근거', '매체 · 캠페인', '방문 시작 (KST)', '화면 이동 순서', '접수', '상세']
        : [dimensions[group], '방문자', '방문', '페이지 조회', '상담창 열기', '실제 접수', '전환율', '방문 경로'];
      sourceTable.tHead.rows[0].replaceChildren(...labels.map(label => element('th', label)));
      sourceTable.tBodies[0].replaceChildren();
      sourceTable.classList.toggle('paths', paths);
      rows.forEach(paths ? addPathRow : addSourceRow);
      labelCells(sourceTable);
      sourceTable.hidden = !rows.length;
      sourcePager.hidden = !sourcePage && !result.hasMore;
      $('#source-pager span').textContent = (sourcePage + 1) + '페이지';
      $('#source-prev').disabled = sourcePage === 0;
      $('#source-next').disabled = !result.hasMore;
      note.textContent = rows.length ? '' : '조건에 맞는 방문이 없습니다.';
      $('#source-help').textContent = paths
        ? '최근 활동순으로 첫 화면부터 최대 6개 화면을 표시합니다. 행동 보기에서 방문별 상세 기록을 확인할 수 있습니다.'
        : '경로 보기를 누르면 방문별 첫 화면과 이후 이동 순서를 확인할 수 있습니다.';
    } catch (code) {
      if (!controller.signal.aborted) note.textContent = feedback(code);
    }
  }

  $('#traffic-mode').addEventListener('click', event => {
    const mode = event.target.dataset.mode;
    if (!mode || mode === trafficMode) return;
    closeRequestLog();
    trafficMode = mode;
    for (const button of event.currentTarget.children) {
      const selected = button.dataset.mode === mode;
      button.setAttribute('aria-pressed', String(selected));
      document.getElementById(button.getAttribute('aria-controls')).hidden = !selected;
    }
    loadTraffic();
  });

  function changeGroup(next) {
    group = next;
    drill = null;
    sourcePage = 0;
    loadTraffic();
  }

  sourceViews.addEventListener('click', event => {
    if (event.target.dataset.group) changeGroup(event.target.dataset.group);
  });
  sourceForm.addEventListener('change', () => changeGroup(group));
  sourceForm.addEventListener('reset', event => {
    event.preventDefault();
    $('#source-kind').value = $('#source-entry').value = '';
    sourceForm.elements.suspected.checked = false;
    changeGroup('source');
  });
  sourceBack.addEventListener('click', () => {
    group = drill.group;
    sourcePage = drill.page;
    drill = null;
    loadTraffic();
  });
  for (const [id, delta] of [['#source-prev', -1], ['#source-next', 1]]) {
    $(id).addEventListener('click', () => {
      sourcePage += delta;
      loadTraffic();
      window.scrollTo(0, 0);
    });
  }

  let reportUpdated = 0;
  async function loadReport() {
    reportRequest?.abort();
    const controller = new AbortController();
    reportRequest = controller;
    const note = $('#report-feedback');
    const query = periodQuery();
    query.set('scope', 'visits');
    if (listingFilter) query.set('listing', listingFilter);
    reportUpdated = 0;
    note.textContent = '방문 데이터를 불러오고 있습니다.';
    $('#main').setAttribute('aria-busy', 'true');
    try {
      const result = await api('events?' + query, {signal: controller.signal});
      if (controller.signal.aborted) return;
      const totals = Object.fromEntries(result.totals.map(event => [event.name, event.count]));
      const metrics = [result.status.visits, (totals.page_view ?? 0) + (totals.listing_view ?? 0),
        totals.listing_view, totals.consultation_received];
      $('#totals').querySelectorAll('strong').forEach((value, i) => { value.textContent = format(metrics[i]); });
      renderActions(totals);
      renderDiscovery(result.discovery ?? []);
      renderListings(result.listings);
      $('#listing-caption').textContent = listingFilter ? '선택한 매물의 건수' : '활동 건수 상위 25개 매물 · 상세 조회순';
      const last = result.status.lastReceivedAt;
      note.textContent = last ? '마지막 수집 ' + kst.format(last) + ' (KST)' : '선택한 기간에 수집된 이벤트가 없습니다.';
      reportUpdated = Date.now();
    } catch (code) {
      if (controller.signal.aborted) return;
      note.textContent = feedback(code);
    } finally {
      if (!controller.signal.aborted) {
        reportRequest = null;
        $('#main').setAttribute('aria-busy', 'false');
        $('#panel-reports').classList.toggle('unavailable', !reportUpdated);
      }
    }
  }

  async function loadPhotoExclusions() {
    const filter = $('#photo-exclusions-filter');
    const note = $('#photo-exclusions-feedback');
    const table = $('#photo-exclusions');
    const tableBody = table.tBodies[0];
    const morePhotos = $('#photo-exclusions-more');
    if (filter.disabled) return;
    filter.disabled = true;
    table.hidden = morePhotos.hidden = true;
    note.textContent = '사진 검사 결과를 불러오고 있습니다.';
    try {
      const response = await fetch('/_geo-photo-exclusions.json', {cache: 'no-store'});
      if (response.status === 404) {
        note.textContent = '아직 사진 검사 결과가 준비되지 않았습니다.';
        return;
      }
      if (!response.ok) throw response.status;
      const {listings, pending} = await response.json();
      const reasons = {'ad-contact': '연락처와 상담·상사 문구', 'ad-banner': '홍보 문구'};
      const noPhotos = listings.filter(item => item.excluded === item.total);
      photosLoaded = true;
      let visible = 25;

      function showListings() {
        const selected = filter.value === 'all-photos' ? noPhotos : listings;
        tableBody.replaceChildren();
        for (const item of selected.slice(0, visible)) {
          const row = document.createElement('tr');
          const listing = document.createElement('th');
          listing.scope = 'row';
          const link = element('a', item.name);
          link.href = '/cars/' + encodeURIComponent(item.listingId) + '/';
          listing.append(link, element('small', labelNumber(item.listingId)));
          if (item.excluded === item.total) listing.append(element('small', '사진 전부 제외', 'photo-exclusions-badge'));
          const labels = Object.entries(reasons)
            .filter(([code]) => item.reasons[code] > 0)
            .map(([code, label]) => label + ' ' + item.reasons[code] + '장');
          row.append(listing, element('td', item.excluded + ' / ' + item.total + '장'), element('td', labels.join(' · ')));
          tableBody.append(row);
        }
        labelCells(table);
        table.hidden = selected.length === 0;
        morePhotos.hidden = visible >= selected.length;
        const count = selected.length ? '매물 ' + selected.length.toLocaleString('ko-KR') + '대' : '해당 매물이 없습니다.';
        note.textContent = count + (pending ? ' · 검사 대기 사진 ' + pending.toLocaleString('ko-KR') + '장' : '');
      }

      filter.onchange = () => { visible = 25; showListings(); };
      morePhotos.onclick = () => { visible += 25; showListings(); };
      showListings();
    } catch (code) {
      note.textContent = feedback(code);
    } finally {
      filter.disabled = false;
    }
  }

  function setupMargins(onSaved) {
    const open = $('#edit-margins');
    const dialog = $('#margins');
    const form = $('#margin-form');
    const grid = $('#margin-bands');
    const note = $('#margin-feedback');
    const reset = $('#margin-reset');
    const save = $('#margin-save');
    const cancel = $('#margin-cancel');
    const example = $('#margin-example');
    const preview = $('#margin-prices');
    const labels = {maxPrice: '수집가 상한', domestic: '국산차 마진', imported: '수입차 마진'};
    let current;

    function inputs(bands) {
      grid.querySelectorAll('input').forEach(input => input.remove());
      bands.forEach((band, index) => {
        for (const [key, label] of Object.entries(labels)) {
          const input = document.createElement('input');
          input.setAttribute('aria-label', (index + 1) + '구간 ' + label + ' (만 원)');
          Object.assign(input, {type: 'number', min: key === 'maxPrice' ? 1 : 0, max: 2147483647,
            required: true, name: key + index, value: band[key]});
          grid.append(input);
        }
      });
      update();
    }

    function readBands() {
      return current.bands.map((_, i) => Object.fromEntries(Object.keys(labels).map(key =>
        [key, form.elements.namedItem(key + i).valueAsNumber])));
    }

    function update() {
      const bands = readBands();
      const ordered = bands.every((band, i) => i === 0 || band.maxPrice > bands[i - 1].maxPrice);
      note.textContent = ordered ? '' : '수집가 상한을 낮은 금액부터 순서대로 입력해 주세요.';
      const valid = ordered && form.checkValidity();
      save.disabled = !valid || JSON.stringify(bands) === JSON.stringify(current.bands);
      const price = example.valueAsNumber;
      const amount = (rows, key) => (price + (rows.find(row => price <= row.maxPrice)?.[key] ?? 0)).toLocaleString('ko-KR');
      preview.replaceChildren();
      if (valid && price > 0) {
        for (const [key, label] of [['domestic', '국산차'], ['imported', '수입차']]) {
          preview.append(element('span', label + ' ' + amount(current.bands, key) + ' → ' + amount(bands, key) + '만 원'));
        }
      }
    }

    open.hidden = false;
    open.onclick = async () => {
      open.disabled = true;
      $('#margin-result').textContent = '';
      $('#margin-editor').disabled = reset.disabled = save.disabled = true;
      note.textContent = '마진 설정을 불러오고 있습니다.';
      dialog.showModal();
      try {
        current = await api('margins');
        $('#margin-editor').disabled = reset.disabled = false;
        inputs(current.bands);
      } catch (code) {
        note.textContent = feedback(code);
      } finally {
        open.disabled = false;
      }
    };
    form.addEventListener('input', update);
    reset.onclick = () => inputs(current.defaults);
    cancel.onclick = () => dialog.close();
    dialog.oncancel = event => { if (cancel.disabled) event.preventDefault(); };
    form.onsubmit = async event => {
      event.preventDefault();
      if (save.disabled) return;
      const body = JSON.stringify({bands: readBands(), editVersion: current.editVersion});
      $('#margin-editor').disabled = reset.disabled = save.disabled = cancel.disabled = true;
      note.textContent = '저장 중입니다.';
      try {
        await api('margins', {method: 'POST', headers: {'Content-Type': 'application/json'}, body});
        dialog.close();
        $('#margin-result').textContent = '마진을 저장했습니다. 다음 조회부터 새 판매가가 표시됩니다.';
        onSaved();
      } catch (code) {
        note.textContent = code === 409 ? '다른 관리자가 설정을 변경했습니다. 닫고 다시 열어 확인해 주세요.'
          : '저장을 확인하지 못했습니다. 닫고 다시 열어 설정을 확인해 주세요.';
      } finally {
        cancel.disabled = false;
      }
    };
  }

  function setupApprovals() {
    const source = $('#approval-source');
    const status = $('#approval-feedback');
    const table = $('#approval-candidates');
    const body = table.tBodies[0];
    const pagination = $('#approval-pagination');
    const previous = $('#approval-prev');
    const next = $('#approval-next');
    const form = $('#approval-actions');
    const confirmed = $('#approval-confirm');
    const selectionBar = $('#approval-selection');
    const clearSelection = $('#approval-clear');
    const jump = $('#approval-jump');
    const buttons = [...form.querySelectorAll('button')];
    const sourceNames = {
      thebestcar: '더베스트카', 'carmodoo:no1-kcar': 'No.1 K-CAR', 'carmodoo:jym': '진영민',
      'carmodoo:mideum': '믿음', 'carmodoo:pocari': '포카리', 'carmodoo:insaeng': '인생',
      'carmodoo:gojunyong': '고준용', 'carmodoo:eutteum': '으뜸', 'carmodoo:hangisa': '한기사',
      'carmodoo:suwoncar': '수원카', 'carmodoo:gyeonggicar': '경기카',
    };
    const number = new Intl.NumberFormat('ko-KR');
    const publication = $('#publication');
    const resultNote = $('#approval-result');
    let publicationTimer;
    let publicationRequest;
    let data;
    let busy = false;

    const dialog = $('#disclosure');
    const editor = $('#disclosure-form');
    const editBusiness = $('#edit-business');
    const clearInfo = $('#disclosure-clear');
    const editMessage = $('#disclosure-feedback');
    const businessLabels = {
      name: '상호', representative: '대표자', number: '사업자등록번호 (000-00-00000)',
      address: '영업소 주소', phone: '대표전화', email: '공개 이메일 (선택)', fax: '팩스 (선택)',
      association: '매매사업조합', associationPhone: '조합 전화', associationAddress: '조합 주소',
      agent: '매매종사원 성명', card: '사원증번호',
    };
    const withdrawal = $('#withdraw-listing');
    const withdrawalNote = $('#withdraw-result');
    const optionLabels = {options: '차량 옵션 (쉼표로 구분)'};
    let editing;

    function openEditor(item) {
      if (busy || !data) return;
      editing = item;
      const values = item ? item.seller ?? {} : data.business;
      clearInfo.hidden = item ? !item.seller : !data.customBusiness;
      clearInfo.textContent = item ? '자동 수집값 사용' : '기본 정보로 복원';
      $('#disclosure-title').textContent = item ? '차량 옵션' : '공통 사업자·판매자 정보';
      $('#disclosure-note').textContent = item
        ? item.name + ' · ' + labelNumber(item.id) + ' · 확인한 옵션을 모두 입력하면 자동 수집 목록을 대체합니다. 장착 옵션이 없는 경우에만 ‘없음’으로 입력하세요.'
        : '사업자 정보는 사이트 하단에, 상사·조합·종사원 정보는 모든 매물 상세에 표시됩니다.';
      const fields = Object.entries(item ? optionLabels : businessLabels).map(([key, title]) => {
        const label = element('label', title);
        const field = document.createElement('input');
        field.name = key;
        field.required = !['fax', 'email'].includes(key);
        field.maxLength = key === 'options' ? 500 : 120;
        if (key === 'email') field.type = 'email';
        if (key === 'number') field.pattern = '[0-9]{3}-[0-9]{2}-[0-9]{5}';
        field.value = values[key] ?? '';
        label.append(field);
        return label;
      });
      $('#disclosure-fields').replaceChildren(...fields);
      editMessage.textContent = '';
      $('#disclosure-confirm').checked = false;
      dialog.showModal();
    }

    async function saveInfo(fields) {
      if (busy) return;
      busy = true;
      controls();
      try {
        await api('approvals', {
          method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            action: 'disclose', scope: editing ? 'seller' : 'business', editVersion: data.editVersion,
            source: data.source, revision: data.revision, page: data.page, ids: editing ? [editing.id] : [],
            confirmed: true, fields,
          }),
        });
        dialog.close();
        showProgress({stage: 'queued', requestedAt: Date.now()});
        refreshProgress();
        await load(data.source, data.page);
        resultNote.textContent = '표시 정보 변경을 저장했습니다. 매물 공개 승인 상태는 그대로입니다.';
        resultNote.hidden = false;
      } catch (code) {
        if (code === 409) {
          dialog.close();
          await load(data.source);
          status.textContent = '목록이나 표시 정보가 바뀌었습니다. 다시 확인해 주세요.';
        } else editMessage.textContent = code === 400 ? '입력 항목과 형식을 확인해 주세요.' : feedback(code);
      } finally {
        busy = false;
        controls();
      }
    }

    editBusiness.addEventListener('click', () => openEditor(null));
    $('#disclosure-close').addEventListener('click', () => dialog.close());
    editor.addEventListener('submit', event => {
      event.preventDefault();
      saveInfo(Object.fromEntries(new FormData(editor)));
    });
    clearInfo.addEventListener('click', () => {
      const message = editing ? '직접 입력한 옵션을 지우고 자동 수집값을 사용할까요? 수집한 옵션이 없으면 게시가 보류됩니다.' : '모든 매물의 공통 정보와 하단을 기본값으로 복원할까요?';
      if (window.confirm(message)) saveInfo(null);
    });

    function showProgress(state) {
      const labels = {
        idle: '승인된 매물이 없습니다',
        queued: '운영 반영 대기 중',
        starting: '갱신 작업 시작 중',
        checking: '판매 상태와 승인한 사진 확인 중',
        rendering: '매물 페이지 생성 중',
        publishing: '운영 목록 저장 중',
        complete: '운영 반영 완료',
        failed: '운영 반영 실패',
      };
      const details = [];
      if (state.published != null) details.push(`현재 운영 매물 ${number.format(state.published)}대`);
      if (state.stage === 'complete') {
        details.push(kst.format(state.publishedAt) + ' 반영');
      } else if (state.stage === 'failed') {
        details.push('3회 시도 후 중단됐습니다. 승인 내역을 확인하고 다시 저장해 주세요.');
      } else if (state.stage !== 'idle') {
        if (state.attempt > 1) details.push(`${state.attempt}번째 시도`);
        if (state.count != null) details.push(`반영 예정 ${number.format(state.count)}대`);
        if (state.total) details.push(`파일 ${number.format(state.done)} / ${number.format(state.total)}개`);
        details.push(kst.format(state.requestedAt) + ' 요청');
      }
      publication.hidden = false;
      publication.dataset.stage = state.stage;
      $('#publication-stage').textContent = labels[state.stage] ?? '운영 반영 상태 확인 중';
      $('#publication-detail').textContent = details.join(' · ');
    }

    function pause() {
      clearTimeout(publicationTimer);
      publicationRequest?.abort();
    }

    async function refreshProgress() {
      pause();
      if (document.hidden || $('#main').hidden || activeTab !== 'approval') return;
      const controller = new AbortController();
      publicationRequest = controller;
      let delay = 5000;
      try {
        const state = await api('approvals?status', {signal: controller.signal});
        if (controller.signal.aborted) return;
        showProgress(state);
        if (['complete', 'idle', 'failed'].includes(state.stage)) delay = 60000;
      } catch (code) {
        if (controller.signal.aborted) return;
        publication.hidden = false;
        publication.dataset.stage = 'unavailable';
        $('#publication-stage').textContent = '운영 반영 상태를 확인할 수 없습니다';
        $('#publication-detail').textContent = feedback(code);
        delay = 15000;
      }
      publicationTimer = setTimeout(refreshProgress, delay);
    }

    const selected = () => [...body.querySelectorAll('input:checked')].map(input => input.value);
    const controls = () => {
      editBusiness.disabled = busy || !data;
      withdrawal.querySelector('button').disabled = busy || !data?.automatic;
      for (const button of editor.querySelectorAll('button')) button.disabled = busy;
      source.disabled = busy || !data?.groups.length;
      previous.disabled = busy || !data?.page;
      next.disabled = busy || !data || data.page + 1 >= data.pages;
      const ids = selected();
      form.classList.toggle('awaiting-selection', !!data?.automatic && !ids.length);
      selectionBar.hidden = !ids.length;
      $('#approval-count').textContent = `${number.format(ids.length)}대 선택`;
      clearSelection.disabled = busy;
      for (const button of buttons) {
        const scope = button.dataset.scope;
        const action = button.dataset.action;
        button.hidden = !!data?.automatic && scope === 'source';
        if (data?.automatic && scope === 'listings') button.textContent = action === 'approve' ? '선택 매물 다시 포함' : '선택 매물 내리기';
        button.disabled = button.hidden || busy || !data?.source || (scope === 'listings' && !ids.length)
          || (action === 'approve' && !confirmed.checked);
      }
    };

    function render(result) {
      data = result;
      source.replaceChildren(...data.groups.map(group => {
        const label = sourceNames[group.source] ?? group.source;
        const option = element('option', `${label} · ${number.format(group.count)}대`);
        option.value = group.source;
        return option;
      }));
      if (data.source) source.value = data.source;
      const group = data.groups.find(item => item.source === data.source);
      $('#automatic-publication').hidden = !data.automatic;
      const approval = data.automatic ? '조건 충족 시 자동 공개' : group?.approval === 'current' ? '전체 승인됨' : group?.approval === 'previous' ? '이전 목록 승인됨' : '전체 승인 대기';
      status.textContent = group ? `${number.format(group.count)}대 · ${approval}` : '다음 GEO 갱신에서 검토할 매물이 준비됩니다.';
      table.hidden = pagination.hidden = form.hidden = !group;
      $('#approval-page').textContent = `${data.page + 1} / ${data.pages}`;
      body.replaceChildren(...data.candidates.map(item => {
        const row = document.createElement('tr');
        const id = document.createElement('input');
        id.type = 'checkbox';
        id.value = item.id;
        id.setAttribute('aria-label', `${item.name} ${labelNumber(item.id)} 선택`);
        const selection = document.createElement('td');
        selection.append(id);
        const name = element('td', '');
        const link = element('a', item.name);
        link.href = 'https://inventory.bcar-geo-inventory-review.pages.dev/cars/' + encodeURIComponent(item.id) + '/';
        link.target = '_blank';
        link.rel = 'noopener';
        name.append(link);
        if (listingNumbers[item.id]) name.append(element('small', labelNumber(item.id)));
        const approved = data.automatic ? (item.approved ? '자동 반영 대상' : '직접 제외') : item.approved === null ? '이전 승인 대조' : item.approved ? '승인됨' : '검토 대기';
        const prices = number.format(item.priceManwon) + ' → ' + number.format(item.saleManwon) + '만 원';
        row.append(selection, name, element('td', prices),
          element('td', number.format(item.photoCount) + '장'), element('td', approved, item.approved ? 'approved' : 'pending'));
        const info = document.createElement('td');
        const edit = element('button', item.seller ? '수정' : '입력');
        edit.type = 'button';
        edit.setAttribute('aria-label', item.name + ' 차량 옵션 ' + edit.textContent);
        edit.addEventListener('click', () => openEditor(item));
        info.append(edit);
        row.append(info);
        return row;
      }));
      labelCells(table);
      confirmed.checked = false;
    }

    async function load(key, page = 0) {
      busy = true;
      status.textContent = '승인 목록을 불러오고 있습니다.';
      resultNote.hidden = true;
      controls();
      const query = new URLSearchParams({page: String(page)});
      if (key) query.set('source', key);
      try {
        render(await api('approvals?' + query));
        refreshProgress();
      } catch (code) {
        status.textContent = code === 404 ? '이 환경에서는 매물 승인을 지원하지 않습니다.' : feedback(code);
      } finally {
        busy = false;
        controls();
      }
    }

    withdrawal.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy || !data?.automatic) return;
      const raw = $('#withdraw-id').value.trim();
      let id = listingId(raw) || '';
      if (!/^v[a-f0-9]{21}$/.test(id)) {
        try {
          const url = new URL(raw, location.origin);
          id = url.origin === location.origin && /^\/cars\/v[a-f0-9]{21}\/?$/.test(url.pathname)
            ? url.pathname.split('/')[2] : '';
        } catch { id = ''; }
      }
      if (!id) {
        withdrawalNote.textContent = '등록된 매물번호 7자리 또는 이 사이트의 매물 상세 주소를 입력해 주세요.';
        return;
      }
      if (!window.confirm(labelNumber(id) + ' 매물을 공개 목록에서 내릴까요?')) return;
      busy = true;
      controls();
      try {
        await api('approvals', {method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({action: 'revoke', scope: 'listingId', ids: [id], editVersion: data.editVersion})});
        withdrawal.reset();
        withdrawalNote.textContent = labelNumber(id) + ' 제외를 저장했습니다. 반영 상태가 완료되면 목록에서 사라집니다.';
        await load(data.source, data.page);
      } catch (code) {
        if (code === 409) await load(data.source, data.page);
        withdrawalNote.textContent = code === 404 ? '현재 공개 중인 매물 주소를 확인해 주세요.' : feedback(code);
      } finally {
        busy = false;
        controls();
      }
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy || !data?.source || !event.submitter) return;
      const { scope, action } = event.submitter.dataset;
      const ids = selected();
      busy = true;
      controls();
      try {
        const result = await api('approvals', {
          method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({source: data.source, revision: data.revision, page: data.page, ids, scope, action, confirmed: confirmed.checked}),
        });
        showProgress({stage: 'queued', requestedAt: Date.now()});
        refreshProgress();
        await load(data.source, data.page);
        resultNote.textContent = `${number.format(result.count)}대 ${action === 'approve' ? '승인' : '승인 철회'}를 저장했습니다.`;
        resultNote.hidden = false;
        if (activeTab === 'approval') window.scrollTo(0, 0);
      } catch (code) {
        if (code === 409) {
          await load(data.source);
          status.textContent = '검토 목록이 갱신됐습니다. 현재 목록을 다시 확인해 주세요.';
        } else status.textContent = feedback(code);
      } finally {
        busy = false;
        controls();
      }
    });
    if (mode === 'public') setupMargins(() => load(data?.source, data?.page));
    source.addEventListener('change', () => load(source.value));
    previous.addEventListener('click', () => load(data.source, data.page - 1));
    next.addEventListener('click', () => load(data.source, data.page + 1));
    form.addEventListener('change', controls);
    if ('IntersectionObserver' in window) {
      const observer = new IntersectionObserver(([entry]) => {
        jump.hidden = entry.intersectionRatio >= 1;
      }, {threshold: 1});
      observer.observe(form.querySelector('.approval-controls'));
    }
    jump.addEventListener('click', () => {
      form.scrollIntoView({block: 'center'});
      confirmed.focus({preventScroll: true});
    });
    clearSelection.addEventListener('click', () => {
      for (const input of body.querySelectorAll('input:checked')) input.checked = false;
      confirmed.checked = false;
      controls();
    });
    body.addEventListener('change', event => {
      if (data?.automatic && !body.querySelector('input:checked')) confirmed.checked = false;
      controls();
      if (event.target.checked && selectionBar.offsetHeight) {
        event.target.closest('tr').scrollIntoView({block: 'nearest'});
      }
    });
    document.addEventListener('visibilitychange', refreshProgress);
    return {
      pause,
      show(force) {
        if (busy) return;
        if (!data || force) load(data?.source, data?.page);
        else refreshProgress();
      }
    };
  }

  function setupPush() {
    const container = $('#inbox-alerts');
    const button = $('#push-toggle');
    const status = $('#push-status');
    let registration;
    let subscription;
    let publicKey;
    let enabled = false;
    let busy = false;

    function update(action, device) {
      const {endpoint, keys} = device.toJSON();
      return api('push', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({action, endpoint, ...(action === 'subscribe' ? keys : {})}),
      });
    }

    function display(on, message) {
      enabled = on;
      button.textContent = on ? '푸시 알림 끄기' : '푸시 알림 켜기';
      button.disabled = false;
      status.textContent = message;
    }

    async function refresh() {
      if (busy || document.body.dataset.inventory !== 'public') return;
      container.hidden = false;
      const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      if (ios && !navigator.standalone && !matchMedia('(display-mode: standalone)').matches) {
        button.hidden = true;
        status.textContent = 'Safari에서 공유 → 홈 화면에 추가를 누른 뒤 홈 화면의 차키캐치 앱에서 알림을 켜세요.';
        return;
      }
      if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) {
        button.hidden = true;
        status.textContent = '이 브라우저에서는 웹 푸시를 지원하지 않습니다.';
        return;
      }
      busy = button.disabled = true;
      try {
        const config = await api('push');
        publicKey = Uint8Array.from(atob(config.publicKey.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
        await navigator.serviceWorker.register(portal + 'alerts.js', {scope: portal});
        registration = await navigator.serviceWorker.ready;
        subscription = await registration.pushManager.getSubscription();
        const on = subscription && (await update('status', subscription)).enabled;
        display(!!on, on ? '푸시 알림이 켜져 있습니다.' : '');
        if (Notification.permission === 'denied' && !on) {
          button.disabled = true;
          status.textContent = '기기 또는 브라우저 설정에서 차키캐치 알림을 허용한 뒤 다시 열어 주세요.';
        }
      } catch (error) {
        if (error === 404) container.hidden = true;
        else status.textContent = '알림 설정을 불러오지 못했습니다. 다시 로그인한 뒤 확인해 주세요.';
      } finally {
        busy = false;
      }
    }

    button.addEventListener('click', async () => {
      if (busy) return;
      busy = button.disabled = true;
      try {
        if (enabled) {
          await update('remove', subscription);
          await subscription.unsubscribe().catch(() => {});
          subscription = null;
          display(false, '이 기기의 푸시 알림을 껐습니다.');
        } else {
          if (Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') {
            status.textContent = '알림을 받으려면 이 기기에서 알림 권한을 허용해 주세요.';
            return;
          }
          subscription = await registration.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: publicKey});
          await update('subscribe', subscription);
          display(true, '이 기기에서 새 상담 알림을 받습니다.');
        }
      } catch {
        status.textContent = '알림 설정을 저장하지 못했습니다. 로그인과 알림 권한을 확인해 주세요.';
      } finally {
        busy = button.disabled = false;
      }
    });
    return refresh;
  }

  const refreshPush = setupPush();

  inboxForm.addEventListener('submit', event => { event.preventDefault(); loadInbox(); });
  more.addEventListener('click', () => loadInbox(true));
  reportForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!validNumber($('#listing'))) return;
    listingFilter = listingId($('#listing').value) || '';
    loadReport();
  });
  $('#listing').addEventListener('search', () => {
    if (listingFilter && !$('#listing').value) reportForm.requestSubmit();
  });

  const tablist = $('[role="tablist"]');
  const mode = document.body.dataset.inventory;
  $('#tab-approval').hidden = mode === 'review';
  $('#tab-photos').hidden = mode === 'public';
  const tabs = [...tablist.querySelectorAll('[role="tab"]:not([hidden])')];

  let activeTab;
  let approvals;
  let photosLoaded = false;
  let listingFilter = '';

  function refresh(force = false) {
    switch (activeTab) {
      case 'acquisition':
        loadTraffic();
        break;
      case 'reports':
        if (force || (!reportRequest && Date.now() - reportUpdated > 300000)) loadReport();
        break;
      case 'inbox':
        loadInbox();
        refreshPush();
        break;
      case 'log':
        loadLog();
        break;
      case 'approval':
        approvals ??= setupApprovals();
        approvals.show(force);
        break;
      case 'photos':
        if (!photosLoaded || force) loadPhotoExclusions();
        break;
    }
  }

  const agentPage = $('#admin-agent');
  let dashboardScroll = 0;

  function activate() {
    // Keep the current tab mounted while the assistant owns the URL and viewport.
    if (agentPage && location.hash === '#/agent') {
      if (!agentPage.hidden) return;
      if (activeTab) {
        dashboardScroll = window.scrollY;
        // Forward navigation should not reset the dashboard before we save its position.
        history.scrollRestoration = 'manual';
        history.replaceState({ fromDashboard: true }, '');
      }
      if (activeTab === 'approval') approvals.pause();
      $('#main').hidden = $('.site-header').hidden = $('.skip').hidden = true;
      agentPage.hidden = false;
      document.title = $('#agent-title').textContent + ' | 차키캐치';
      $('#agent-title').focus({ preventScroll: true });
      return;
    }
    if (agentPage && !agentPage.hidden) {
      agentPage.hidden = true;
      $('#main').hidden = $('.site-header').hidden = $('.skip').hidden = false;
      document.title = $('#page-title').textContent + ' | 차키캐치 관리자 대시보드';
      if (activeTab === 'approval') approvals.show(false);
      $('#agent-open').focus({ preventScroll: true });
      window.scrollTo(0, dashboardScroll);
    }
    if (location.hash === '#main' && activeTab) return;
    // Keep links saved from the former long dashboard working.
    const key = location.hash.replace(/^#\/?/, '').replace(/-title$/, '').replace('photo-exclusions', 'photos');
    const selected = tabs.find(tab => tab.hash === '#/' + key) ?? tabs[0];
    const next = selected.hash.slice(2);
    if (activeTab === next) return;
    const previous = activeTab;
    activeTab = next;
    for (const tab of tabs) {
      const current = tab === selected;
      tab.classList.toggle('current', current);
      tab.setAttribute('aria-selected', String(current));
      tab.tabIndex = current ? 0 : -1;
      document.getElementById(tab.getAttribute('aria-controls')).hidden = !current;
    }
    const reports = next === 'reports' || next === 'acquisition';
    $('#period-field').hidden = !reports && next !== 'log';
    showRange();
    if (next !== 'log') exporting?.abort();
    $('#report-feedback').hidden = next !== 'reports';
    $('#page-title').textContent = selected.textContent;
    document.title = selected.textContent + ' | 차키캐치 관리자 대시보드';
    if (previous === 'acquisition') {
      trafficRequest?.abort();
      closeRequestLog();
    }
    if (previous === 'log' && selectedVisit?.fromAcquisition) selectedVisit = null;
    if (previous === 'approval') approvals.pause();
    if (previous) selected.focus({preventScroll: true});
    refresh();
    window.scrollTo(0, 0);
  }

  tablist.addEventListener('keydown', event => {
    const index = tabs.indexOf(event.target);
    if (event.key === ' ') { event.preventDefault(); event.target.click(); return; }
    const next = {ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1}[event.key];
    if (index < 0 || next === undefined) return;
    event.preventDefault();
    tabs[(next + tabs.length) % tabs.length].click();
  });
  const period = $('#period');
  const range = $('#date-range');
  const from = $('#range-from');
  const to = $('#range-to');
  const kstString = time => new Date(time + 9 * 3600000).toISOString();
  const kstDay = time => kstString(time).slice(0, 10);
  const today = () => kstDay(Date.now());
  let applied;
  let preset = period.value;
  function periodQuery() {
    return new URLSearchParams(applied ?? { days: preset });
  }
  function periodTitle() {
    return applied ? applied.from + ' ~ ' + applied.to : '최근 ' + preset + '일';
  }
  function showRange() {
    range.hidden = $('#period-field').hidden || period.value !== 'custom';
    if (!range.hidden) {
      from.max = to.max = today();
      $('#range-note').textContent = '현재 조회 기간은 ' + periodTitle() + '입니다.';
      if (!from.value) from.value = kstDay(Date.now() - (Number(preset) - 1) * 86400000);
      if (!to.value) to.value = today();
    }
  }
  function changePeriod() {
    selectedVisit = selectedVisitor = null;
    sourcePage = 0;
    reportUpdated = 0;
    reportRequest?.abort();
    reportRequest = null;
    $('#main').setAttribute('aria-busy', 'false');
    refresh(true);
  }
  period.addEventListener('change', () => {
    showRange();
    if (period.value === 'custom') {
      from.focus();
      return;
    }
    applied = undefined;
    preset = period.value;
    changePeriod();
  });
  range.addEventListener('input', () => {
    to.setCustomValidity('');
    $('#range-note').textContent = '현재 조회 기간은 ' + periodTitle() + '입니다.';
  });
  range.addEventListener('submit', event => {
    event.preventDefault();
    if (from.value > to.value) {
      to.setCustomValidity('종료일은 시작일과 같거나 이후여야 합니다.');
      to.reportValidity();
      return;
    }
    applied = { from: from.value, to: to.value };
    $('#range-note').textContent = '한국 시간 기준으로 양쪽 날짜를 모두 포함합니다.';
    changePeriod();
  });
  $('#refresh').addEventListener('click', () => refresh(true));
  window.addEventListener('hashchange', activate);
  activate();
})();
