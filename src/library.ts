import type { ShellRecord } from "./dng";

export interface StoredShell {
  id: string;
  record: ShellRecord;
  blob: Blob;
  createdAt: string;
}

const DATABASE = "dng-shell-lab";
const STORE = "shells";

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveShell(item: StoredShell): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(STORE, "readwrite");
  await requestResult(transaction.objectStore(STORE).put(item));
  database.close();
}

export async function listShells(): Promise<StoredShell[]> {
  const database = await openDatabase();
  const transaction = database.transaction(STORE, "readonly");
  const items = await requestResult(transaction.objectStore(STORE).getAll()) as StoredShell[];
  database.close();
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getShell(id: string): Promise<StoredShell | undefined> {
  const database = await openDatabase();
  const transaction = database.transaction(STORE, "readonly");
  const item = await requestResult(transaction.objectStore(STORE).get(id)) as StoredShell | undefined;
  database.close();
  return item;
}

export async function removeShell(id: string): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(STORE, "readwrite");
  await requestResult(transaction.objectStore(STORE).delete(id));
  database.close();
}
