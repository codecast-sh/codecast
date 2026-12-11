// Imported into the generated service worker (vite.config.ts, workbox
// importScripts). A banner shown through ServiceWorkerRegistration
// .showNotification() (lib/desktop.ts deliverNative, the path Android Chrome
// requires) has no page-side onclick, so its click is handled here: focus an
// open tab of the app and send it to the banner's route, or open one there.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const route = event.notification.data && event.notification.data.route;
  event.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const tab = tabs.find((client) => new URL(client.url).origin === self.location.origin);
    if (tab) {
      const focused = await tab.focus();
      if (route) await (focused || tab).navigate(route).catch(() => self.clients.openWindow(route));
      return;
    }
    await self.clients.openWindow(route || "/");
  })());
});
