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

export function todayIso(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.slice(0, 10).split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1);
  dt.setDate(dt.getDate() + days);
  return todayIso(dt);
}

export function daysBetween(fromIso: string, toIso: string): number {
  const [y1, m1, d1] = fromIso.slice(0, 10).split('-').map(Number);
  const [y2, m2, d2] = toIso.slice(0, 10).split('-').map(Number);
  const a = Date.UTC(y1, (m1 || 1) - 1, d1 || 1);
  const b = Date.UTC(y2, (m2 || 1) - 1, d2 || 1);
  return Math.round((b - a) / 86400000);
}

export function formatDay(isoDate: string): string {
  const [y, m, d] = isoDate.slice(0, 10).split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1);
  return dt.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

export function nextDueDate(
  lastAt: string | null,
  everyDays: number,
  snoozeUntil: string | null,
  today: string
): string {
  const scheduled = lastAt ? addDays(lastAt.slice(0, 10), everyDays) : today;
  if (snoozeUntil && snoozeUntil > scheduled) return snoozeUntil;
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
  if (!due) return 'none';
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
  return Boolean(plant.lastWateredAt && plant.lastWateredAt.slice(0, 10) === today);
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function emptyShelf(): ShelfState {
  return { version: 1, plants: [], events: [], sitterLinks: [], undo: null };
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
    createdAt: now.toISOString(),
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
  if (!plant) return state;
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
  if (!plant) return state;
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
  // If already overdue before the trip, the first trip day inherits it.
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
