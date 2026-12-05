import { logger } from 'firebase-functions';
import { getMessaging } from 'firebase-admin/messaging';
import { pushMessage } from '../push';
import { db, serverTime } from './base';

export interface Notice {
  kind: 'assigned' | 'returned' | 'sla_due' | 'submitted' | 'completed' | 'message' | 'requisition' | 'system';
  title: string;
  body: string;
  /** The job number, e.g. WO-1012 (also its document ID). */
  workOrderId?: string | null;
}

const DEAD_TOKEN = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

/**
 * An in-app notification for each person, and a push to each of their
 * phones. [except] (usually whoever caused it) is left out. Push is best
 * effort: the in-app notification is what counts.
 */
export async function notify(uids: (string | null | undefined)[], notice: Notice, except?: string | null) {
  const people = [...new Set(uids.filter((uid): uid is string => !!uid && uid !== except))];
  await Promise.all(people.map(async (uid) => {
    await db.collection(`app_notifications/${uid}/items`).add({
      kind: notice.kind,
      title: notice.title,
      body: notice.body,
      workOrderId: notice.workOrderId ?? null,
      // Older app versions read the number from here.
      workOrderRef: notice.workOrderId ?? null,
      createdAt: serverTime(),
      readAt: null,
    });
    const tokens = (await db.collection(`app_devices/${uid}/tokens`).get()).docs.map((d) => d.id);
    if (tokens.length === 0) return;
    try {
      const result = await getMessaging().sendEach(tokens.map((token) => pushMessage(token, {
        title: notice.title,
        body: notice.body,
        data: { kind: notice.kind, ...(notice.workOrderId ? { workOrderId: notice.workOrderId, workOrderRef: notice.workOrderId } : {}) },
      })));
      const dead = tokens.filter((_, i) => !result.responses[i].success && DEAD_TOKEN.has(result.responses[i].error?.code ?? ''));
      await Promise.all(dead.map((token) => db.doc(`app_devices/${uid}/tokens/${token}`).delete()));
    } catch (error) {
      logger.warn(`push to ${uid} failed: ${(error as Error).message}`);
    }
  }));
}

/** Active supervisors at a facility. */
export async function supervisorsAt(locationId: string | null): Promise<string[]> {
  if (!locationId) return [];
  const snap = await db.collection('app_profiles')
    .where('locationId', '==', locationId)
    .where('role', '==', 'supervisor')
    .where('status', '==', 'active')
    .get();
  return snap.docs.map((d) => d.id);
}

/** Who reviews a job: the supervisor named on it, or the facility's supervisors. */
export async function reviewersOf(order: FirebaseFirestore.DocumentData): Promise<string[]> {
  const named = typeof order.supervisedBy === 'string' && order.supervisedBy ? order.supervisedBy : null;
  return named ? [named] : supervisorsAt(order.locationId ?? null);
}
