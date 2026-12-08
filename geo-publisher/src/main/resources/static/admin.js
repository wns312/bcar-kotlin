(() => {
  const $ = (selector) => document.querySelector(selector);
  const inbox = $('#inbox');
  const inboxForm = $('#inbox-filter');
  const reportForm = $('#report-filter');
  const more = $('#more');
  const kst = new Intl.DateTimeFormat('ko-KR', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Seoul'});
  const statuses = {new: '신규', in_progress: '상담 중', complete: '완료'};
  const events = {
    page_view: '홈·목록 조회', listing_view: '매물 상세 조회',
    search_submit: '검색', gallery_open: '사진 열기', inspection_view: '기록부 노출',
    consultation_open: '상담창 열기', consultation_submit: '제출 시도', consultation_received: '실제 접수'
  };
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

  async function loadReport() {
    reportRequest?.abort();
    const controller = new AbortController();
    reportRequest = controller;
    const note = $('#report-feedback');
    const table = $('#listing-totals');
    const counters = $('#totals');
    const tableBody = table.tBodies[0];
    const query = filterQuery(reportForm);
    note.textContent = '건수를 불러오고 있습니다.';
    counters.replaceChildren();
    tableBody.replaceChildren();
    table.hidden = true;
    try {
      const result = await api('events?' + query, {signal: controller.signal});
      const totals = Object.fromEntries(result.totals.map(event => [event.name, event.count]));
      for (const [name, label] of Object.entries(events)) {
        const box = document.createElement('div');
        box.append(element('dt', label), element('dd', (totals[name] ?? 0).toLocaleString('ko-KR') + '건'));
        counters.append(box);
      }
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
    document.querySelector('main h1').after(jump);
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

  inboxForm.addEventListener('submit', (event) => { event.preventDefault(); loadInbox(); });
  more.addEventListener('click', () => loadInbox(true));
  reportForm.addEventListener('submit', (event) => { event.preventDefault(); loadReport(); });
  loadInbox();
  loadReport();
  loadPhotoExclusions();
})();
