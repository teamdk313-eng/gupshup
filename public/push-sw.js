self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : 'You have a new message.' };
  }

  const title = typeof payload.title === 'string' ? payload.title : 'Gupshup';
  const options = {
    body: typeof payload.body === 'string' ? payload.body : 'You have a new message.',
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag: typeof payload.tag === 'string' ? payload.tag : 'gupshup-message',
    renotify: false,
    data: { url: typeof payload.url === 'string' ? payload.url : '/' },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
    for (const client of clients) {
      if ('focus' in client) {
        void client.focus();
        if ('navigate' in client) return client.navigate(target);
        return client;
      }
    }
    return self.clients.openWindow(target);
  }));
});
