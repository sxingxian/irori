// The hub's service worker. It only shows phone notifications: it caches nothing and never sees requests.
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch {}
  // Safari takes the permission away if a push isn't shown, so there is always something to show.
  e.waitUntil(self.registration.showNotification(String(d.title || d.home || 'irori').slice(0, 120), { body: String(d.body ?? '').slice(0, 300), icon: '/icon.svg' }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    .then((open) => (open[0] ? open[0].focus() : self.clients.openWindow('/#now'))));
});
