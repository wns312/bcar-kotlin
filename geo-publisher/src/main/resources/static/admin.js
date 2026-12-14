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
