// No fetch handler or offline cache. The inbox always requires a live admin session.
self.addEventListener('push', event => {
  let count;
  try { count = event.data?.json()?.count; } catch { /* Show a generic alert. */ }
  event.waitUntil(self.registration.showNotification('차키캐치 구매상담', {
    body: Number.isSafeInteger(count) && count > 0 ? '새 상담 ' + count + '건이 접수됐습니다.' : '새 상담이 접수됐습니다.',
    icon: '/assets/drive/touch-icon.png',
    lang: 'ko',
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(clients.openWindow(new URL('./#/inbox', self.registration.scope).href));
});
