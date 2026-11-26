export interface EntryDraft { model: string; color: string; terminal: string }

type DraftMode = "readonly" | "readwrite";
function withDraftStore<T>(mode: DraftMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    if (typeof indexedDB === "undefined") { resolve(undefined); return; }
    const request = indexedDB.open("parking-drafts", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("entry");
    request.onerror = () => resolve(undefined);
    request.onblocked = () => resolve(undefined);
    request.onsuccess = () => {
      const db = request.result;
      try {
        const transaction = db.transaction("entry", mode);
        const action = work(transaction.objectStore("entry"));
        transaction.oncomplete = () => { db.close(); resolve(action.result); };
        transaction.onabort = () => { db.close(); resolve(undefined); };
        transaction.onerror = () => { db.close(); resolve(undefined); };
      } catch {
        db.close();
        resolve(undefined);
      }
    };
  });
}
export function readEntryDraft(user: string) {
  return withDraftStore<EntryDraft>("readonly", (store) => store.get(user));
}
export function writeEntryDraft(user: string, draft: EntryDraft) {
  return withDraftStore("readwrite", (store) => store.put(draft, user));
}
export function clearEntryDraft(user: string) {
  return withDraftStore("readwrite", (store) => store.delete(user));
}
