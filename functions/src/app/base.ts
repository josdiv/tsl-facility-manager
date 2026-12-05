/**
 * The app's functions on the dashboard's database, (default)
 * (docs/default-db-migration-plan.md). The app reads and writes the
 * dashboard's own collections in their own formats; app-only records live in
 * collections starting with app_.
 */
import { getStorage, getDownloadURL } from 'firebase-admin/storage';
import { FieldValue, Firestore, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { CallableRequest, HttpsError } from 'firebase-functions/v2/https';
import { auth } from '../common';

export { auth };

/** The dashboard's database. */
export const db: Firestore = getFirestore();
export const REGION = 'europe-west1';
export const serverTime = FieldValue.serverTimestamp;

/**
 * Whether these functions manage sign-in accounts for dashboard staff. Off
 * while the bridge (src/bridge) still does it, so the two never race on a
 * password change; on at the switch-over (APP_MANAGES_ACCOUNTS=true in
 * functions/.env).
 */
export const managesAccounts = () => process.env.APP_MANAGES_ACCOUNTS === 'true';

// ------------------------------------------------------------ formats

const LAGOS_MS = 60 * 60 * 1000;
const pad = (n: number) => String(n).padStart(2, '0');

/** A moment as the dashboard writes it, in Lagos time: "2026-12-05", "14:05:09", "14:05". */
export function lagosParts(t: Timestamp | Date) {
  const ms = t instanceof Timestamp ? t.toMillis() : t.getTime();
  const d = new Date(ms + LAGOS_MS);
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const hhmm = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return { date, time: `${hhmm}:${pad(d.getUTCSeconds())}`, hhmm };
}

/** The dashboard's work order statuses. "Rejected" is work sent back for correction. */
export const Status = {
  open: 'Open',
  inProgress: 'In Progress',
  pendingReview: 'Pending Review',
  rejected: 'Rejected',
  completed: 'Completed',
  cancelled: 'Cancelled',
} as const;

/** Statuses after which nothing more happens to a job. */
export const FINISHED: string[] = [Status.completed, Status.cancelled];

/** What the dashboard calls each person's role in history entries. */
export const ROLE_LABEL: Record<string, string> = {
  client: 'Client', staff: 'Staff', supervisor: 'Supervisor', admin: 'Admin',
};

/** A required, trimmed string between min and max characters. */
export function text(value: unknown, field: string, min = 1, max = 4000): string {
  if (typeof value !== 'string') throw new HttpsError('invalid-argument', `${field} is missing.`);
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) {
    throw new HttpsError('invalid-argument', `${field} must be ${min} to ${max} characters.`);
  }
  return trimmed;
}

export const optionalText = (value: unknown, field: string, max: number): string | null =>
  value == null || (typeof value === 'string' && !value.trim()) ? null : text(value, field, 1, max);

/** A dashboard ID field: "" means none. */
export const idOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

// -------------------------------------------------------------- people

export type Role = 'staff' | 'supervisor' | 'client';

export interface Caller {
  uid: string;
  role: Role;
  name: string;
  /** Staff and supervisors' facility; null for clients. */
  locationId: string | null;
  onShift: boolean;
}

/** A dashboard role in the app's terms; null for roles the app doesn't use. */
export function appRole(dashboardRole: unknown): 'staff' | 'supervisor' | null {
  const r = String(dashboardRole ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (r === 'staff' || r === 'technician') return 'staff';
  if (r === 'supervisor' || r === 'facility_supervisor') return 'supervisor';
  return null;
}

/** Who is calling: a staff member or supervisor (app_profiles) or a client (client). */
export async function caller(request: CallableRequest, roles?: Role[]): Promise<Caller> {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Please sign in again.');
  const [profile, client] = await Promise.all([
    db.doc(`app_profiles/${uid}`).get(),
    db.doc(`client/${uid}`).get(),
  ]);
  let who: Caller | null = null;
  const p = profile.data();
  if (p && p.status === 'active' && (p.role === 'staff' || p.role === 'supervisor')) {
    who = { uid, role: p.role, name: p.name ?? '', locationId: idOrNull(p.locationId), onShift: p.onShift === true };
  } else if (client.exists) {
    const c = client.data()!;
    who = { uid, role: 'client', name: c.contactName || c.clientName || '', locationId: null, onShift: false };
  }
  if (!who) throw new HttpsError('permission-denied', 'Your account is not active.');
  if (roles && !roles.includes(who.role)) {
    throw new HttpsError('permission-denied', 'You can’t do that with this account.');
  }
  return who;
}

export function requireOnShift(who: Caller) {
  if (who.role !== 'client' && !who.onShift) throw new HttpsError('failed-precondition', 'not-on-shift');
}

/** Active staff and supervisors with these IDs, by ID. */
export async function profiles(ids: (string | null)[]): Promise<Map<string, FirebaseFirestore.DocumentData>> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  const snaps = await Promise.all(wanted.map((id) => db.doc(`app_profiles/${id}`).get()));
  return new Map(snaps.filter((s) => s.exists).map((s) => [s.id, s.data()!]));
}

// -------------------------------------------------------------- photos

/**
 * Photos the app uploaded for a job, as links both the app and the
 * dashboard can open. They must be under
 * locations/{locationId}/workOrders/{folder}/{kind}/.
 */
export async function photoLinks(value: unknown, locationId: string, folder: string, kind: string, max: number): Promise<string[]> {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > max) {
    throw new HttpsError('invalid-argument', `Add up to ${max} photos.`);
  }
  const prefix = `locations/${locationId}/workOrders/${folder}/${kind}/`;
  for (const path of value) {
    if (typeof path !== 'string' || !path.startsWith(prefix) || path.slice(prefix.length).includes('/')) {
      throw new HttpsError('invalid-argument', 'A photo is in the wrong place.');
    }
  }
  return Promise.all((value as string[]).map(async (path) => {
    try {
      return await getDownloadURL(getStorage().bucket().file(path));
    } catch (e) {
      logger.warn(`photo ${path} not found: ${(e as Error).message}`);
      throw new HttpsError('failed-precondition', 'A photo didn’t finish uploading. Please try again.');
    }
  }));
}

/** The dashboard's history entry keeps up to four photos. */
export function photoFields(links: string[]) {
  const [photo1 = '', photo2 = '', photo3 = '', photo4 = ''] = links;
  return { photo1, photo2, photo3, photo4 };
}

// -------------------------------------------------------------- numbers

/**
 * The next free job number (WO-1013, …), inside a transaction. Skips any
 * number already used, so it can never overwrite a dashboard job.
 */
export async function nextWorkOrderRef(tx: FirebaseFirestore.Transaction, start = 1001): Promise<string> {
  const counter = db.doc('app_counters/workOrders');
  let next = ((await tx.get(counter)).data()?.next as number | undefined) ?? start;
  for (let tries = 0; tries < 50; tries++, next++) {
    const ref = `WO-${next}`;
    if (!(await tx.get(db.doc(`work_order/${ref}`))).exists) {
      tx.set(counter, { next: next + 1 }, { merge: true });
      return ref;
    }
  }
  throw new HttpsError('internal', 'Couldn’t number the job. Please try again.');
}

/** Whether the bridge to the old app database is still running. */
export const bridgeRunning = () => process.env.BRIDGE_ENABLED === 'true';

/**
 * While the bridge runs, app 1.0.x still numbers jobs from the old
 * database's counter (tsl-app counters/workOrders), and the bridge copies
 * jobs both ways by number. Numbering from a second counter here would hand
 * out the same numbers twice, and the bridge would copy one job over the
 * other. So until the switch-over, numbers come from that same counter,
 * skipping any number used in either database. Reserved in its own
 * transaction, before the job is written; a failed report leaves a gap.
 */
export async function reserveSharedWorkOrderRef(): Promise<string> {
  const old = getFirestore('tsl-app');
  const counter = old.doc('counters/workOrders');
  for (let attempt = 0; attempt < 5; attempt++) {
    const ref = await old.runTransaction(async (tx) => {
      let next = ((await tx.get(counter)).data()?.next as number | undefined) ?? 1001;
      for (let tries = 0; tries < 50; tries++, next++) {
        const candidate = `WO-${next}`;
        const [mine, theirs] = await Promise.all([
          tx.get(old.collection('workOrders').where('ref', '==', candidate).limit(1)),
          db.doc(`work_order/${candidate}`).get(),
        ]);
        if (mine.empty && !theirs.exists) {
          tx.set(counter, { next: next + 1 }, { merge: true });
          return candidate;
        }
      }
      return null;
    });
    if (ref) return ref;
  }
  throw new HttpsError('internal', 'Couldn’t number the job. Please try again.');
}
