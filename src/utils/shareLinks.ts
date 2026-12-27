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
const MAX_REPORT_ITEMS = 200;
const MIN_CARE_TIMESTAMP_MS = Date.UTC(2020, 0, 1);
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2}))?$/;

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

/**
 * Strictly validate an ISO-8601 care timestamp and reject invalid calendar dates,
 * pre-2020 dates, and any future date relative to nowMs.
 */
export function parseCareTimestamp(raw: unknown, nowMs = Date.now()): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }

  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) return null;
  }

  const normalizedInput = match[4] === undefined ? `${trimmed}T12:00:00.000Z` : trimmed;
  const ms = Date.parse(normalizedInput);
  if (!Number.isFinite(ms)) return null;
  if (ms < MIN_CARE_TIMESTAMP_MS) return null;
  if (ms > nowMs) return null;

  return new Date(ms).toISOString();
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
        waterEveryDays: typeof item.waterEveryDays === 'number' && Number.isFinite(item.waterEveryDays) ? Math.max(1, Math.round(item.waterEveryDays)) : 7,
        fertilizeEveryDays: typeof item.fertilizeEveryDays === 'number' && Number.isFinite(item.fertilizeEveryDays) && item.fertilizeEveryDays > 0 ? Math.round(item.fertilizeEveryDays) : null,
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

export function decodeCareReport(raw: string, nowMs = Date.now()): CareReportPayload | null {
  if (!raw || raw.length > MAX_LINK_CHARS) return null;
  try {
    const parsed = JSON.parse(fromBase64Url(raw)) as unknown;
    if (!isRecord(parsed) || parsed.v !== 1 || parsed.kind !== 'report') return null;
    if (!Array.isArray(parsed.items) || parsed.items.length > MAX_REPORT_ITEMS) return null;
    const defaultBy = typeof parsed.by === 'string' && parsed.by.trim() ? parsed.by.trim().slice(0, 60) : 'Sitter';
    const items: CareReportItem[] = [];
    for (const item of parsed.items) {
      if (!isRecord(item) || typeof item.plantId !== 'string' || !item.plantId.trim()) return null;
      if (item.kind !== 'water' && item.kind !== 'fertilize') return null;
      if (item.action !== 'done' && item.action !== 'snooze') return null;
      const validAt = parseCareTimestamp(item.at, nowMs);
      if (!validAt) return null;
      items.push({
        plantId: item.plantId.trim(),
        kind: item.kind,
        action: item.action,
        at: validAt,
        by: typeof item.by === 'string' && item.by.trim() ? item.by.trim().slice(0, 60) : defaultBy,
      });
    }
    return {
      v: 1,
      kind: 'report',
      by: defaultBy,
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
