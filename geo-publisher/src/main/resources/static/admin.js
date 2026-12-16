(() => {
  const $ = (selector) => document.querySelector(selector);
  const inbox = $('#inbox');
  const inboxForm = $('#inbox-filter');
  const reportForm = $('#report-filter');
  const more = $('#more');
  const kst = new Intl.DateTimeFormat('ko-KR', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Seoul'});
  const statuses = {new: '신규', in_progress: '상담 중', complete: '완료'};
  const events = {
    agent_view: 'AI·봇 요청', page_view: '홈·목록 조회', listing_view: '매물 상세 조회', listing_click: '매물 선택',
    navigation: '화면 이동', filter_change: '차종 필터', filter_reset: '조건 초기화', sort_change: '정렬 변경',
    favorite_add: '관심 매물 추가', favorite_remove: '관심 매물 삭제',
    photo_change: '사진 넘기기', gallery_close: '사진 닫기', inspection_open: '기록부 열기',
    consultation_select: '상담 차량 선택', consultation_close: '상담창 닫기', consultation_failed: '접수 미확인',
    search_submit: '검색', gallery_open: '사진 열기', inspection_view: '기록부 노출',
    consultation_open: '상담창 열기', consultation_submit: '제출 시도', consultation_received: '실제 접수'
  };
  const channels = {
    direct: '직접·미확인', naver: '네이버', google: '구글', daum: '다음', bing: '빙', kakao: '카카오',
    instagram: '인스타그램', facebook: '페이스북', youtube: '유튜브', chatgpt: 'ChatGPT',
    gemini: 'Gemini', claude: 'Claude', copilot: 'Copilot', pickle: '피클', perplexity: 'Perplexity', external: '기타 외부 사이트', other: '기타 캠페인'
  };
  const media = {unknown: '미확인', search: '검색', social: '소셜', referral: '외부 링크', ai: 'AI',
    cpc: '클릭 광고', display: '디스플레이 광고', email: '이메일', qr: 'QR', campaign: '캠페인'};
  const pages = {home: '홈', inventory: '전체 매물', saved: '관심 매물', detail: '매물 상세', receipt: '서버 접수'};
  const details = {
    home: '홈', inventory: '전체 매물', saved: '관심 매물', card: '목록 카드', feature: '추천 매물',
    header: '상단 메뉴', hero: '홈 배너', summary: '매물 정보',
    all: '전체', sedan: '세단', suv: 'SUV', compact: '경차', electric: '전기차',
    price: '낮은 가격순', km: '낮은 주행거리순', recent: '최근 등록순',
    none: '결과 없음', few: '결과 1~9대', many: '결과 10대 이상',
    unavailable: '매물 없음', unconfirmed: '응답 미확인'};
  let nextPage = null;
  let inboxRequest;
  let reportRequest;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  async function api(path, options = {}) {
    const response = await fetch('/api/admin/' + path, {cache: 'no-store', ...options});
    if (!response.ok) throw response.status;
    return response.json();
  }

  function filterQuery(form) {
    const query = new URLSearchParams(new FormData(form));
    for (const [key, value] of [...query]) if (!value) query.delete(key);
    return query;
  }

  function feedback(code) {
    return code === 401 || code === 403 ? '관리자 로그인을 확인해 주세요.' : '조회할 수 없습니다. 잠시 뒤 다시 시도해 주세요.';
  }

  function row(item) {
    const entry = document.createElement('li');
    entry.append(
      element('p', item.receipt + ' · 매물번호 ' + item.listingId),
      element('p', '접수 ' + kst.format(item.createdAt)),
      element('p', '연락처 ' + item.contact),
      element('p', item.message, 'message'),
    );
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
    const save = element('button', '변경 저장');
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
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', timeZone: 'Asia/Seoul'
  });
  let reportFilters;
  let logFilters;
  let logRequest;
  let selectedVisit;
  let selectedVisitor;
  const activityHead = logTable.tHead.rows[0];
  const activityLabels = Array.from(activityHead.cells, cell => cell.textContent);
  const visitorLabels = ['마지막 활동 (KST)', '방문자', '최근 유입', '방문 · 행동', '마지막 행동', '매물번호'];
  let nextLog;

  const agentLabel = agent => agent === 'other-bot' ? '기타 봇' : agent;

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
      $('#log-title').scrollIntoView();
    });
    user.append(link);
    if (item.visitOnly) user.append(element('small', '단일 방문'));
    const origin = element('td', channels[item.channel]);
    origin.append(element('small', [media[item.medium], item.campaign].filter(Boolean).join(' · ')));
    const action = element('td', events[item.name]);
    action.append(element('small', pages[item.page]));
    line.append(element('td', logTime.format(item.receivedAt)), user, origin,
      element('td', item.visitCount + '회 · ' + item.actionCount + '건'), action, element('td', item.listingId ?? '—'));
    return line;
  }

  function activityRow(item) {
    const line = document.createElement('tr');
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
          $('#log-title').scrollIntoView();
        });
        visit.replaceChildren(button);
      }
    }
    const agent = item.name === 'agent_view';
    const origin = element('td', agent ? agentLabel(item.detail) : channels[item.channel] ?? '정보 없음');
    if (item.medium) origin.append(element('small', [media[item.medium], item.campaign].filter(Boolean).join(' · ')));
    const action = element('td', events[item.name] ?? item.name);
    if (!agent && item.detail) action.append(element('small', details[item.detail]));
    line.append(element('td', logTime.format(item.receivedAt)), visit, origin,
      element('td', pages[item.page]), action, element('td', item.listingId ?? '—'));
    return line;
  }

  async function loadLog(append = false) {
    logRequest?.abort();
    const controller = new AbortController();
    logRequest = controller;
    const query = new URLSearchParams({view: 'log', days: reportFilters.get('days')});
    const note = $('#log-feedback');
    const body = logTable.tBodies[0];
    const grouped = !selectedVisit && !selectedVisitor && logFilters.get('view') === 'visitors';
    const scope = [query.get('days') === '1' ? '오늘' : '최근 ' + query.get('days') + '일',
      grouped ? '마지막 활동 최신순' : selectedVisit ? '행동 순서' : '수신 최신순'];
    const labels = grouped ? visitorLabels : activityLabels;
    labels.forEach((label, index) => { activityHead.cells[index].textContent = label; });
    logForm.hidden = Boolean(selectedVisit || selectedVisitor);
    logBack.hidden = !logForm.hidden;
    logBack.textContent = selectedVisitor && selectedVisit ? '← 방문자 기록으로' : '← 목록으로';
    if (selectedVisitor) {
      query.set('visitor', selectedVisitor.visitorId);
      scope.push('방문자 ' + selectedVisitor.visitorId.slice(0, 8));
    }
    if (selectedVisit) {
      query.set('visit', selectedVisit.visitId);
      scope.push('방문 ' + selectedVisit.visitId.slice(0, 8), '첫 화면 ' +
        [pages[selectedVisit.entryPage], selectedVisit.entryListing].filter(Boolean).join(' '));
    } else if (selectedVisitor) {
      scope.push('방문 ID를 선택하면 해당 방문의 행동을 순서대로 볼 수 있습니다.');
    } else {
      for (const [key, value] of logFilters) query.set(key, value);
      if (reportFilters.has('listing')) {
        query.set('listing', reportFilters.get('listing'));
        scope.push('매물 ' + query.get('listing'));
      }
      scope.push(grouped
        ? '같은 브라우저의 30일 익명 ID로 묶습니다. 필터에 맞는 활동을 집계하며, ID가 없는 과거 방문은 각각 표시합니다.'
        : '방문 ID를 선택하면 해당 기간의 방문 전체 행동을 볼 수 있습니다.');
    }
    $('#log-scope').textContent = scope.join(' · ');
    if (append) query.set('before', nextLog);
    else {
      body.replaceChildren();
      logTable.hidden = true;
    }
    logMore.textContent = selectedVisit ? '다음 행동 더 보기' : '이전 기록 더 보기';
    logMore.hidden = true;
    note.textContent = '행동 로그를 불러오고 있습니다.';
    try {
      const result = await api('events?' + query, {signal: controller.signal});
      if (controller.signal.aborted) return;
      body.append(...(grouped ? result.visitors.map(visitorRow) : result.events.map(activityRow)));
      logTable.hidden = !body.children.length;
      nextLog = result.next;
      logMore.hidden = !nextLog;
      note.textContent = logTable.hidden ? '조건에 맞는 행동 기록이 없습니다.' : '';
    } catch (code) {
      if (controller.signal.aborted) return;
      note.textContent = feedback(code);
      logMore.hidden = !append;
    }
  }

  for (const [selector, labels] of [['#channel', channels], ['#event-name', events]]) {
    for (const [value, label] of Object.entries(labels)) $(selector).add(new Option(label, value));
  }
  $('#log-view').addEventListener('change', () => {
    if ($('#log-view').value === 'visitors' && $('#event-name').value === 'agent_view') $('#event-name').value = '';
    logForm.requestSubmit();
  });
  logForm.addEventListener('submit', event => {
    event.preventDefault();
    if ($('#event-name').value === 'agent_view') $('#log-view').value = 'log';
    logFilters = filterQuery(logForm);
    loadLog();
  });
  logBack.addEventListener('click', () => {
    if (selectedVisit) selectedVisit = null;
    else selectedVisitor = null;
    loadLog();
    (selectedVisitor ? logBack : $('#log-view')).focus();
  });
  logMore.addEventListener('click', () => loadLog(true));

  function addMetric(container, label, count) {
    const box = document.createElement('div');
    box.append(element('dt', label), element('dd', (count ?? 0).toLocaleString('ko-KR')));
    container.append(box);
  }

  async function loadReport() {
    reportRequest?.abort();
    const controller = new AbortController();
    reportRequest = controller;
    const note = $('#report-feedback');
    const table = $('#listing-totals');
    const counters = $('#totals');
    const tableBody = table.tBodies[0];
    const query = filterQuery(reportForm);
    reportFilters = query;
    if ($('#event-name').value === 'agent_view') $('#log-view').value = 'log';
    logFilters = filterQuery(logForm);
    selectedVisitor = selectedVisit = null;
    loadLog();
    const sources = $('#acquisition');
    const agents = $('#agents');
    agents.hidden = $('#agents-empty').hidden = true;
    agents.tBodies[0].replaceChildren();
    const actions = $('#event-totals');
    sources.hidden = $('#breakdown').hidden = $('#acquisition-empty').hidden = $('#listing-empty').hidden = true;
    sources.tBodies[0].replaceChildren();
    actions.replaceChildren();
    note.textContent = '건수를 불러오고 있습니다.';
    counters.replaceChildren();
    tableBody.replaceChildren();
    table.hidden = true;
    try {
      const result = await api('events?' + query, {signal: controller.signal});
      if (controller.signal.aborted) return;
      const totals = Object.fromEntries(result.totals.map(event => [event.name, event.count]));
      addMetric(counters, '방문', result.status.visits);
      addMetric(counters, '전체 페이지 조회', (totals.page_view ?? 0) + (totals.listing_view ?? 0));
      for (const name of ['listing_view', 'consultation_open', 'consultation_submit', 'consultation_received']) {
        addMetric(counters, events[name], totals[name]);
      }
      for (const [name, label] of Object.entries(events)) addMetric(actions, label, totals[name]);
      $('#breakdown').hidden = false;
      for (const source of result.acquisition) {
        const row = document.createElement('tr');
        row.append(element('th', channels[source.channel]), element('td', media[source.medium]),
          element('td', source.campaign ?? '—'));
        for (const value of [source.visits, source.views, source.opens, source.receipts]) {
          row.append(element('td', value.toLocaleString('ko-KR')));
        }
        sources.tBodies[0].append(row);
      }
      sources.hidden = !result.acquisition.length;
      $('#acquisition-empty').hidden = !sources.hidden;
      for (const item of result.agents) {
        const line = document.createElement('tr');
        line.append(element('th', agentLabel(item.agent)));
        for (const value of [item.count - item.listings, item.listings, item.count]) {
          line.append(element('td', value.toLocaleString('ko-KR')));
        }
        agents.tBodies[0].append(line);
      }
      agents.hidden = !result.agents.length;
      $('#agents-empty').hidden = !agents.hidden;
      const listings = new Map();
      for (const event of result.listings) {
        if (!listings.has(event.listingId)) listings.set(event.listingId, {});
        listings.get(event.listingId)[event.name] = event.count;
      }
      for (const [listing, counts] of listings) {
        const line = document.createElement('tr');
        const id = element('th', listing);
        id.scope = 'row';
        line.append(id);
        for (const name of ['listing_view', 'gallery_open', 'inspection_view', 'consultation_submit', 'consultation_received']) {
          line.append(element('td', String(counts[name] ?? 0)));
        }
        tableBody.append(line);
      }
      $('#listing-caption').textContent = query.has('listing') ? '선택한 매물의 건수' : '활동 건수 상위 25개 매물';
      table.hidden = !tableBody.children.length;
      $('#listing-empty').hidden = !table.hidden;
      const last = result.status.lastReceivedAt;
      note.textContent = last ? '기간 내 마지막 수집 ' + kst.format(last) : '선택한 기간에 수집된 이벤트가 없습니다.';
    } catch (code) {
      if (!controller.signal.aborted) note.textContent = feedback(code);
    }
  }

  async function loadPhotoExclusions() {
    const section = document.createElement('section');
    section.setAttribute('aria-labelledby', 'photo-exclusions-title');
    section.innerHTML = `
      <h2 id="photo-exclusions-title">사진이 제외된 매물</h2>
      <label for="photo-exclusions-filter">표시 범위</label>
      <select id="photo-exclusions-filter">
        <option value="all">전체</option>
        <option value="all-photos">사진 전부 제외</option>
      </select>
      <p id="photo-exclusions-feedback" role="status">사진 검사 결과를 불러오고 있습니다.</p>
      <div class="report-table">
        <table id="photo-exclusions" hidden aria-labelledby="photo-exclusions-title">
          <thead><tr><th scope="col">매물</th><th scope="col">제외 / 전체</th><th scope="col">제외 사유</th></tr></thead>
          <tbody></tbody>
        </table>
      </div>
      <button type="button" id="photo-exclusions-more" hidden>매물 더 보기</button>`;
    document.querySelector('main').append(section);
    const jump = element('a', '사진이 제외된 매물 보기');
    jump.href = '#photo-exclusions-title';
    document.querySelector('main nav').append(jump);
    const filter = $('#photo-exclusions-filter');
    const note = $('#photo-exclusions-feedback');
    const table = $('#photo-exclusions');
    const tableBody = table.tBodies[0];
    const morePhotos = $('#photo-exclusions-more');
    filter.disabled = true;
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
          listing.append(link, element('small', item.listingId));
          if (item.excluded === item.total) listing.append(element('small', '사진 전부 제외', 'photo-exclusions-badge'));
          const labels = Object.entries(reasons)
            .filter(([code]) => item.reasons[code] > 0)
            .map(([code, label]) => label + ' ' + item.reasons[code] + '장');
          row.append(listing, element('td', item.excluded + ' / ' + item.total + '장'), element('td', labels.join(' · ')));
          tableBody.append(row);
        }
        table.hidden = selected.length === 0;
        morePhotos.hidden = visible >= selected.length;
        const count = selected.length ? '매물 ' + selected.length.toLocaleString('ko-KR') + '대' : '해당 매물이 없습니다.';
        note.textContent = count + (pending ? ' · 검사 대기 사진 ' + pending.toLocaleString('ko-KR') + '장' : '');
      }

      filter.disabled = false;
      filter.addEventListener('change', () => { visible = 25; showListings(); });
      morePhotos.addEventListener('click', () => { visible += 25; showListings(); });
      showListings();
    } catch (code) {
      note.textContent = feedback(code);
    }
  }

  function setupApprovals() {
    const review = $('#approval-review');
    const source = $('#approval-source');
    const status = $('#approval-feedback');
    const table = $('#approval-candidates');
    const body = table.tBodies[0];
    const pagination = $('#approval-pagination');
    const previous = $('#approval-prev');
    const next = $('#approval-next');
    const form = $('#approval-actions');
    const confirmed = $('#approval-confirm');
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
    let trackingPublication = false;
    let data;
    let busy = false;

    const dialog = $('#disclosure');
    const editor = $('#disclosure-form');
    const editBusiness = $('#edit-business');
    const clearInfo = $('#disclosure-clear');
    const editMessage = $('#disclosure-feedback');
    const businessLabels = {
      name: '상호', representative: '대표자', number: '사업자등록번호 (000-00-00000)',
      address: '영업소 주소', phone: '대표전화', email: '공개 이메일', fax: '팩스 (선택)',
    };
    const sellerLabels = {
      dealer: '매매업자 상호', dealerPhone: '상사 전화', dealerAddress: '상사 주소',
      association: '매매사업조합', associationPhone: '조합 전화', associationAddress: '조합 주소',
      agent: '매매종사원 성명', card: '사원증번호', trade: '매매유형', ownerDealer: '소유 매매업자 상호 (해당 시)',
      options: '차량 옵션 (쉼표로 구분, 선택)',
    };
    let editing;

    function openEditor(item) {
      if (busy || !data) return;
      editing = item;
      const saved = item ? item.seller : data.business;
      clearInfo.hidden = !saved || !Object.keys(saved).length;
      const values = !item && clearInfo.hidden
        ? {name: '더베스트자동차', number: '159-58-00322', phone: '031-296-7766', fax: '031-296-8111'}
        : saved ?? {};
      $('#disclosure-title').textContent = item ? '판매자 정보' : '하단 사업자 정보';
      $('#disclosure-note').textContent = item
        ? item.name + ' · ' + item.id + ' · 이 매물에만 적용됩니다. 소유자가 개인이면 성명을 입력하지 마세요.'
        : '모든 운영 페이지 하단에 표시됩니다. 사업자등록증과 연락처를 대조한 후 저장해 주세요.';
      const fields = Object.entries(item ? sellerLabels : businessLabels).map(([key, title]) => {
        const label = element('label', title);
        const field = document.createElement(key === 'trade' ? 'select' : 'input');
        field.name = key;
        field.required = !['fax', 'options', 'ownerDealer'].includes(key);
        if (key === 'trade') {
          field.append(new Option('선택', ''), new Option('직접매도'), new Option('매매알선'));
        } else {
          field.maxLength = key === 'options' ? 500 : 120;
          if (key === 'email') field.type = 'email';
          if (key === 'number') field.pattern = '[0-9]{3}-[0-9]{2}-[0-9]{5}';
        }
        field.value = values[key] ?? '';
        label.append(field);
        return label;
      });
      $('#disclosure-fields').replaceChildren(...fields);
      if (item) {
        const { trade, ownerDealer } = editor.elements;
        const toggleOwner = () => { ownerDealer.disabled = trade.value !== '매매알선'; };
        trade.addEventListener('change', toggleOwner);
        toggleOwner();
      }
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
      if (window.confirm('저장된 표시 정보를 삭제할까요? 매물 공개 승인은 유지됩니다.')) saveInfo(null);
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

    async function refreshProgress() {
      clearTimeout(publicationTimer);
      publicationRequest?.abort();
      if (document.hidden) return;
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
      for (const button of editor.querySelectorAll('button')) button.disabled = busy;
      source.disabled = busy || !data?.groups.length;
      previous.disabled = busy || !data?.page;
      next.disabled = busy || !data || data.page + 1 >= data.pages;
      const ids = selected();
      for (const button of buttons) {
        const scope = button.dataset.scope;
        const action = button.dataset.action;
        button.disabled = busy || !data?.source || (scope === 'listings' && !ids.length)
          || (action === 'approve' && !confirmed.checked);
      }
    };

    function render(result) {
      data = result;
      review.hidden = false;
      source.replaceChildren(...data.groups.map(group => {
        const label = sourceNames[group.source] ?? group.source;
        const option = element('option', `${label} · ${number.format(group.count)}대`);
        option.value = group.source;
        return option;
      }));
      if (data.source) source.value = data.source;
      const group = data.groups.find(item => item.source === data.source);
      const approval = group?.approval === 'current' ? '전체 승인됨' : group?.approval === 'previous' ? '이전 목록 승인됨' : '전체 승인 대기';
      status.textContent = group ? `${number.format(group.count)}대 · ${approval}` : '다음 GEO 갱신에서 검토할 매물이 준비됩니다.';
      table.hidden = pagination.hidden = form.hidden = !group;
      $('#approval-page').textContent = `${data.page + 1} / ${data.pages}`;
      body.replaceChildren(...data.candidates.map(item => {
        const row = document.createElement('tr');
        const id = document.createElement('input');
        id.type = 'checkbox';
        id.value = item.id;
        id.setAttribute('aria-label', `${item.name} ${item.id} 선택`);
        const selection = document.createElement('td');
        selection.append(id);
        const name = element('td', '');
        const link = element('a', item.name);
        link.href = 'https://inventory.bcar-geo-inventory-review.pages.dev/cars/' + encodeURIComponent(item.id) + '/';
        link.target = '_blank';
        link.rel = 'noopener';
        name.append(link);
        const approved = item.approved === null ? '이전 승인 대조' : item.approved ? '승인됨' : '검토 대기';
        row.append(selection, name, element('td', number.format(item.priceManwon) + '만원'),
          element('td', number.format(item.photoCount) + '장'), element('td', approved));
        const info = document.createElement('td');
        const edit = element('button', item.seller ? '수정' : '입력');
        edit.type = 'button';
        edit.setAttribute('aria-label', item.name + ' 판매자 정보 ' + edit.textContent);
        edit.addEventListener('click', () => openEditor(item));
        info.append(edit);
        row.append(info);
        return row;
      }));
      confirmed.checked = false;
    }

    async function load(key, page = 0) {
      busy = true;
      resultNote.hidden = true;
      controls();
      const query = new URLSearchParams({page: String(page)});
      if (key) query.set('source', key);
      try {
        render(await api('approvals?' + query));
        if (!trackingPublication) {
          trackingPublication = true;
          document.addEventListener('visibilitychange', refreshProgress);
          refreshProgress();
        }
      } catch (code) {
        if (code !== 404) {
          review.hidden = false;
          status.textContent = feedback(code);
        }
      } finally {
        busy = false;
        controls();
      }
    }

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
        review.scrollIntoView({block: 'start'});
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
    source.addEventListener('change', () => load(source.value));
    previous.addEventListener('click', () => load(data.source, data.page - 1));
    next.addEventListener('click', () => load(data.source, data.page + 1));
    form.addEventListener('change', controls);
    body.addEventListener('change', controls);
    load();
  }

  inboxForm.addEventListener('submit', (event) => { event.preventDefault(); loadInbox(); });
  more.addEventListener('click', () => loadInbox(true));
  reportForm.addEventListener('submit', (event) => { event.preventDefault(); loadReport(); });
  loadInbox();
  loadReport();
  loadPhotoExclusions();
  setupApprovals();
})();
