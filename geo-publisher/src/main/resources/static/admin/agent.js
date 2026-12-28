(() => {
  const byId = id => document.getElementById('agent-' + id);
  const staff = location.pathname === '/staff/';
  const endpoint = staff ? '/staff/api/agent' : '/api/admin/agent';
  const page = document.getElementById('admin-agent');
  const transcript = byId('history');
  const form = byId('form');
  const input = byId('message');
  const sources = {
    get_batch_status: '배치 상태', get_batch_logs: '배치 로그', get_batch_error_logs: '오류 로그',
    get_collection_stats: '수집 통계', get_geo_status: 'GEO 게시 현황',
  };
  let jobId;
  let busy = false;

  fetch(endpoint, {cache: 'no-store', redirect: 'error'})
    .then(response => response.ok && response.json())
    .catch(() => null)
    .then(config => {
      if (config?.enabled === true) {
        byId('open').hidden = false;
        return;
      }
      byId('clear').hidden = byId('queries').hidden = form.hidden = true;
      byId('welcome').querySelector('h2').textContent = '지금은 도우미를 사용할 수 없어요';
      byId('welcome').querySelector('p').textContent = '잠시 후 새로고침해 주세요.';
    });

  byId('back').onclick = event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (history.state?.fromDashboard) history.back();
    else location.replace('#/reports');
  };
  byId('clear').onclick = () => {
    transcript.replaceChildren(byId('welcome'));
    byId('welcome').hidden = false;
    byId('logs').hidden = true;
    input.value = '';
    jobId = undefined;
    byId('title').focus({preventScroll: true});
  };
  byId('queries').onclick = event => {
    if (event.target.tagName === 'BUTTON' && !busy) {
      input.value = event.target.textContent;
      form.requestSubmit();
    }
  };

  function bubble(text, className) {
    const item = document.createElement('p');
    item.className = className;
    item.textContent = text;
    transcript.append(item);
    transcript.scrollTop = transcript.scrollHeight;
    return item;
  }

  form.onsubmit = async event => {
    event.preventDefault();
    const message = input.value.trim();
    if (!message || busy || byId('open').hidden) return;
    busy = true;
    byId('welcome').hidden = true;
    const controls = page.querySelectorAll('button');
    controls.forEach(button => { button.disabled = true; });
    input.value = '';
    bubble(message, 'agent-question');
    const reply = bubble('조회하고 있어요…', 'agent-reply');
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers: {'Content-Type': 'application/json'}, cache: 'no-store',
        body: JSON.stringify({message, jobId}), redirect: 'error', signal: AbortSignal.timeout(45000),
      });
      if (staff && response.status === 401) location.reload();
      if (!response.ok) throw response.status;
      const result = await response.json();
      if (!result.answer) throw new Error();
      reply.textContent = result.answer;
      if (result.source) {
        const source = document.createElement('small');
        source.textContent = 'BCAR MCP · ' + sources[result.source];
        reply.append(source);
      }
      jobId = result.jobId;
    } catch (status) {
      jobId = undefined;
      reply.textContent = status === 401 || status === 403
        ? '관리자 인증을 확인한 뒤 새로고침해 주세요.'
        : '조회하지 못했습니다. 작업 ID와 연결 상태를 확인하고 다시 시도해 주세요.';
      if (!input.value) input.value = message;
    } finally {
      byId('logs').hidden = !jobId;
      controls.forEach(button => { button.disabled = false; });
      busy = false;
      transcript.scrollTop = transcript.scrollHeight;
      if (!page.hidden && matchMedia('(pointer: fine)').matches) input.focus({preventScroll: true});
    }
  };
})();
