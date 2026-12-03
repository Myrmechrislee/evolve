"use strict";

// Shared by the page and service worker. Queue records contain only form fields,
// never cookies or bearer tokens; the worker obtains fresh credentials on replay.
(() => {
  const open = () => new Promise((resolve, reject) => {
    const request = indexedDB.open("evolve-offline", 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore("queue", { keyPath: "id", autoIncrement: true });
      database.createObjectStore("meta");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const operation = async (storeName, mode, action) => {
    const database = await open();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, mode);
      const request = action(transaction.objectStore(storeName));
      let result;
      request.onsuccess = () => { result = request.result; };
      transaction.oncomplete = () => { database.close(); resolve(result); };
      transaction.onerror = () => { database.close(); reject(transaction.error); };
      transaction.onabort = () => { database.close(); reject(transaction.error); };
    });
  };
  globalThis.evolveOfflineStore = {
    all: () => operation("queue", "readonly", (store) => store.getAll()),
    get: (id) => operation("queue", "readonly", (store) => store.get(id)),
    put: (record) => operation("queue", "readwrite", (store) => store.put(record)),
    remove: (id) => operation("queue", "readwrite", (store) => store.delete(id)),
    getMeta: (key) => operation("meta", "readonly", (store) => store.get(key)),
    setMeta: (key, value) => operation("meta", "readwrite", (store) => store.put(value, key)),
    clear: async () => {
      await operation("queue", "readwrite", (store) => store.clear());
      await operation("meta", "readwrite", (store) => store.clear());
    },
  };
})();
