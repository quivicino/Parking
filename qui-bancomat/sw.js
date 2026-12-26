// Qui Bancomat – service worker: rende l'app installabile e apribile senza rete.
// Cambia il nome della cache a ogni aggiornamento: così il telefono capisce che c'è una versione nuova.
const CACHE = "quibancomat-1";
const FILE = ["./", "index.html", "style.css", "qui-tema.css", "colori-notturni.js", "config.js", "core.js", "app.js", "bussola.js",
  "leaflet/leaflet.js", "leaflet/leaflet.css", "icon.svg", "logo.svg", "favicon-64.png", "apple-touch-icon.png",
  "icon-192.png", "icon-512.png", "icon-maskable-512.png", "manifest.webmanifest"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(FILE.map((f) => new Request(f, { cache: "reload" }))))
    .then(() => self.skipWaiting()));
});
// Le altre app Qui stanno sullo stesso indirizzo (quivicino.github.io): si tolgono solo le cache di questa.
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((k) => Promise.all(k.filter((x) => x.startsWith("quibancomat-") && x !== CACHE).map((x) => caches.delete(x))))
    .then(() => self.clients.claim()));
});
// Sempre dalla rete, chiedendo al sito se il file è cambiato; la copia salvata serve solo senza connessione.
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  const richiesta = e.request.mode === "navigate"
    ? new Request(url.href, { cache: "no-cache", credentials: "same-origin" })
    : new Request(e.request, { cache: "no-cache" });
  e.respondWith(caches.open(CACHE).then((c) => fetch(richiesta).then((r) => {
    if (r.ok) { const copia = r.clone(); e.waitUntil(c.put(e.request, copia)); }
    return r;
  }).catch(() => c.match(e.request, { ignoreSearch: true }).then((r) => r || Response.error()))));
});
