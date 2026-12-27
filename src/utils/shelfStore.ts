import { emptyShelf, sanitizeShelfState, type ShelfState } from './care';

const STORAGE_KEY = 'potcheck.shelf.v1';
const SESSION_KEY = 'potcheck.pi.user';
const SESSION_TOKEN_KEY = 'potcheck.pi.session';
const TOKEN_KEY = 'potcheck.entitlement.tokens';

export function loadShelf(): ShelfState {
  if (typeof window === 'undefined') return emptyShelf();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return emptyShelf();
    const parsed = JSON.parse(raw) as unknown;
    return sanitizeShelfState(parsed);
  } catch {
    return emptyShelf();
  }
}

export function saveShelf(state: ShelfState): void {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

export function resetShelfStorage(): void {
  if (typeof window === 'undefined') return;
  window.localStorage.removeItem(STORAGE_KEY);
}

export interface StoredPiUser {
  uid: string;
  username: string;
}

export function loadPiUser(): StoredPiUser | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredPiUser;
    if (!parsed?.uid || !parsed?.username) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function savePiUser(user: StoredPiUser | null): void {
  if (typeof window === 'undefined') return;
  if (!user) window.sessionStorage.removeItem(SESSION_KEY);
  else window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(user));
}

export function loadSessionToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(SESSION_TOKEN_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function saveSessionToken(token: string | null): void {
  if (typeof window === 'undefined') return;
  if (!token) window.sessionStorage.removeItem(SESSION_TOKEN_KEY);
  else window.sessionStorage.setItem(SESSION_TOKEN_KEY, token);
}

export function loadEntitlementTokens(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(TOKEN_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

export function saveEntitlementTokens(tokens: string[]): void {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(TOKEN_KEY, JSON.stringify(tokens));
}

const DB_NAME = 'potcheck-photos';
const STORE = 'photos';

function openPhotoDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Photo storage unavailable'));
  });
}

export async function savePhoto(id: string, dataUrl: string): Promise<void> {
  const db = await openPhotoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(dataUrl, id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Could not save photo'));
  });
  db.close();
}

export async function loadPhoto(id: string): Promise<string | null> {
  const db = await openPhotoDb();
  const value = await new Promise<string | null>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(id);
    req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : null);
    req.onerror = () => reject(req.error ?? new Error('Could not read photo'));
  });
  db.close();
  return value;
}

export async function loadAllPhotos(ids: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const id of ids) {
    try {
      const photo = await loadPhoto(id);
      if (photo) out[id] = photo;
    } catch {
      // IndexedDB may be unavailable; cards fall back to room labels.
    }
  }
  return out;
}

export async function compressImage(file: File, maxEdge = 480, quality = 0.62): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not prepare the photo.');
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  return canvas.toDataURL('image/jpeg', quality);
}
