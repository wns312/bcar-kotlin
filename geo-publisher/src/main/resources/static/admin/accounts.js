(() => {
  const $ = selector => document.querySelector(selector);
  const dialog = $('dialog');
  const form = $('#edit');
  const notice = $('#notice');
  let selection;
  const actions = {create: '계정 추가', reset: '비밀번호 재설정', delete: '계정 삭제'};

  async function api(body) {
    const response = await fetch('/api/admin/accounts', {
      cache: 'no-store', redirect: 'error',
      ...(body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {}),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error);
    return value;
  }

  function edit(action, account = {}) {
    form.reset();
    selection = {action, id: account.id};
    $('#task').textContent = actions[action];
    $('#save').textContent = action === 'delete' ? '삭제' : '저장';
    form.elements.username.value = account.username || '';
    form.elements.username.readOnly = action !== 'create';
    for (const name of ['password', 'repeat']) {
      $('#' + name).hidden = form.elements[name].disabled = action === 'delete';
    }
    $('#warning').hidden = action === 'create';
    $('#problem').textContent = '';
    dialog.showModal();
    if (action === 'reset') form.elements.password.focus();
    if (action === 'delete') $('#cancel').focus();
  }

  async function load(note = '') {
    try {
      const {accounts} = await api();
      $('#count').textContent = accounts.length;
      $('.empty').hidden = accounts.length > 0;
      $('#accounts').replaceChildren(...accounts.map(account => {
        const row = document.createElement('li');
        const user = document.createElement('strong');
        user.textContent = account.username;
        row.append(user);
        for (const action of ['reset', 'delete']) {
          const button = document.createElement('button');
          button.className = 'btn secondary';
          button.textContent = action === 'reset' ? actions.reset : '삭제';
          button.setAttribute('aria-label', account.username + ' ' + actions[action]);
          button.onclick = () => edit(action, account);
          row.append(button);
        }
        return row;
      }));
      notice.textContent = note;
    } catch {
      notice.textContent = '계정 목록을 불러오지 못했습니다. 이메일로 다시 로그인해 주세요.';
    }
  }

  $('#create').onclick = () => edit('create');
  $('#cancel').onclick = () => dialog.close();
  dialog.onclose = () => form.reset();
  form.onsubmit = async event => {
    event.preventDefault();
    if ($('#save').disabled) return;
    const input = Object.fromEntries(new FormData(form));
    if (input.password !== input.repeat) {
      $('#problem').textContent = '입력한 비밀번호가 일치하지 않습니다.';
      return;
    }
    $('#save').disabled = true;
    $('#cancel').disabled = true;
    try {
      await api({...selection, username: input.username, password: input.password});
      dialog.close();
      await load(actions[selection.action] + ' 작업을 완료했습니다.');
    } catch (error) {
      const messages = {
        duplicate_account: '이미 등록된 아이디입니다.',
        invalid_password: '비밀번호는 공백을 제외하고 12자 이상으로 입력해 주세요.',
        invalid_account: '아이디 형식을 확인해 주세요.',
        stale_account: '계정이 변경되었습니다. 새로고침 후 다시 시도해 주세요.',
      };
      $('#problem').textContent = messages[error.message] || '저장하지 못했습니다. 로그인 상태와 계정 목록을 확인해 주세요.';
    } finally {
      $('#save').disabled = $('#cancel').disabled = false;
    }
  };
  $('#copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText($('.share a').href);
      notice.textContent = '로그인 주소를 복사했습니다.';
    } catch {
      notice.textContent = '아래 로그인 주소를 길게 눌러 복사해 주세요.';
    }
  };
  load();
})();
