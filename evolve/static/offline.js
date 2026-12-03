"use strict";

(() => {
  const owner = document.body.dataset.offlineOwner;
  if (!owner || !globalThis.indexedDB || !navigator.serviceWorker) return;
  const store = globalThis.evolveOfflineStore;
  const { tr } = window.evolveI18n;
  const main = document.querySelector("main");
  const banner = document.createElement("div");
  banner.className = "offline-banner";
  banner.setAttribute("role", "status");
  banner.setAttribute("aria-live", "polite");
  banner.hidden = true;
  main.prepend(banner);
  let registration;
  let renderEpoch = 0;

  const ownRows = async () => (await store.all()).filter((row) => row.owner === owner).sort((a, b) => a.id - b.id);
  const queueKey = (kind, url, fields) => {
    const values = new URLSearchParams(fields);
    return `${kind}:${url}:${kind === "workout" || url === "/plans/new" ? values.get("request_id") : ""}`;
  };
  const textButton = (label, action) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "text-button";
    button.textContent = tr(label);
    button.addEventListener("click", action);
    return button;
  };
  const show = (message, actions = [], values = {}) => {
    banner.replaceChildren(document.createTextNode(tr(message, values)), ...actions);
    banner.hidden = false;
  };
  const render = async () => {
    const epoch = ++renderEpoch;
    const rows = await ownRows();
    if (epoch !== renderEpoch) return;
    const blocked = rows.find((row) => row.state === "needs_review");
    if (blocked) {
      show("An offline save needs review.", [
        textButton("Review saved changes", () => {
          sessionStorage.setItem("evolve:offline-review", JSON.stringify(blocked));
          location.assign(blocked.url);
        }),
        textButton("Discard saved change", async () => {
          if (!confirm(tr("Discard this unsynced change?"))) return;
          await store.remove(blocked.id);
          sessionStorage.removeItem("evolve:offline-review");
          await render();
          requestSync();
        }),
      ]);
    } else if (rows.length) {
      show("{count} save(s) waiting to sync.", [textButton("Sync now", requestSync)],
        { count: rows.length });
    } else if (!navigator.onLine) {
      show("Offline · showing saved pages");
    } else {
      banner.hidden = true;
    }
  };
  const freshSession = async () => {
    const response = await fetch("/api/offline/session", { credentials: "same-origin", cache: "no-store" });
    if (!response.ok || !response.headers.get("Content-Type")?.includes("application/json")) {
      throw new Error("Sign in again to sync your saved changes.");
    }
    const data = await response.json();
    if (data.owner !== owner) {
      const error = new Error("This page belongs to another account. Sign in to the correct account before saving.");
      error.accountMismatch = true;
      throw error;
    }
    document.querySelector('meta[name="csrf-token"]').content = data.csrf_token;
    return data;
  };
  const enqueue = async (record) => {
    const rows = await ownRows();
    const previous = rows.find((row) => row.queue_key === record.queue_key);
    await store.put({ ...record, ...(previous ? { id: previous.id } : {}) });
    await render();
    requestSync();
  };
  const requestSync = async () => {
    if (!navigator.onLine) return;
    try {
      registration ||= await navigator.serviceWorker.ready;
      if (registration.sync) {
        try { await registration.sync.register("evolve-saves"); } catch { /* Foreground sync still works. */ }
      }
      registration.active?.postMessage({ type: "EVOLVE_SYNC" });
      await syncDrafts();
    } catch { /* Queued changes stay on this device for the next attempt. */ }
  };
  let syncingDrafts = false;
  const syncDrafts = async () => {
    if (syncingDrafts) return;
    syncingDrafts = true;
    try {
      const { csrf_token: token } = await freshSession();
      const prefix = `evolve:workout-draft:v1:${owner}:`;
      for (const key of Object.keys(localStorage).filter((value) => value.startsWith(prefix))) {
        let snapshot;
        try { snapshot = JSON.parse(localStorage.getItem(key)); } catch { continue; }
        if (!snapshot?.pending) continue;
        const response = await fetch("/api/workouts/draft", {
          method: "POST", credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-CSRFToken": token },
          body: JSON.stringify(snapshot),
        });
        if (!response.ok) break;
        const result = await response.json();
        const current = JSON.parse(localStorage.getItem(key) || "null");
        if (current?.request_id !== snapshot.request_id || current?.updated_at !== snapshot.updated_at) continue;
        if (result.completed) localStorage.removeItem(key);
        else if (result.saved) localStorage.setItem(key, JSON.stringify({ ...snapshot, pending: false }));
      }
    } finally { syncingDrafts = false; }
  };

  const review = (() => {
    try {
      const row = JSON.parse(sessionStorage.getItem("evolve:offline-review"));
      const target = row && new URL(row.url, location.origin);
      return row?.owner === owner && target.pathname + target.search === location.pathname + location.search
        ? row : null;
    } catch { return null; }
  })();
  if (review) {
    const form = document.querySelector(`[data-offline-sync="${review.kind}"]`);
    if (form) {
      const values = new URLSearchParams(review.fields);
      if (review.kind === "profile") {
        form.querySelectorAll("input,select,textarea").forEach((input) => {
          if (!input.name || input.name === "csrf_token") return;
          if (input.type === "checkbox" || input.type === "radio") {
            input.checked = values.getAll(input.name).includes(input.value);
          } else if (values.has(input.name)) input.value = values.get(input.name);
        });
      } else if (review.kind === "workout") {
        const names = values.getAll("exercise_name");
        form.dispatchEvent(new CustomEvent("restore-workout-draft", { detail: {
          request_id: values.get("request_id"),
          values: Object.fromEntries(["title", "logged_date", "duration_minutes", "effort", "notes"]
            .map((name) => [name, values.get(name) || ""])),
          exercises: names.map((name, index) => Object.fromEntries([
            ["name", name],
            ...Object.entries({ sets: "exercise_sets", reps: "exercise_reps", weight_kg: "exercise_weight",
              load_type: "exercise_load_type", measurement: "exercise_measurement",
              bodyweight_percent: "exercise_bodyweight_percent", duration_seconds: "exercise_duration_seconds",
              tracking_override: "exercise_tracking_override", muscle_group: "exercise_muscle_group" })
              .map(([key, field]) => [key, values.getAll(field)[index] || ""]),
          ])),
        } }));
      }
      if (review.kind === "plan") {
        for (const name of ["request_id", "start_date"]) {
          if (form.elements.namedItem(name) && values.has(name)) form.elements.namedItem(name).value = values.get(name);
        }
      }
      show("Review these saved changes, then submit again.");
    }
  }

  document.querySelectorAll("[data-offline-sync]").forEach((form) => {
    if (form.dataset.offlineSync === "plan" && location.pathname === "/plans/new" && !review
        && crypto.randomUUID) {
      form.elements.namedItem("request_id").value = crypto.randomUUID();
    }
    if (form.dataset.offlineSync === "workout" && !review && crypto.randomUUID) {
      const occurrence = form.elements.namedItem("occurrence").value || "freestyle";
      const key = `evolve:workout-draft:v1:${owner}:${occurrence}`;
      let local;
      try { local = JSON.parse(localStorage.getItem(key)); } catch { local = null; }
      if (!local?.pending) form.elements.namedItem("request_id").value = crypto.randomUUID();
    }
    form.addEventListener("submit", async (event) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      const kind = form.dataset.offlineSync;
      const url = new URL(form.action);
      const path = url.pathname + url.search;
      const fields = [...new FormData(form).entries()];
      const record = { owner, kind, url: path, fields, queue_key: queueKey(kind, url.pathname, fields),
                       state: "pending", created_at: new Date().toISOString() };
      const button = form.querySelector('button[type="submit"], button:not([type])');
      let saved = false;
      if (button) button.disabled = true;
      try {
        if (!navigator.onLine) throw new Error("Offline");
        const { csrf_token: token } = await freshSession();
        const body = new URLSearchParams(fields);
        body.set("csrf_token", token);
        const response = await fetch(path, {
          method: "POST", body, credentials: "same-origin", redirect: "follow",
          headers: { "X-CSRFToken": token },
        });
        if (response.ok && response.redirected && new URL(response.url).origin === location.origin) {
          for (const row of await ownRows()) {
            if (row.queue_key === record.queue_key) await store.remove(row.id);
          }
          sessionStorage.removeItem("evolve:offline-review");
          saved = true;
          location.assign(response.url);
          return;
        }
        if ([400, 409, 422].includes(response.status) || response.ok) {
          const html = await response.text();
          const errorPage = new DOMParser().parseFromString(html, "text/html");
          const message = (errorPage.querySelector(".flash.error") || errorPage.querySelector("main p"))
            ?.textContent.trim();
          show(message || "Check this form and submit it again.");
        } else {
          throw new Error("Save failed");
        }
      } catch (error) {
        if (error.accountMismatch) show(error.message);
        else {
          try {
            await enqueue(record);
            show("Saved on this device. Your change will sync when connected.");
          } catch { show("Device storage is unavailable. Keep this page open and try again."); }
        }
      } finally {
        if (button) button.disabled = false;
        if (!saved) form.dispatchEvent(new Event("offline-save-failed"));
      }
    });
  });

  document.querySelectorAll('form[action="/auth/logout"]').forEach((form) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!navigator.onLine) return show("Connect to the internet before signing out.");
      const rows = await ownRows();
      if (rows.length && !confirm(tr("Signing out will remove unsynced changes on this device. Continue?"))) return;
      try {
        const { csrf_token: token } = await freshSession();
        const body = new URLSearchParams(new FormData(form));
        body.set("csrf_token", token);
        const response = await fetch(form.action, {
          method: "POST", body, credentials: "same-origin", headers: { "Accept": "application/json" },
        });
        if (!response.ok) throw new Error("Sign-out failed");
        const { redirect_url: destination } = await response.json();
        try {
          await store.clear();
          for (const name of await caches.keys()) {
            if (name.startsWith("evolve-")) await caches.delete(name);
          }
          for (const key of Object.keys(localStorage).filter((name) => name.startsWith("evolve:"))) {
            localStorage.removeItem(key);
          }
        } catch { /* The server's Clear-Site-Data header also clears browser storage. */ }
        location.assign(destination);
      } catch { show("Could not sign out. Reconnect and try again."); }
    });
  });

  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data?.type === "EVOLVE_OFFLINE_UPDATE") render();
  });
  window.addEventListener("online", () => { render(); requestSync(); });
  window.addEventListener("offline", render);
  window.addEventListener("focus", () => { render(); requestSync(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) render(); });
  // Background Sync can finish while the page is open without a reliable
  // message delivery on every browser; refresh the visible status too.
  setInterval(() => {
    if (!banner.hidden) render().catch(() => {});
  }, 3000);
  navigator.serviceWorker.register("/service-worker.js").then(async (worker) => {
    registration = worker;
    await navigator.serviceWorker.ready;
    worker.active?.postMessage({ type: "EVOLVE_PREFETCH", owner });
    requestSync();
  }).catch(() => {});
  render().catch(() => {});
})();
