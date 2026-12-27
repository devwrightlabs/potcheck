import type { CareKind, Plant } from './care';

export interface SitterPlantCard {
  id: string;
  name: string;
  room: string;
  notes: string;
  waterEveryDays: number;
  fertilizeEveryDays: number | null;
  lastWateredAt: string | null;
  lastFertilizedAt: string | null;
  waterSnoozeUntil: string | null;
  fertilizeSnoozeUntil: string | null;
  photo?: string;
}

export interface SitterPayload {
  v: 1;
  kind: 'sitter';
  label: string;
  expiresAt: string;
  createdAt: string;
  plants: SitterPlantCard[];
}

export interface CareReportItem {
  plantId: string;
  kind: CareKind;
  action: 'done' | 'snooze';
  at: string;
  by: string;
}

export interface CareReportPayload {
  v: 1;
  kind: 'report';
  by: string;
  items: CareReportItem[];
}

const MAX_LINK_CHARS = 24000;

function toBase64Url(json: string): string {
  const bytes = new TextEncoder().encode(json);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(raw: string): string {
  const padded = raw.replace(/-/g, '+').replace(/_/g, '/');
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4));
  const bin = atob(padded + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function encodeSitterPayload(payload: SitterPayload): string {
  return toBase64Url(JSON.stringify(payload));
}

export function encodeCareReport(payload: CareReportPayload): string {
  return toBase64Url(JSON.stringify(payload));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function decodeSitterPayload(raw: string): SitterPayload | null {
  if (!raw || raw.length > MAX_LINK_CHARS) return null;
  try {
    const parsed = JSON.parse(fromBase64Url(raw)) as unknown;
    if (!isRecord(parsed) || parsed.v !== 1 || parsed.kind !== 'sitter') return null;
    if (typeof parsed.label !== 'string' || typeof parsed.expiresAt !== 'string') return null;
    if (!Array.isArray(parsed.plants)) return null;
    const plants: SitterPlantCard[] = [];
    for (const item of parsed.plants) {
      if (!isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string') return null;
      plants.push({
        id: item.id,
        name: item.name,
        room: typeof item.room === 'string' ? item.room : 'Shelf',
        notes: typeof item.notes === 'string' ? item.notes : '',
        waterEveryDays: typeof item.waterEveryDays === 'number' ? item.waterEveryDays : 7,
        fertilizeEveryDays: typeof item.fertilizeEveryDays === 'number' ? item.fertilizeEveryDays : null,
        lastWateredAt: typeof item.lastWateredAt === 'string' ? item.lastWateredAt : null,
        lastFertilizedAt: typeof item.lastFertilizedAt === 'string' ? item.lastFertilizedAt : null,
        waterSnoozeUntil: typeof item.waterSnoozeUntil === 'string' ? item.waterSnoozeUntil : null,
        fertilizeSnoozeUntil: typeof item.fertilizeSnoozeUntil === 'string' ? item.fertilizeSnoozeUntil : null,
        photo: typeof item.photo === 'string' && item.photo.startsWith('data:image/') ? item.photo : undefined,
      });
    }
    return {
      v: 1,
      kind: 'sitter',
      label: parsed.label,
      expiresAt: parsed.expiresAt,
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
      plants,
    };
  } catch {
    return null;
  }
}

export function decodeCareReport(raw: string): CareReportPayload | null {
  if (!raw || raw.length > MAX_LINK_CHARS) return null;
  try {
    const parsed = JSON.parse(fromBase64Url(raw)) as unknown;
    if (!isRecord(parsed) || parsed.v !== 1 || parsed.kind !== 'report') return null;
    if (!Array.isArray(parsed.items)) return null;
    const items: CareReportItem[] = [];
    for (const item of parsed.items) {
      if (!isRecord(item) || typeof item.plantId !== 'string') return null;
      if (item.kind !== 'water' && item.kind !== 'fertilize') return null;
      if (item.action !== 'done' && item.action !== 'snooze') return null;
      if (typeof item.at !== 'string') return null;
      items.push({
        plantId: item.plantId,
        kind: item.kind,
        action: item.action,
        at: item.at,
        by: typeof item.by === 'string' ? item.by : 'Sitter',
      });
    }
    return {
      v: 1,
      kind: 'report',
      by: typeof parsed.by === 'string' ? parsed.by : 'Sitter',
      items,
    };
  } catch {
    return null;
  }
}

export function sitterLinkExpired(payload: SitterPayload, today: string): boolean {
  return Boolean(payload.expiresAt && payload.expiresAt < today);
}

export function plantsToSitterCards(plants: Plant[], photos: Record<string, string> = {}): SitterPlantCard[] {
  return plants.map((p) => ({
    id: p.id,
    name: p.name,
    room: p.room,
    notes: p.notes,
    waterEveryDays: p.waterEveryDays,
    fertilizeEveryDays: p.fertilizeEveryDays,
    lastWateredAt: p.lastWateredAt,
    lastFertilizedAt: p.lastFertilizedAt,
    waterSnoozeUntil: p.waterSnoozeUntil,
    fertilizeSnoozeUntil: p.fertilizeSnoozeUntil,
    photo: photos[p.id],
  }));
}

export function readHashParam(hash: string, key: string): string | null {
  const clean = hash.startsWith('#') ? hash.slice(1) : hash;
  const params = new URLSearchParams(clean);
  const value = params.get(key);
  return value && value.trim() ? value.trim() : null;
}

export function buildSitterUrl(origin: string, encoded: string): string {
  return `${origin.replace(/\/$/, '')}/sitter#s=${encoded}`;
}

export function buildReportUrl(origin: string, encoded: string): string {
  return `${origin.replace(/\/$/, '')}/shelf#r=${encoded}`;
}
