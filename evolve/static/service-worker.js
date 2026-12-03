"use strict";

importScripts("/static/offline-store.js");

const VERSION = "v1";
const ASSETS = `evolve-assets-${VERSION}`;
const PAGES = `evolve-pages-${VERSION}-`;
const STATIC_FILES = [
  "admin.css", "app.js", "coach.js", "editor.js", "exercise-alternatives.js",
  "exercise-autocomplete.js", "exercise-hints.css", "exercise-hints.js",
  "exercise-tracking.css", "i18n.js", "mobile.css", "muscle-activity.css",
  "muscle-activity.js", "offline-store.js", "offline.js", "profile.css",
  "progress-charts.css", "set-counter.css", "style.css", "weekly-workouts.css",
  "workout-drafts.js", "workout-history.css", "workout-history.js",
  "workout-picker.css", "workout-tracking.js", "favicon.svg", "offline.html",
  "manifest.webmanifest",
].map((name) => `/static/${name}`);
const PREFETCH_PATHS = ["/dashboard", "/plans", "/plans/new", "/workouts", "/workouts/new", "/progress", "/profile"];

const cacheablePage = (path) => /^\/(?:dashboard|progress|profile|plans(?:\/(?:new|[a-f0-9]{24}(?:\/edit)?))?|workouts(?:\/new)?)\/?$/.test(path);
const notifyClients = async () => {
  for (const client of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) {
    client.postMessage({ type: "EVOLVE_OFFLINE_UPDATE" });
  }
};

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(ASSETS).then((cache) => cache.addAll(STATIC_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith("evolve-") && name !== ASSETS && !name.startsWith(PAGES)) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

async function staticAsset(request) {
  const cache = await caches.open(ASSETS);
  const image = new URL(request.url).pathname.startsWith("/static/exercise-images/");
  if (image) {
    const cached = await cache.match(request);
    if (cached) return cached;
  }
  try {
    const response = await fetch(request);
    if (response.ok) {
      try {
        await cache.put(request, response.clone());
        if (image) {
          const images = (await cache.keys()).filter((key) => new URL(key.url).pathname.startsWith("/static/exercise-images/"));
          for (const old of images.slice(0, -100)) await cache.delete(old);
        }
      } catch { /* Network response is still usable. */ }
    }
    return response;
  } catch (error) {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw error;
  }
}

async function page(request) {
  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    const owner = await evolveOfflineStore.getMeta("active_owner");
    const cached = owner && await (await caches.open(PAGES + owner)).match(request, { ignoreVary: true });
    if (cached) return cached;
    return await (await caches.open(ASSETS)).match("/static/offline.html") || Response.error();
  }
  const owner = response.headers.get("X-Evolve-Offline-Owner");
  if (response.ok && owner && /^[a-f0-9]{24}$/i.test(owner)) {
    try {
      await evolveOfflineStore.setMeta("active_owner", owner);
      const cache = await caches.open(PAGES + owner);
      await cache.put(request, response.clone());
      const extra = (await cache.keys()).filter((key) => {
        const url = new URL(key.url);
        return !PREFETCH_PATHS.includes(url.pathname + url.search);
      });
      for (const old of extra.slice(0, -50)) await cache.delete(old);
    } catch { /* Keep the fresh page when browser storage is full or disabled. */ }
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== "GET") return;
  if (url.pathname.startsWith("/static/")) event.respondWith(staticAsset(request));
  else if (request.mode === "navigate" && cacheablePage(url.pathname)) event.respondWith(page(request));
});

let syncing;
async function syncQueue() {
  if (syncing) return syncing;
  syncing = (async () => {
    const rows = await evolveOfflineStore.all();
    if (!rows.length) return;
    const session = await fetch("/api/offline/session", { cache: "no-store", credentials: "same-origin" });
    if (!session.ok) return;
    const { owner, csrf_token: token } = await session.json();
    if (!owner || !token) return;
    await evolveOfflineStore.setMeta("active_owner", owner);
    for (const row of rows.sort((a, b) => a.id - b.id)) {
      if (row.owner !== owner) continue;
      if (row.state === "needs_review") break;
      const body = new URLSearchParams(row.fields);
      body.set("csrf_token", token);
      let response;
      try {
        response = await fetch(row.url, {
          method: "POST", body, credentials: "same-origin", redirect: "follow",
          headers: { "X-CSRFToken": token },
        });
      } catch { throw new Error("Offline sync will retry when connected."); }
      if (response.ok && response.redirected && new URL(response.url).origin === self.location.origin) {
        const current = await evolveOfflineStore.get(row.id);
        if (current?.created_at === row.created_at) {
          await evolveOfflineStore.remove(row.id);
          await notifyClients();
        }
      } else if ([400, 409, 422].includes(response.status) || response.ok) {
        const current = await evolveOfflineStore.get(row.id);
        if (current?.created_at === row.created_at) {
          await evolveOfflineStore.put({ ...row, state: "needs_review" });
          await notifyClients();
        }
        break;
      } else if ([401, 403].includes(response.status)) {
        break;
      } else {
        throw new Error("Offline sync will retry when connected.");
      }
    }
  })();
  try { await syncing; } finally { syncing = null; }
}

async function prefetch(owner) {
  if (await evolveOfflineStore.getMeta(`prefetched:${owner}`)) return;
  const cache = await caches.open(PAGES + owner);
  for (const path of PREFETCH_PATHS) {
    if (await cache.match(path, { ignoreVary: true })) continue;
    try {
      const response = await fetch(path, { credentials: "same-origin" });
      if (response.ok && response.headers.get("X-Evolve-Offline-Owner") === owner) {
        await cache.put(path, response);
      }
    } catch { break; }
  }
  if ((await Promise.all(PREFETCH_PATHS.map((path) => cache.match(path, { ignoreVary: true })))).every(Boolean)) {
    await evolveOfflineStore.setMeta(`prefetched:${owner}`, true);
  }
}

self.addEventListener("message", (event) => {
  const { type, owner } = event.data || {};
  if (type === "EVOLVE_SYNC") {
    event.waitUntil(syncQueue().catch(() => {}).finally(() => {
      event.source?.postMessage({ type: "EVOLVE_OFFLINE_UPDATE" });
    }));
  }
  if (type === "EVOLVE_PREFETCH" && /^[a-f0-9]{24}$/i.test(owner || "")) {
    event.waitUntil(prefetch(owner));
  }
});
self.addEventListener("sync", (event) => {
  if (event.tag === "evolve-saves") event.waitUntil(syncQueue());
});
