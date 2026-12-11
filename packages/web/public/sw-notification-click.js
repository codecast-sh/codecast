// Loaded into the service worker (vite.config.ts workbox.importScripts).
// A banner the page could only show through the worker (Chrome on Android
// forbids `new Notification()`) carries its click target in `data.route`:
// focus a window of the app and send it there, or open one.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const route = event.notification.data && event.notification.data.route;
  if (!route) return;
  const url = new URL(route, self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      const win = windows.find((w) => new URL(w.url).origin === self.location.origin);
      if (win) return win.focus().then((w) => (w || win).navigate(url));
      return self.clients.openWindow(url);
    }),
  );
});
