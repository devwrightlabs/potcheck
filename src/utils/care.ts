import { parseCareTimestamp, type CareReportItem, type CareReportPayload } from './shareLinks';

export type CareKind = 'water' | 'fertilize';

export interface CareEvent {
  id: string;
  plantId: string;
  kind: CareKind;
  action: 'done' | 'snooze';
  at: string;
  by: string;
  note?: string;
}

export interface Plant {
  id: string;
  name: string;
  room: string;
  photoId?: string;
  waterEveryDays: number;
  fertilizeEveryDays: number | null;
  lastWateredAt: string | null;
  lastFertilizedAt: string | null;
  waterSnoozeUntil: string | null;
  fertilizeSnoozeUntil: string | null;
  notes: string;
  createdAt: string;
}

export interface UndoBatch {
  expiresAtMs: number;
  plantSnapshots: Plant[];
  eventIds: string[];
  label: string;
}

export interface SitterLinkRecord {
  id: string;
  label: string;
  createdAt: string;
  expiresAt: string;
}

export interface ShelfState {
  version: 1;
  plants: Plant[];
  events: CareEvent[];
  sitterLinks: SitterLinkRecord[];
  undo: UndoBatch | null;
}

export const FREE_PLANT_LIMIT = 8;
export const FREE_SITTER_LINK_LIMIT = 1;
export const UNDO_WINDOW_MS = 5 * 60 * 1000;
export const SNOOZE_DAYS = 2;

const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})/;

function parseIsoDateParts(isoDate: unknown): [number, number, number] | null {
  if (typeof isoDate !== 'string') return null;
  const match = ISO_DATE_PREFIX_RE.exec(isoDate.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    return null;
  }
  return [y, m, d];
}

export function todayIso(now = new Date()): string {
  const safe = Number.isFinite(now.getTime()) ? now : new Date();
  const y = safe.getFullYear();
  const m = String(safe.getMonth() + 1).padStart(2, '0');
  const d = String(safe.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDays(isoDate: string, days: number): string {
  const parts = parseIsoDateParts(isoDate);
  if (!parts) return todayIso();
  const [y, m, d] = parts;
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + (Number.isFinite(days) ? days : 0));
  return todayIso(dt);
}

export function daysBetween(fromIso: string, toIso: string): number {
  const p1 = parseIsoDateParts(fromIso);
  const p2 = parseIsoDateParts(toIso);
  if (!p1 || !p2) return 0;
  const a = Date.UTC(p1[0], p1[1] - 1, p1[2]);
  const b = Date.UTC(p2[0], p2[1] - 1, p2[2]);
  return Math.round((b - a) / 86400000);
}

export function formatDay(isoDate: string): string {
  const parts = parseIsoDateParts(isoDate);
  if (!parts) return 'Unknown date';
  const [y, m, d] = parts;
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

export function nextDueDate(
  lastAt: string | null,
  everyDays: number,
  snoozeUntil: string | null,
  today: string
): string {
  const safeEvery = Number.isFinite(everyDays) && everyDays > 0 ? Math.round(everyDays) : 7;
  const validLast = lastAt && parseIsoDateParts(lastAt) ? lastAt.slice(0, 10) : null;
  const scheduled = validLast ? addDays(validLast, safeEvery) : today;
  const validSnooze = snoozeUntil && parseIsoDateParts(snoozeUntil) ? snoozeUntil.slice(0, 10) : null;
  if (validSnooze && validSnooze > scheduled) return validSnooze;
  return scheduled;
}

export function waterDueDate(plant: Plant, today: string): string {
  return nextDueDate(plant.lastWateredAt, plant.waterEveryDays, plant.waterSnoozeUntil, today);
}

export function fertilizeDueDate(plant: Plant, today: string): string | null {
  if (!plant.fertilizeEveryDays || plant.fertilizeEveryDays <= 0) return null;
  return nextDueDate(
    plant.lastFertilizedAt,
    plant.fertilizeEveryDays,
    plant.fertilizeSnoozeUntil,
    today
  );
}

export type DueStatus = 'overdue' | 'due' | 'soon' | 'ok' | 'none';

export function dueStatus(due: string | null, today: string): DueStatus {
  if (!due || !parseIsoDateParts(due)) return 'none';
  if (due < today) return 'overdue';
  if (due === today) return 'due';
  if (daysBetween(today, due) <= 2) return 'soon';
  return 'ok';
}

export function isWaterDue(plant: Plant, today: string): boolean {
  const status = dueStatus(waterDueDate(plant, today), today);
  return status === 'due' || status === 'overdue';
}

export function isFertilizeDue(plant: Plant, today: string): boolean {
  const status = dueStatus(fertilizeDueDate(plant, today), today);
  return status === 'due' || status === 'overdue';
}

export function wateredToday(plant: Plant, today: string): boolean {
  return Boolean(plant.lastWateredAt && parseIsoDateParts(plant.lastWateredAt) && plant.lastWateredAt.slice(0, 10) === today);
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function emptyShelf(): ShelfState {
  return { version: 1, plants: [], events: [], sitterLinks: [], undo: null };
}

function safeTimestampOrNull(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms) || !parseIsoDateParts(raw)) return null;
  return new Date(ms).toISOString();
}

function safeIsoDayOrNull(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const parts = parseIsoDateParts(raw);
  if (!parts) return null;
  return `${String(parts[0]).padStart(4, '0')}-${String(parts[1]).padStart(2, '0')}-${String(parts[2]).padStart(2, '0')}`;
}

export function sanitizeShelfState(raw: unknown): ShelfState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyShelf();
  const parsed = raw as Partial<ShelfState>;
  const plants: Plant[] = [];
  if (Array.isArray(parsed.plants)) {
    for (const item of parsed.plants) {
      if (!item || typeof item !== 'object') continue;
      const p = item as Partial<Plant>;
      if (typeof p.id !== 'string' || !p.id.trim() || typeof p.name !== 'string' || !p.name.trim()) continue;
      const waterEvery = typeof p.waterEveryDays === 'number' && Number.isFinite(p.waterEveryDays) ? Math.max(1, Math.round(p.waterEveryDays)) : 7;
      const fertEvery =
        typeof p.fertilizeEveryDays === 'number' && Number.isFinite(p.fertilizeEveryDays) && p.fertilizeEveryDays > 0
          ? Math.round(p.fertilizeEveryDays)
          : null;
      plants.push({
        id: p.id.trim(),
        name: p.name.trim(),
        room: typeof p.room === 'string' && p.room.trim() ? p.room.trim() : 'Shelf',
        photoId: typeof p.photoId === 'string' && p.photoId.trim() ? p.photoId.trim() : undefined,
        waterEveryDays: waterEvery,
        fertilizeEveryDays: fertEvery,
        lastWateredAt: safeTimestampOrNull(p.lastWateredAt),
        lastFertilizedAt: safeTimestampOrNull(p.lastFertilizedAt),
        waterSnoozeUntil: safeIsoDayOrNull(p.waterSnoozeUntil),
        fertilizeSnoozeUntil: safeIsoDayOrNull(p.fertilizeSnoozeUntil),
        notes: typeof p.notes === 'string' ? p.notes : '',
        createdAt: safeTimestampOrNull(p.createdAt) ?? new Date().toISOString(),
      });
    }
  }

  const events: CareEvent[] = [];
  if (Array.isArray(parsed.events)) {
    for (const item of parsed.events) {
      if (!item || typeof item !== 'object') continue;
      const e = item as Partial<CareEvent>;
      const validAt = safeTimestampOrNull(e.at);
      if (typeof e.id !== 'string' || typeof e.plantId !== 'string' || !validAt) continue;
      if (e.kind !== 'water' && e.kind !== 'fertilize') continue;
      if (e.action !== 'done' && e.action !== 'snooze') continue;
      events.push({
        id: e.id,
        plantId: e.plantId,
        kind: e.kind,
        action: e.action,
        at: validAt,
        by: typeof e.by === 'string' && e.by.trim() ? e.by.trim() : 'Household',
        note: typeof e.note === 'string' ? e.note : undefined,
      });
    }
  }

  const sitterLinks: SitterLinkRecord[] = [];
  if (Array.isArray(parsed.sitterLinks)) {
    for (const item of parsed.sitterLinks) {
      if (!item || typeof item !== 'object') continue;
      const l = item as Partial<SitterLinkRecord>;
      if (typeof l.id !== 'string' || typeof l.label !== 'string') continue;
      sitterLinks.push({
        id: l.id,
        label: l.label,
        createdAt: safeTimestampOrNull(l.createdAt) ?? new Date().toISOString(),
        expiresAt: safeIsoDayOrNull(l.expiresAt) ?? todayIso(),
      });
    }
  }

  let undo: UndoBatch | null = null;
  if (parsed.undo && typeof parsed.undo === 'object' && !Array.isArray(parsed.undo)) {
    const u = parsed.undo as Partial<UndoBatch>;
    if (
      typeof u.expiresAtMs === 'number' &&
      Number.isFinite(u.expiresAtMs) &&
      Array.isArray(u.plantSnapshots) &&
      Array.isArray(u.eventIds) &&
      typeof u.label === 'string'
    ) {
      undo = {
        expiresAtMs: u.expiresAtMs,
        plantSnapshots: sanitizeShelfState({ plants: u.plantSnapshots }).plants,
        eventIds: u.eventIds.filter((id): id is string => typeof id === 'string'),
        label: u.label,
      };
    }
  }

  return { version: 1, plants, events, sitterLinks, undo };
}

export function addPlant(
  state: ShelfState,
  input: {
    name: string;
    room: string;
    waterEveryDays: number;
    fertilizeEveryDays: number | null;
    notes?: string;
    photoId?: string;
  },
  now = new Date()
): ShelfState {
  const safeNow = Number.isFinite(now.getTime()) ? now : new Date();
  const plant: Plant = {
    id: newId('plant'),
    name: input.name.trim(),
    room: input.room.trim() || 'Shelf',
    photoId: input.photoId,
    waterEveryDays: Math.max(1, Math.round(input.waterEveryDays)),
    fertilizeEveryDays:
      input.fertilizeEveryDays && input.fertilizeEveryDays > 0
        ? Math.round(input.fertilizeEveryDays)
        : null,
    lastWateredAt: null,
    lastFertilizedAt: null,
    waterSnoozeUntil: null,
    fertilizeSnoozeUntil: null,
    notes: (input.notes || '').trim(),
    createdAt: safeNow.toISOString(),
  };
  return { ...state, plants: [...state.plants, plant] };
}

export function updatePlant(state: ShelfState, plantId: string, patch: Partial<Plant>): ShelfState {
  return {
    ...state,
    plants: state.plants.map((p) => (p.id === plantId ? { ...p, ...patch, id: p.id } : p)),
  };
}

export function removePlant(state: ShelfState, plantId: string): ShelfState {
  return {
    ...state,
    plants: state.plants.filter((p) => p.id !== plantId),
    events: state.events.filter((e) => e.plantId !== plantId),
  };
}

export function logCare(
  state: ShelfState,
  plantId: string,
  kind: CareKind,
  by: string,
  now = new Date()
): ShelfState {
  const plant = state.plants.find((p) => p.id === plantId);
  if (!plant || !Number.isFinite(now.getTime())) return state;
  const event: CareEvent = {
    id: newId('care'),
    plantId,
    kind,
    action: 'done',
    at: now.toISOString(),
    by: by.trim() || 'Household',
  };
  const plants = state.plants.map((p) => {
    if (p.id !== plantId) return p;
    if (kind === 'water') {
      return { ...p, lastWateredAt: event.at, waterSnoozeUntil: null };
    }
    return { ...p, lastFertilizedAt: event.at, fertilizeSnoozeUntil: null };
  });
  return { ...state, plants, events: [event, ...state.events] };
}

export function snoozeCare(
  state: ShelfState,
  plantId: string,
  kind: CareKind,
  by: string,
  now = new Date(),
  days = SNOOZE_DAYS
): ShelfState {
  const plant = state.plants.find((p) => p.id === plantId);
  if (!plant || !Number.isFinite(now.getTime())) return state;
  const until = addDays(todayIso(now), days);
  const event: CareEvent = {
    id: newId('care'),
    plantId,
    kind,
    action: 'snooze',
    at: now.toISOString(),
    by: by.trim() || 'Household',
    note: 'Soil still damp',
  };
  const plants = state.plants.map((p) => {
    if (p.id !== plantId) return p;
    if (kind === 'water') return { ...p, waterSnoozeUntil: until };
    return { ...p, fertilizeSnoozeUntil: until };
  });
  return { ...state, plants, events: [event, ...state.events] };
}

function careEventFingerprint(item: { plantId: string; kind: CareKind; action: 'done' | 'snooze'; at: string }): string {
  const ms = Date.parse(item.at);
  const norm = Number.isFinite(ms) ? new Date(ms).toISOString() : item.at;
  return `${item.plantId}|${item.kind}|${item.action}|${norm}`;
}

export interface CareReportPreviewItem {
  item: CareReportItem;
  plantName: string;
  room: string;
  advancesLatestDate: boolean;
}

export interface CareReportPreview {
  by: string;
  applicable: CareReportPreviewItem[];
  skippedDuplicates: number;
  skippedUnknownPlants: number;
  skippedInvalid: number;
}

/**
 * Preview a decoded sitter report against the current shelf without mutating state.
 * Validates timestamps, rejects future dates, deduplicates against existing events and
 * within the report itself, and indicates whether each item advances a plant's latest care date.
 */
export function previewCareReport(
  state: ShelfState,
  report: CareReportPayload,
  nowMs = Date.now()
): CareReportPreview {
  const plantById = new Map(state.plants.map((p) => [p.id, p]));
  const seen = new Set(state.events.map((e) => careEventFingerprint(e)));
  const applicable: CareReportPreviewItem[] = [];
  let skippedDuplicates = 0;
  let skippedUnknownPlants = 0;
  let skippedInvalid = 0;

  for (const rawItem of report.items) {
    const validAt = parseCareTimestamp(rawItem.at, nowMs);
    if (!validAt) {
      skippedInvalid += 1;
      continue;
    }
    const plant = plantById.get(rawItem.plantId);
    if (!plant) {
      skippedUnknownPlants += 1;
      continue;
    }
    const normalizedItem: CareReportItem = { ...rawItem, at: validAt };
    const fp = careEventFingerprint(normalizedItem);
    if (seen.has(fp)) {
      skippedDuplicates += 1;
      continue;
    }
    seen.add(fp);

    const itemMs = Date.parse(validAt);
    const existingLatest = rawItem.kind === 'water' ? plant.lastWateredAt : plant.lastFertilizedAt;
    const existingMs = existingLatest ? Date.parse(existingLatest) : NaN;
    let advancesLatestDate = false;
    if (rawItem.action === 'done') {
      advancesLatestDate = !Number.isFinite(existingMs) || itemMs > existingMs;
    } else {
      const until = addDays(todayIso(new Date(itemMs)), SNOOZE_DAYS);
      const existingSnooze = rawItem.kind === 'water' ? plant.waterSnoozeUntil : plant.fertilizeSnoozeUntil;
      const alreadyCaredAfter = Number.isFinite(existingMs) && existingMs > itemMs;
      advancesLatestDate = !alreadyCaredAfter && (!existingSnooze || until > existingSnooze);
    }

    applicable.push({
      item: normalizedItem,
      plantName: plant.name,
      room: plant.room,
      advancesLatestDate,
    });
  }

  return {
    by: report.by,
    applicable,
    skippedDuplicates,
    skippedUnknownPlants,
    skippedInvalid,
  };
}

/**
 * Apply a sitter care report safely after owner confirmation:
 * - Validates every timestamp and rejects future dates
 * - Ignores duplicate items (already in shelf events or repeated in report)
 * - Never moves a plant's latest care date backward
 * - Stores an UndoBatch so the owner can undo the import within 5 minutes
 */
export function applyCareReport(
  state: ShelfState,
  report: CareReportPayload,
  now = new Date()
): { state: ShelfState; appliedCount: number; skippedDuplicates: number } {
  const nowMs = Number.isFinite(now.getTime()) ? now.getTime() : Date.now();
  const preview = previewCareReport(state, report, nowMs);
  if (preview.applicable.length === 0) {
    return { state, appliedCount: 0, skippedDuplicates: preview.skippedDuplicates };
  }

  const affectedIds = new Set(preview.applicable.map((a) => a.item.plantId));
  const plantSnapshots = state.plants.filter((p) => affectedIds.has(p.id)).map((p) => ({ ...p }));
  const plantsById = new Map(state.plants.map((p) => [p.id, { ...p }]));
  const addedEvents: CareEvent[] = [];

  for (const entry of preview.applicable) {
    const { item } = entry;
    const plant = plantsById.get(item.plantId);
    if (!plant) continue;
    const itemMs = Date.parse(item.at);
    const event: CareEvent = {
      id: newId('care'),
      plantId: item.plantId,
      kind: item.kind,
      action: item.action,
      at: item.at,
      by: item.by.trim() || report.by || 'Sitter',
      ...(item.action === 'snooze' ? { note: 'Soil still damp' } : {}),
    };
    addedEvents.push(event);

    if (item.action === 'done') {
      if (item.kind === 'water') {
        const existingMs = plant.lastWateredAt ? Date.parse(plant.lastWateredAt) : NaN;
        if (!Number.isFinite(existingMs) || itemMs > existingMs) {
          plant.lastWateredAt = item.at;
          if (!plant.waterSnoozeUntil || item.at.slice(0, 10) >= plant.waterSnoozeUntil) {
            plant.waterSnoozeUntil = null;
          }
        }
      } else {
        const existingMs = plant.lastFertilizedAt ? Date.parse(plant.lastFertilizedAt) : NaN;
        if (!Number.isFinite(existingMs) || itemMs > existingMs) {
          plant.lastFertilizedAt = item.at;
          if (!plant.fertilizeSnoozeUntil || item.at.slice(0, 10) >= plant.fertilizeSnoozeUntil) {
            plant.fertilizeSnoozeUntil = null;
          }
        }
      }
    } else {
      const until = addDays(todayIso(new Date(itemMs)), SNOOZE_DAYS);
      if (item.kind === 'water') {
        const existingMs = plant.lastWateredAt ? Date.parse(plant.lastWateredAt) : NaN;
        const alreadyWateredAfter = Number.isFinite(existingMs) && existingMs > itemMs;
        if (!alreadyWateredAfter && (!plant.waterSnoozeUntil || until > plant.waterSnoozeUntil)) {
          plant.waterSnoozeUntil = until;
        }
      } else {
        const existingMs = plant.lastFertilizedAt ? Date.parse(plant.lastFertilizedAt) : NaN;
        const alreadyFertAfter = Number.isFinite(existingMs) && existingMs > itemMs;
        if (!alreadyFertAfter && (!plant.fertilizeSnoozeUntil || until > plant.fertilizeSnoozeUntil)) {
          plant.fertilizeSnoozeUntil = until;
        }
      }
    }
  }

  const nextPlants = state.plants.map((p) => plantsById.get(p.id) ?? p);
  const undo: UndoBatch = {
    expiresAtMs: nowMs + UNDO_WINDOW_MS,
    plantSnapshots,
    eventIds: addedEvents.map((e) => e.id),
    label: `Imported ${addedEvents.length} care update${addedEvents.length === 1 ? '' : 's'} from ${report.by}`,
  };

  return {
    state: {
      ...state,
      plants: nextPlants,
      events: [...addedEvents.reverse(), ...state.events],
      undo,
    },
    appliedCount: addedEvents.length,
    skippedDuplicates: preview.skippedDuplicates,
  };
}

export function waterAllDue(
  state: ShelfState,
  by: string,
  now = new Date()
): { state: ShelfState; wateredIds: string[] } {
  const today = todayIso(now);
  const due = state.plants.filter((p) => isWaterDue(p, today));
  if (due.length === 0) return { state, wateredIds: [] };
  const snapshots = due.map((p) => ({ ...p }));
  let next = state;
  const eventIds: string[] = [];
  for (const plant of due) {
    const before = next.events.length;
    next = logCare(next, plant.id, 'water', by, now);
    const added = next.events[0];
    if (added && next.events.length === before + 1) eventIds.push(added.id);
  }
  const undo: UndoBatch = {
    expiresAtMs: now.getTime() + UNDO_WINDOW_MS,
    plantSnapshots: snapshots,
    eventIds,
    label: `Watered ${due.length} due plant${due.length === 1 ? '' : 's'}`,
  };
  return { state: { ...next, undo }, wateredIds: due.map((p) => p.id) };
}

export function undoWaterAll(state: ShelfState, nowMs = Date.now()): ShelfState {
  const undo = state.undo;
  if (!undo || nowMs > undo.expiresAtMs) return { ...state, undo: null };
  const snap = new Map(undo.plantSnapshots.map((p) => [p.id, p]));
  return {
    ...state,
    plants: state.plants.map((p) => snap.get(p.id) ?? p),
    events: state.events.filter((e) => !undo.eventIds.includes(e.id)),
    undo: null,
  };
}

export function undoStillAvailable(state: ShelfState, nowMs = Date.now()): boolean {
  return Boolean(state.undo && nowMs <= state.undo.expiresAtMs);
}

export function canAddPlant(state: ShelfState, unlimited: boolean): boolean {
  return unlimited || state.plants.length < FREE_PLANT_LIMIT;
}

export function canCreateSitterLink(state: ShelfState, unlimited: boolean): boolean {
  return unlimited || state.sitterLinks.length < FREE_SITTER_LINK_LIMIT;
}

export interface TripTask {
  plantId: string;
  plantName: string;
  room: string;
  kind: CareKind;
}

export interface TripDay {
  date: string;
  tasks: TripTask[];
}

/**
 * Standout feature: project watering and fertilizing dates across a trip
 * so the sitter gets a day-by-day plan instead of a static shelf.
 */
export function planTripCoverage(
  plants: Plant[],
  startDate: string,
  endDate: string,
  today: string
): TripDay[] {
  if (!startDate || !endDate || endDate < startDate) return [];
  const days: TripDay[] = [];
  let cursor = startDate;
  const guardLimit = 62;
  let guard = 0;
  while (cursor <= endDate && guard < guardLimit) {
    days.push({ date: cursor, tasks: [] });
    cursor = addDays(cursor, 1);
    guard += 1;
  }
  const byDate = new Map(days.map((d) => [d.date, d]));

  for (const plant of plants) {
    projectKind(plant, 'water', startDate, endDate, today, byDate);
    if (plant.fertilizeEveryDays && plant.fertilizeEveryDays > 0) {
      projectKind(plant, 'fertilize', startDate, endDate, today, byDate);
    }
  }
  return days;
}

function projectKind(
  plant: Plant,
  kind: CareKind,
  startDate: string,
  endDate: string,
  today: string,
  byDate: Map<string, TripDay>
) {
  const every = kind === 'water' ? plant.waterEveryDays : plant.fertilizeEveryDays || 0;
  if (every <= 0) return;
  let due =
    kind === 'water'
      ? waterDueDate(plant, today)
      : fertilizeDueDate(plant, today) || today;
  if (due < startDate) due = startDate;
  let steps = 0;
  while (due <= endDate && steps < 40) {
    if (due >= startDate) {
      byDate.get(due)?.tasks.push({
        plantId: plant.id,
        plantName: plant.name,
        room: plant.room,
        kind,
      });
    }
    due = addDays(due, every);
    steps += 1;
  }
}

export function tripTaskCount(days: TripDay[]): number {
  return days.reduce((n, d) => n + d.tasks.length, 0);
}

export function plantsDueTwice(days: TripDay[], kind: CareKind = 'water'): string[] {
  const counts = new Map<string, number>();
  for (const day of days) {
    for (const task of day.tasks) {
      if (task.kind !== kind) continue;
      counts.set(task.plantName, (counts.get(task.plantName) || 0) + 1);
    }
  }
  return [...counts.entries()].filter(([, n]) => n >= 2).map(([name]) => name);
}

export function buildIcs(days: TripDay[], calendarName = 'PotCheck trip'): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//DevWright Labs//PotCheck//EN',
    'CALSCALE:GREGORIAN',
    `X-WR-CALNAME:${calendarName}`,
  ];
  for (const day of days) {
    if (day.tasks.length === 0) continue;
    const stamp = day.date.replace(/-/g, '');
    const summary = day.tasks
      .map((t) => `${t.kind === 'water' ? 'Water' : 'Fertilize'} ${t.plantName}`)
      .join(', ');
    lines.push(
      'BEGIN:VEVENT',
      `UID:potcheck-${stamp}-${day.tasks.length}@devwrightlabs`,
      `DTSTAMP:${stamp}T090000Z`,
      `DTSTART;VALUE=DATE:${stamp}`,
      `SUMMARY:${escapeIcs(summary)}`,
      'END:VEVENT'
    );
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}

function escapeIcs(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
}

export function groupByRoom(plants: Plant[]): { room: string; plants: Plant[] }[] {
  const map = new Map<string, Plant[]>();
  for (const plant of plants) {
    const room = plant.room || 'Shelf';
    const list = map.get(room) ?? [];
    list.push(plant);
    map.set(room, list);
  }
  return [...map.entries()].map(([room, grouped]) => ({ room, plants: grouped }));
}
