// WebKit can change an extension's origin and migrates IndexedDB across the
// change. Use that store on Safari to keep downloaded model parts available.
async function safariCache(id) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("wilo-model-cache", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("parts");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  function transaction(mode, operation) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction("parts", mode);
      const request = operation(tx.objectStore("parts"));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error || request.error);
    });
  }

  // Delete only the previous model's chunks. Keep the current partial download.
  await transaction("readwrite", (store) => {
    const request = store.openKeyCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (cursor.key[0] !== id) store.delete(cursor.primaryKey);
      cursor.continue();
    };
    return request;
  });
  return {
    get: (name) => transaction("readonly", (store) => store.get([id, name])),
    put: (name, blob) => transaction("readwrite", (store) => store.put(blob, [id, name])),
    close: () => db.close(),
  };
}

export async function modelCache(url) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url)));
  const id = [...hash.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (location.protocol === "safari-web-extension:") return safariCache(id);

  const root = await navigator.storage.getDirectory();
  const models = await root.getDirectoryHandle("wilo-models", { create: true });
  for await (const name of models.keys()) {
    if (name !== id) await models.removeEntry(name, { recursive: true }).catch(() => {});
  }
  const dir = await models.getDirectoryHandle(id, { create: true });
  return {
    async get(name) {
      try {
        return await (await dir.getFileHandle(name)).getFile();
      } catch (error) {
        if (error.name !== "NotFoundError") throw error;
        return null;
      }
    },
    async put(name, blob) {
      const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
      try {
        await writable.write(blob);
        await writable.close();
      } catch (error) {
        await writable.abort().catch(() => {});
        throw error;
      }
    },
    close() {},
  };
}
