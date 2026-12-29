(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const form = $('issue-form');
  const editor = $('editor');
  const base = '/api/admin/platform-admins';
  const states = { active: '활성', pending: '인증 대기', suspended: '정지', ended: '종료' };
  const labels = { issue: '발급', suspend: '정지', restore: '복구' };
  const errors = {
    already_issued: '이미 발급한 이메일입니다. 목록에서 기존 계정을 확인해 주세요.',
    own_account: '본인의 마스터 계정은 운영 관리자로 발급할 수 없습니다.',
    invalid_input: '이름, 이메일, 사유를 확인해 주세요.',
    insufficient_role: '계정 관리는 마스터만 이용할 수 있습니다.',
    admin_required: '이 계정에 관리자 권한이 없습니다.',
    master_required: '계정 관리는 마스터만 이용할 수 있습니다.',
    account_changed: '다른 곳에서 계정 상태를 변경했습니다. 최신 상태를 확인해 주세요.',
    not_found: '해당 계정을 찾을 수 없습니다. 목록을 다시 확인해 주세요.',
    reauth_required: '계정을 변경하려면 최근 15분 이내에 로그인해야 합니다.',
    access_required: '로그인 시간이 만료되었습니다.',
  };
  const date = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'short' });
  const perPage = 6;
  let accounts = [];
  let page = 1;
  let task;
  let logRequest;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  async function api(path = '', method = 'GET', input) {
    const response = await fetch(base + path, {
      method, redirect: 'error', cache: 'no-store', credentials: 'same-origin',
      headers: input ? { 'Content-Type': 'application/json' } : {},
      body: JSON.stringify(input), signal: AbortSignal.timeout(12000),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
  }

  function displayError(target, error) {
    target.textContent = errors[error.message] || '요청을 확인할 수 없습니다. 로그인 상태와 연결을 확인한 뒤 목록을 새로고침해 주세요.';
    if (['reauth_required', 'access_required'].includes(error.message)) {
      const link = element('a', '로그아웃 후 다시 인증');
      link.href = '/cdn-cgi/access/logout';
      target.append(link);
    }
  }

  function notify(text, error) {
    const message = $('message');
    message.hidden = false;
    message.classList.toggle('alert', !!error);
    if (error) displayError(message, error);
    else message.textContent = text;
    message.scrollIntoView({ block: 'nearest' });
  }

  function row(account) {
    const item = document.createElement('li');
    const profile = element('div', '', 'profile');
    profile.append(element('strong', account.name), element('span', states[account.state], 'badge ' + account.state),
      element('p', account.email));
    const actions = element('div', '', 'actions');
    const history = element('button', '이력');
    history.setAttribute('aria-label', account.name + ' 변경 이력');
    history.onclick = () => showHistory(account);
    actions.append(history);
    if (account.state !== 'ended') {
      const action = account.state === 'suspended' ? 'restore' : 'suspend';
      const button = element('button', labels[action], action === 'suspend' ? 'stop' : 'restore');
      button.setAttribute('aria-label', account.name + ' 계정 ' + labels[action]);
      button.onclick = () => edit(action, account);
      actions.append(button);
    }
    item.append(profile, actions);
    return item;
  }

  function render() {
    const keyword = $('search').value.trim().toLowerCase();
    const state = $('filter').value;
    const filtered = accounts.filter(a => (!state || a.state === state) &&
      (a.name.toLowerCase().includes(keyword) || a.email.includes(keyword)));
    const pages = Math.max(1, Math.ceil(filtered.length / perPage));
    page = Math.min(pages, Math.max(1, page));
    $('total').textContent = accounts.length;
    $('empty').hidden = !!accounts.length;
    $('status').textContent = accounts.length && !filtered.length ? '검색 조건에 맞는 계정이 없습니다.' : '';
    $('admins').replaceChildren(...filtered.slice((page - 1) * perPage, page * perPage).map(row));
    $('pager').hidden = pages < 2;
    $('page').textContent = page + ' / ' + pages;
    $('prev').disabled = page === 1;
    $('next').disabled = page === pages;
  }

  async function refresh() {
    $('reload').disabled = true;
    form.querySelector('button').disabled = true;
    $('admins').replaceChildren();
    $('empty').hidden = $('pager').hidden = true;
    $('total').textContent = '…';
    $('status').textContent = '목록을 불러오는 중입니다.';
    try {
      accounts = (await api()).admins;
      render();
      form.querySelector('button').disabled = false;
    } catch (error) {
      $('status').textContent = '목록을 불러오지 못했습니다. 새로고침을 눌러 주세요.';
      if ($('message').hidden) notify('', error);
    } finally {
      $('reload').disabled = false;
    }
  }

  function edit(action, account) {
    task = { action, account };
    const issue = action === 'issue';
    $('title').textContent = '운영 관리자 계정을 ' + labels[action] + '할까요?';
    $('name').textContent = account.name;
    $('email').textContent = account.email;
    $('summary').textContent = {
      issue: '발급 사유 · ' + account.reason,
      suspend: account.state === 'pending' ? '첫 로그인을 차단합니다. 복구하면 다시 인증할 수 있습니다.' :
        '즉시 관리자 접근을 차단하고 모든 기기의 푸시 알림 등록을 해제합니다.',
      restore: '로그인을 다시 허용합니다. 본인이 다시 인증해야 하며 푸시 알림은 새로 등록해야 합니다.',
    }[action];
    $('reason-wrap').hidden = issue;
    $('reason').required = !issue;
    $('reason').value = $('error').textContent = '';
    $('save').classList.toggle('stop', action === 'suspend');
    $('save').textContent = labels[action] + '하기';
    editor.showModal();
    (issue ? $('cancel') : $('reason')).focus();
  }

  form.onsubmit = event => {
    event.preventDefault();
    const account = Object.fromEntries(new FormData(form));
    for (const key of Object.keys(account)) {
      account[key] = account[key].trim();
      if (!account[key]) {
        const input = form.elements.namedItem(key);
        input.value = '';
        input.reportValidity();
        return;
      }
    }
    account.email = account.email.toLowerCase();
    edit('issue', account);
  };
  $('cancel').onclick = () => editor.close();
  editor.oncancel = event => { if ($('save').disabled) event.preventDefault(); };
  $('confirm').onsubmit = async event => {
    event.preventDefault();
    if ($('save').disabled) return;
    const { action, account } = task;
    const reason = $('reason').value.trim();
    if (action !== 'issue' && !reason) {
      $('error').textContent = '변경 사유를 입력해 주세요.';
      $('reason').focus();
      return;
    }
    $('save').disabled = $('cancel').disabled = $('reason').disabled = true;
    $('error').textContent = '처리 중입니다.';
    try {
      if (action === 'issue') {
        await api('', 'POST', account);
        form.reset();
        page = 1;
        $('search').value = $('filter').value = '';
      } else {
        await api('/' + account.id, 'PATCH', { action, version: account.version, reason });
      }
      editor.close();
      notify(account.name + ' 님의 계정을 ' + labels[action] + '했습니다.' +
        (action === 'issue' ? ' 담당자에게 아래 로그인 주소를 전달해 주세요.' :
          action === 'restore' ? ' 다시 로그인하면 사용할 수 있습니다.' : ''));
      await refresh();
    } catch (error) {
      if (['account_changed', 'not_found', 'already_issued'].includes(error.message)) {
        editor.close();
        if (error.message === 'already_issued') {
          $('search').value = account.email;
          $('filter').value = '';
        }
        notify('', error);
        await refresh();
      } else {
        displayError($('error'), error);
      }
    } finally {
      $('save').disabled = $('cancel').disabled = $('reason').disabled = false;
    }
  };

  async function showHistory(account) {
    logRequest = account.id;
    $('who').textContent = account.name + ' · ' + account.email;
    $('history').replaceChildren();
    $('loading').textContent = '이력을 불러오는 중입니다.';
    $('log').showModal();
    try {
      const { history } = await api('/' + account.id);
      if (logRequest !== account.id) return;
      $('loading').textContent = '최근 30건까지 표시합니다. (한국 시간)';
      for (const change of history) {
        const item = document.createElement('li');
        item.append(element('strong', labels[change.action]), element('p', change.reason),
          element('small', date.format(change.changedAt) + ' · ' + (change.byMe ? '나' : '다른 마스터')));
        $('history').append(item);
      }
    } catch (error) {
      if (logRequest === account.id) displayError($('loading'), error);
    }
  }
  $('close-log').onclick = () => $('log').close();
  $('reload').onclick = () => { $('message').hidden = true; refresh(); };
  $('search').oninput = $('filter').onchange = () => { if (!$('reload').disabled) { page = 1; render(); } };
  $('prev').onclick = () => { page--; render(); };
  $('next').onclick = () => { page++; render(); };
  $('copy-url').onclick = async () => {
    try {
      await navigator.clipboard.writeText($('url').href);
      notify('로그인 주소를 복사했습니다.');
    } catch {
      window.getSelection().selectAllChildren($('url'));
      notify('선택한 로그인 주소를 직접 복사해 주세요.');
    }
  };
  refresh();
})();
