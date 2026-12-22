// Service worker de Desafío Histórico.
// Guarda la app (y sus librerías) para que abra rápido y también sin conexión.
// NUNCA guarda las llamadas a Firebase: las respuestas, el ranking y los duelos siempre vienen del servidor.
const CACHE = "desafio-historico-v219";
const SHELL = ["./", "./index.html", "./tailwind.css", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png", "./apple-touch-icon.png", "./logo.png", "./logo-96.png", "./splash.webp", "./splash-desktop.webp", "./questions.json", "./favicon-32.png", "./badge-96.png"];
// Librerías y tipografías que se guardan la primera vez que se usan.
const CACHEABLE_HOSTS = ["cdn.tailwindcss.com", "www.gstatic.com", "fonts.googleapis.com", "fonts.gstatic.com"];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => Promise.allSettled(SHELL.map(file => cache.add(new Request(file, { cache: "reload" })))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  // La página: primero la red (para tomar siempre la versión nueva) y, si no hay internet, la guardada.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then(response => {
          const copy = response.clone();
          caches.open(CACHE).then(cache => cache.put("./index.html", copy));
          return response;
        })
        .catch(() => caches.match("./index.html").then(cached => cached || caches.match("./")))
    );
    return;
  }

  const sameOrigin = url.origin === self.location.origin;
  const cacheableCdn = CACHEABLE_HOSTS.includes(url.hostname);
  if (!sameOrigin && !cacheableCdn) return; // Firebase y todo lo demás: directo a la red.

  // Los datos curiosos (info.json) también van primero por la red, así los cambios llegan sin esperar.
  if (sameOrigin && url.pathname.endsWith("/info.json")) {
    event.respondWith(
      fetch(request, { cache: "no-cache" })
        .then(response => {
          if (response && response.ok) { const copy = response.clone(); caches.open(CACHE).then(cache => cache.put(request, copy)); }
          return response;
        })
        .catch(() => caches.match(request))
    );
    return;
  }

  // Los estilos (tailwind.css) van primero por la red, sin usar la copia temporal del navegador:
  // así nunca se mezcla una página nueva con estilos viejos. Sin internet usa la copia guardada.
  if (sameOrigin && url.pathname.endsWith("/tailwind.css")) {
    event.respondWith(
      fetch(request, { cache: "no-cache" })
        .then(response => {
          if (response && response.ok) { const copy = response.clone(); caches.open(CACHE).then(cache => cache.put(request, copy)); }
          return response;
        })
        .catch(() => caches.match(request))
    );
    return;
  }

  // Archivos estáticos: lo guardado al instante y se actualiza en segundo plano.
  event.respondWith(
    caches.open(CACHE).then(cache =>
      cache.match(request).then(cached => {
        const network = fetch(request)
          .then(response => {
            if (response && (response.ok || response.type === "opaque")) cache.put(request, response.clone());
            return response;
          })
          .catch(() => cached);
        return cached || network;
      })
    )
  );
});

// ----- Avisos (notificaciones push) -----
self.addEventListener("push", event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { body: event.data ? event.data.text() : "" }; }
  const title = data.title || "Desafío Histórico";
  event.waitUntil(self.registration.showNotification(title, {
    body: data.body || "",
    icon: "./icon-192.png",
    badge: "./badge-96.png",
    tag: data.tag || "desafio",
    renotify: true,
    data: { url: data.url || "./" }
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || "./";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
      for (const client of list) {
        if ("focus" in client) {
          // La app ya está abierta: le indicamos el destino (por ejemplo, Datos Curiosos) y la traemos al frente.
          client.postMessage({ type: "abrir", url: target });
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    })
  );
});
