// A click navigates to the original conversation even after the owner signed out.
function conversation(value) {
  try {
    const url = new URL(value);
    const item = url.searchParams.get('item');
    if (url.origin === self.location.origin && url.protocol === 'https:' &&
        url.pathname === '/chat' && !url.username && !url.password && !url.hash &&
        [...url.searchParams].length === 1 && item && /^[A-Za-z0-9._:/-]{1,128}$/.test(item)) return url.href;
  } catch { /* invalid payload */ }
}
let pending = Promise.resolve();
async function display(data) {
  const url = conversation(data?.url);
  if (!url || typeof data.id !== 'string' || !/^[\w:-]{1,100}$/.test(data.id) || typeof data.body !== 'string') return;
  const cache = await caches.open('iris-notification-receipts-v1');
  const receipt = new URL('/notify/receipt/' + encodeURIComponent(data.id), self.location.origin).href;
  if (await cache.match(receipt)) return;
  await self.registration.showNotification('Many Iris', { body: data.body, tag: data.id, icon: '/icon-192.png', data: { url } });
  await cache.put(receipt, new Response(String(Date.now())));
  const entries = await cache.keys();
  // Only discard receipts older than the server's retry window.
  for (const entry of entries) {
    const stored = await cache.match(entry);
    if (stored && Number(await stored.text()) < Date.now() - 8 * 86400000) await cache.delete(entry);
    else break;
  }
}
self.addEventListener('push', event => {
  if (!event.data) return;
  const data = event.data.json();
  pending = pending.catch(() => {}).then(() => display(data));
  event.waitUntil(pending);
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = conversation(event.notification.data?.url);
  if (url) event.waitUntil(self.clients.openWindow(url));
});
