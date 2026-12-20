(() => {
  const form = document.querySelector('#login');
  const notice = document.querySelector('#notice');
  const submit = form.querySelector('button');
  const email = document.querySelector('#email-login');
  if (/^#\/[a-z]+$/.test(location.hash)) email.hash = location.hash;
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    submit.textContent = '확인 중…';
    notice.textContent = '';
    try {
      const result = await fetch('/staff/login', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(Object.fromEntries(new FormData(form))), redirect: 'error',
      });
      if (result.ok && (await result.json()).signedIn) {
        location.reload();
        return;
      }
      if (result.status === 429) notice.textContent = '로그인 시도가 많습니다. 10분 뒤 다시 시도해 주세요.';
      else if (result.status === 401) notice.textContent = '아이디 또는 비밀번호를 확인해 주세요.';
      else throw new Error();
      form.elements.password.select();
    } catch {
      notice.textContent = '지금 로그인할 수 없습니다. 잠시 뒤 다시 시도해 주세요.';
    } finally {
      submit.disabled = false;
      submit.textContent = '로그인';
    }
  });
})();
