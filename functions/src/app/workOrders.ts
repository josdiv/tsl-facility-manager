/**
 * Work orders, in the dashboard's own records: `work_order` (the job, its ID
 * is the job number), `workorder_status` (its history) and
 * `workorder_message` (its chat). Every change the app makes goes through a
 * function here, which writes the job and its history entry together.
 * Notifications come from [onWorkOrderWritten], so changes made in the
 * dashboard notify people too.
 */
import { randomBytes } from 'node:crypto';
import { GeoPoint, Timestamp } from 'firebase-admin/firestore';
import { onDocumentCreated, onDocumentWritten } from 'firebase-functions/v2/firestore';
import { CallableRequest, HttpsError, onCall } from 'firebase-functions/v2/https';
import { readPosition, requireOnSite } from '../geofence';
import {
  bridgeRunning, Caller, caller, db, FINISHED, idOrNull, lagosParts, nextWorkOrderRef, optionalText, photoFields,
  photoLinks, profiles, REGION, reserveSharedWorkOrderRef, requireOnShift, ROLE_LABEL, serverTime, Status, text,
} from './base';
import { Notice, notify, reviewersOf } from './notify';

type Doc = FirebaseFirestore.DocumentData;
const DAY_MS = 24 * 60 * 60 * 1000;

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** A facility's position and radius; the dashboard has one "longitute". */
export function siteOf(location: Doc): { latitude: number; longitude: number; radiusM: number } | null {
  const latitude = num(location.latitude);
  const longitude = num(location.longitude) ?? num(location.longitute);
  const radiusM = num(location.radius) ?? 100;
  if (latitude == null || longitude == null || (latitude === 0 && longitude === 0)) return null;
  return { latitude, longitude, radiusM };
}

const isActive = (status: unknown) => String(status ?? 'Active').trim().toLowerCase() === 'active';

/** One entry in the dashboard's job history. */
export function historyEntry(
  workOrderId: string,
  actor: { id: string; name: string; role: string },
  description: string,
  comment = '',
  photos: string[] = [],
  at: Timestamp = Timestamp.now(),
) {
  const statusId = `STAT_app_${randomBytes(8).toString('hex')}`;
  return {
    id: statusId,
    data: {
      statusId,
      workOrderId,
      staffId: actor.id,
      statusDescription: description,
      statusComment: comment,
      others: actor.name,
      ...photoFields(photos),
      createdAt: at,
      createdBy: ROLE_LABEL[actor.role] ?? 'Staff',
      source: 'app',
    },
  };
}

const actorOf = (who: Caller) => ({ id: who.uid, name: who.name, role: who.role });

// ------------------------------------------------------------ reporting

/**
 * A client reports an issue from the facility they're standing at, or a
 * supervisor raises one at their own facility while clocked in (optionally
 * assigning a technician straight away). The app uploads the photos first,
 * under locations/{locationId}/workOrders/{uploadId}/report/, and the same
 * uploadId makes a repeated tap return the job already created.
 */
export const reportIssue = onCall({ region: REGION }, async (request) => {
  const who = await caller(request, ['client', 'supervisor']);
  const bySupervisor = who.role === 'supervisor';
  if (bySupervisor) requireOnShift(who);

  const data = request.data ?? {};
  const uploadId = text(data.uploadId ?? data.workOrderId, 'Upload ID', 10, 40);
  if (!/^[A-Za-z0-9]+$/.test(uploadId)) throw new HttpsError('invalid-argument', 'Bad upload ID.');
  const title = text(data.title, 'Title', 1, 200);
  const description = text(data.description, 'Description', 1, 4000);
  const locationId = text(data.locationId, 'Location', 1, 128);
  let zoneId = idOrNull(data.zoneId);
  const assetId = idOrNull(data.assetId);
  const position = readPosition(data.position);
  if (bySupervisor && locationId !== who.locationId) {
    throw new HttpsError('permission-denied', 'You can only raise work orders at your own facility.');
  }
  const assignedTo = bySupervisor ? idOrNull(data.assignedToId) : null;
  const attachments = await photoLinks(data.photos, locationId, uploadId, 'report', 4);
  const shared = bridgeRunning() ? await reserveSharedWorkOrderRef() : null;

  return db.runTransaction(async (tx) => {
    const repeat = await tx.get(db.collection('work_order').where('appUploadId', '==', uploadId).limit(1));
    if (!repeat.empty) {
      const done = repeat.docs[0];
      if (done.data().appReportedBy !== who.uid) throw new HttpsError('already-exists', 'Please try again.');
      return { id: done.id, ref: done.id };
    }
    const [location, asset, settings] = await Promise.all([
      tx.get(db.doc(`location/${locationId}`)),
      assetId ? tx.get(db.doc(`assets/${assetId}`)) : Promise.resolve(null),
      tx.get(db.doc('app_settings/public')),
    ]);
    const site = location.data();
    if (!site || !isActive(site.status)) {
      throw new HttpsError('permission-denied', 'You can’t report issues for that facility.');
    }
    // The App Review demo facility only takes reports from review accounts.
    const reviewOnly = (settings.data()?.reviewFacilityIds as string[] | undefined) ?? [];
    const reviewers = (settings.data()?.reviewAccountIds as string[] | undefined) ?? [];
    if (reviewOnly.includes(locationId) && !reviewers.includes(who.uid)) {
      throw new HttpsError('permission-denied', 'You can’t report issues for that facility.');
    }
    // An asset belongs to a zone, and the zone to a facility.
    if (asset) {
      const a = asset.data();
      if (!a || !isActive(a.status)) throw new HttpsError('invalid-argument', 'That equipment isn’t at this facility.');
      zoneId = idOrNull(a.zoneId) ?? zoneId;
    }
    const zone = zoneId ? await tx.get(db.doc(`zone/${zoneId}`)) : null;
    if (zone && zone.data()?.locationId !== locationId) {
      throw new HttpsError('invalid-argument', asset ? 'That equipment isn’t at this facility.' : 'That zone isn’t at this facility.');
    }
    const siteManager = idOrNull(site.siteManager);
    const people = await profilesIn(tx, [assignedTo, bySupervisor ? null : siteManager]);
    const tech = assignedTo ? people.get(assignedTo) : undefined;
    if (assignedTo && (!tech || tech.role !== 'staff' || tech.status !== 'active' || tech.locationId !== locationId)) {
      throw new HttpsError('invalid-argument', 'That technician isn’t on your team at this facility.');
    }
    const manager = siteManager ? people.get(siteManager) : undefined;
    const supervisedBy = bySupervisor
      ? who.uid
      : manager?.role === 'supervisor' && manager.status === 'active' ? siteManager! : '';

    const geo = siteOf(site);
    if (!geo) throw new HttpsError('failed-precondition', 'no-site-position');
    const distanceM = requireOnSite(geo, geo.radiusM, position, data.position?.isMocked);

    const ref = shared ?? await nextWorkOrderRef(tx);
    if (shared && (await tx.get(db.doc(`work_order/${shared}`))).exists) {
      throw new HttpsError('aborted', 'Please try again.');
    }
    const now = Timestamp.now();
    const due = Timestamp.fromMillis(now.toMillis() + DAY_MS);
    const dueParts = lagosParts(due);
    tx.create(db.doc(`work_order/${ref}`), {
      workOrderId: ref,
      title,
      description,
      type: 'Client',
      priority: 'Medium',
      status: Status.open,
      locationId,
      assetId: asset ? asset.id : '',
      assignedTo: assignedTo ?? '',
      supervisedBy,
      dueDate: dueParts.date,
      dueTime: dueParts.hhmm,
      dueAt: due,
      attachments,
      // Who reported it: the client's `client` record. A supervisor raising
      // one isn't the client.
      clientId: bySupervisor ? '' : who.uid,
      clientName: bySupervisor ? '' : who.name,
      createdAt: now,
      createdBy: bySupervisor ? 'Supervisor' : 'Client',
      source: 'app',
      // App details the dashboard doesn't record.
      zoneId: zoneId ?? '',
      zoneName: zone?.data()?.name ?? '',
      assetName: asset ? (asset.data()!.equipmentName ?? asset.id) : '',
      locationName: site.name ?? '',
      assignedToName: tech?.name ?? '',
      supervisorName: bySupervisor ? who.name : manager?.name ?? '',
      reportedByName: who.name,
      reportGeo: new GeoPoint(position.latitude, position.longitude),
      reportDistanceM: distanceM,
      reportAccuracyM: Math.round(position.accuracyM),
      appUploadId: uploadId,
      appReportedBy: who.uid,
      workPhotos: [],
      returnPhotos: [],
      lastMessageAt: null,
      lastMessagePreview: null,
      updatedAt: now,
      updatedBy: who.uid,
    });
    const reported = historyEntry(ref, actorOf(who), 'Reported', description, attachments, now);
    tx.create(db.doc(`workorder_status/${reported.id}`), reported.data);
    if (tech) {
      const assigned = historyEntry(ref, actorOf(who), 'assigned', `Assigned to ${tech.name}`, [], Timestamp.fromMillis(now.toMillis() + 1));
      tx.create(db.doc(`workorder_status/${assigned.id}`), assigned.data);
    }
    return { id: ref, ref };
  });
});

/** Profiles read inside a transaction. */
async function profilesIn(tx: FirebaseFirestore.Transaction, ids: (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  const snaps = await Promise.all(wanted.map((id) => tx.get(db.doc(`app_profiles/${id}`))));
  return new Map(snaps.filter((s) => s.exists).map((s) => [s.id, s.data()!]));
}

// ---------------------------------------------------------- job actions

const isAssignee = (who: Caller, job: Doc) => who.role === 'staff' && job.assignedTo === who.uid;
/** The facility's supervisor, or the one the dashboard named on the job. */
const isReviewer = (who: Caller, job: Doc) =>
  who.role === 'supervisor' && (job.locationId === who.locationId || job.supervisedBy === who.uid);

interface Change {
  update: Doc;
  history: { description: string; comment?: string; photos?: string[] }[];
}

/**
 * Runs one job action: loads the job, lets [decide] check it and say what
 * changes, then writes the job and its history entries together.
 */
async function act(
  request: CallableRequest,
  roles: Caller['role'][],
  decide: (who: Caller, job: Doc, id: string, tx: FirebaseFirestore.Transaction) => Promise<Change>,
) {
  const who = await caller(request, roles);
  requireOnShift(who);
  const id = text(request.data?.workOrderId, 'Work order', 1, 64);
  await db.runTransaction(async (tx) => {
    const ref = db.doc(`work_order/${id}`);
    const job = (await tx.get(ref)).data();
    if (!job) throw new HttpsError('not-found', 'That job no longer exists.');
    const change = await decide(who, job, id, tx);
    const now = Timestamp.now();
    tx.update(ref, { ...change.update, updatedAt: now, updatedBy: who.uid });
    // One millisecond apart, so the dashboard lists them in order.
    for (const [i, h] of change.history.entries()) {
      const at = Timestamp.fromMillis(now.toMillis() + i);
      const entry = historyEntry(id, actorOf(who), h.description, h.comment ?? '', h.photos ?? [], at);
      tx.create(db.doc(`workorder_status/${entry.id}`), entry.data);
    }
  });
  return { ok: true };
}

const moved = (job: Doc, from: string[]) => {
  if (!from.includes(job.status)) {
    throw new HttpsError('failed-precondition', 'This job has moved on. Pull to refresh.');
  }
};

/** The technician starts the job. */
export const startWork = onCall({ region: REGION }, (request) =>
  act(request, ['staff'], async (who, job) => {
    if (!isAssignee(who, job)) throw new HttpsError('permission-denied', 'This job isn’t assigned to you.');
    moved(job, [Status.open]);
    return { update: { status: Status.inProgress, startedAt: Timestamp.now() }, history: [{ description: Status.inProgress }] };
  }));

/** The technician sends the finished work for review, with a note and photos. */
export const submitWork = onCall({ region: REGION }, async (request) => {
  const note = text(request.data?.note, 'Note', 1, 4000);
  return act(request, ['staff'], async (who, job, id) => {
    if (!isAssignee(who, job)) throw new HttpsError('permission-denied', 'This job isn’t assigned to you.');
    moved(job, [Status.inProgress, Status.rejected]);
    const photos = await photoLinks(request.data?.photos, job.locationId, id, 'work', 6);
    if (photos.length === 0) throw new HttpsError('invalid-argument', 'Add at least one photo of the work.');
    return {
      update: { status: Status.pendingReview, workNote: note, workPhotos: photos, submittedAt: Timestamp.now() },
      history: [{ description: Status.pendingReview, comment: note, photos }],
    };
  });
});

/** The supervisor confirms the work is done. */
export const confirmWork = onCall({ region: REGION }, async (request) => {
  const note = optionalText(request.data?.note, 'Note', 4000);
  return act(request, ['supervisor'], async (who, job, id) => {
    if (!isReviewer(who, job)) throw new HttpsError('permission-denied', 'You don’t supervise this job.');
    moved(job, [Status.pendingReview]);
    const photos = await photoLinks(request.data?.photos, job.locationId, id, 'inspection', 4);
    return {
      update: { status: Status.completed, inspectionNote: note, inspectionPhotos: photos, completedAt: Timestamp.now() },
      history: [{ description: Status.completed, comment: note ?? '', photos }],
    };
  });
});

const RETURN_REASONS = ['incomplete_finishing', 'not_satisfactory', 'safety_concern', 'wrong_resolution'];

/**
 * The supervisor sends the work back for correction, optionally to a
 * different technician.
 */
export const returnWork = onCall({ region: REGION }, async (request) => {
  const reason = request.data?.reason;
  if (!RETURN_REASONS.includes(reason)) throw new HttpsError('invalid-argument', 'Choose a reason.');
  const feedback = text(request.data?.feedback, 'Feedback', 1, 4000);
  const newTech = idOrNull(request.data?.assignedToId);
  return act(request, ['supervisor'], async (who, job, id, tx) => {
    if (!isReviewer(who, job)) throw new HttpsError('permission-denied', 'You don’t supervise this job.');
    moved(job, [Status.pendingReview]);
    const tech = newTech && newTech !== job.assignedTo ? await technicianAt(tx, newTech, job.locationId) : null;
    const photos = await photoLinks(request.data?.photos, job.locationId, id, 'return', 4);
    return {
      update: {
        status: Status.rejected, returnReason: reason, returnFeedback: feedback, returnPhotos: photos,
        returnedAt: Timestamp.now(),
        ...(tech ? { assignedTo: tech.id, assignedToName: tech.name } : {}),
      },
      history: [
        { description: 'Returned', comment: feedback, photos },
        ...(tech ? [{ description: 'assigned', comment: `Assigned to ${tech.name}` }] : []),
      ],
    };
  });
});

/** The supervisor assigns or reassigns the technician, and can add a note. */
export const assignWork = onCall({ region: REGION }, async (request) => {
  const techId = text(request.data?.assignedToId, 'Technician', 1, 128);
  const note = optionalText(request.data?.note, 'Note', 1000);
  return act(request, ['supervisor'], async (who, job, _id, tx) => {
    if (!isReviewer(who, job)) throw new HttpsError('permission-denied', 'You don’t supervise this job.');
    if (FINISHED.includes(job.status)) throw new HttpsError('failed-precondition', 'This job is finished.');
    if (job.assignedTo === techId) throw new HttpsError('failed-precondition', 'They’re already assigned.');
    const tech = await technicianAt(tx, techId, job.locationId);
    return {
      update: { assignedTo: tech.id, assignedToName: tech.name, assignmentNote: note },
      history: [{ description: 'assigned', comment: [`Assigned to ${tech.name}`, note].filter(Boolean).join(' · ') }],
    };
  });
});

async function technicianAt(tx: FirebaseFirestore.Transaction, id: string, locationId: string) {
  const p = (await tx.get(db.doc(`app_profiles/${id}`))).data();
  if (!p || p.role !== 'staff' || p.status !== 'active' || p.locationId !== locationId) {
    throw new HttpsError('invalid-argument', 'That technician isn’t on the team at this facility.');
  }
  return { id, name: String(p.name ?? '') };
}

// -------------------------------------------------------- notifications

export interface Planned {
  to: 'assignee' | 'client' | 'reviewers';
  notice: Notice;
}

/**
 * Who to tell about a change to a job, whether the app or the dashboard
 * made it. Pure, so it can be tested.
 */
export function noticesFor(before: Doc | undefined, after: Doc, names: { assignee: string; actor: string }): Planned[] {
  const id = String(after.workOrderId ?? '');
  const label = `${id} ${after.title ?? ''}`.trim();
  const where = after.zoneName || after.locationName || '';
  const out: Planned[] = [];
  const assignee = idOrNull(after.assignedTo);

  if (!before) {
    if (String(after.type).toUpperCase() === 'SLA') {
      if (assignee) out.push({ to: 'assignee', notice: { kind: 'sla_due', title: 'SLA task due', body: [label, where].filter(Boolean).join(' · '), workOrderId: id } });
      return out;
    }
    out.push({ to: 'reviewers', notice: { kind: 'system', title: 'New request', body: [label, where].filter(Boolean).join(' · '), workOrderId: id } });
    if (assignee) out.push({ to: 'assignee', notice: { kind: 'assigned', title: 'New assignment', body: `${label} was assigned to you`, workOrderId: id } });
    return out;
  }

  if (assignee && assignee !== idOrNull(before.assignedTo)) {
    const note = idOrNull(after.assignmentNote);
    out.push({ to: 'assignee', notice: { kind: 'assigned', title: 'New assignment', body: [`${label} was assigned to you`, note].filter(Boolean).join(' · '), workOrderId: id } });
    if (!idOrNull(before.assignedTo)) {
      out.push({ to: 'client', notice: { kind: 'assigned', title: 'Technician assigned', body: `${names.assignee || 'A technician'} is working on ${id}`, workOrderId: id } });
    }
  }
  if (before.status !== after.status) {
    switch (after.status) {
      case Status.pendingReview:
        out.push({ to: 'reviewers', notice: { kind: 'submitted', title: 'Work ready for review', body: `${names.actor || names.assignee || 'The technician'} submitted ${label}`, workOrderId: id } });
        break;
      case Status.rejected:
        out.push({ to: 'assignee', notice: { kind: 'returned', title: 'Task returned for correction', body: `${id} · ${after.returnFeedback || after.title || ''}`, workOrderId: id } });
        break;
      case Status.completed:
        out.push({ to: 'client', notice: { kind: 'completed', title: 'Request resolved', body: `${label} is complete`, workOrderId: id } });
        out.push({ to: 'assignee', notice: { kind: 'completed', title: 'Work confirmed', body: `${label} was confirmed`, workOrderId: id } });
        break;
    }
  }
  return out;
}

/** Whether this write was made by the app (it stamps updatedAt), and by whom. */
function actorOfWrite(before: Doc | undefined, after: Doc): string | null {
  const at = (d: Doc | undefined) => (d?.updatedAt instanceof Timestamp ? d.updatedAt.toMillis() : null);
  if (at(after) == null || at(before) === at(after)) return null;
  return idOrNull(after.updatedBy);
}

/**
 * For every change to a job, from the app or the dashboard: fills in the
 * names the app shows, and notifies the people concerned.
 */
export const onWorkOrderWritten = onDocumentWritten(
  { document: 'work_order/{id}', region: REGION, retry: false },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!after) return;
    const ref = event.data!.after.ref;
    const assignee = idOrNull(after.assignedTo);
    const supervisor = idOrNull(after.supervisedBy);
    const actor = actorOfWrite(before, after);

    // Names for people and places the dashboard set or changed.
    const people = await profiles([assignee, supervisor, actor]);
    const names: Doc = {};
    const want = (field: string, value: string) => { if ((after[field] ?? '') !== value) names[field] = value; };
    want('assignedToName', assignee ? String(people.get(assignee)?.name ?? '') : '');
    want('supervisorName', supervisor ? String(people.get(supervisor)?.name ?? '') : '');
    if (!before || before.locationId !== after.locationId || !after.locationName) {
      const loc = idOrNull(after.locationId) ? (await db.doc(`location/${after.locationId}`).get()).data() : undefined;
      want('locationName', String(loc?.name ?? ''));
    }
    if (!before || before.assetId !== after.assetId) {
      const asset = idOrNull(after.assetId) ? (await db.doc(`assets/${after.assetId}`).get()).data() : undefined;
      want('assetName', String(asset?.equipmentName ?? ''));
      if (asset?.zoneId && asset.zoneId !== after.zoneId) {
        const zone = (await db.doc(`zone/${asset.zoneId}`).get()).data();
        want('zoneId', String(asset.zoneId));
        want('zoneName', String(zone?.name ?? ''));
      }
    }
    if (Object.keys(names).length) await ref.update(names);

    const planned = noticesFor(before, { ...after, ...names }, {
      assignee: assignee ? String(people.get(assignee)?.name ?? '') : '',
      actor: actor ? String(people.get(actor)?.name ?? '') : '',
    });
    for (const p of planned) {
      const to = p.to === 'assignee' ? [assignee]
        : p.to === 'client' ? [idOrNull(after.clientId)]
          : await reviewersOf(after);
      await notify(to, p.notice, actor);
    }
  },
);

// ----------------------------------------------------------------- chat

/** Keeps the job's latest-message preview, and tells the others on the job. */
export const onMessageCreated = onDocumentCreated(
  { document: 'workorder_message/{msgId}', region: REGION, retry: false },
  async (event) => {
    const m = event.data?.data();
    const jobId = idOrNull(m?.workOrderId);
    if (!m || !jobId) return;
    const ref = db.doc(`work_order/${jobId}`);
    const job = (await ref.get()).data();
    if (!job) return;
    const text = String(m.message ?? '').slice(0, 120);
    await ref.update({ lastMessageAt: m.sendDateTime ?? serverTime(), lastMessagePreview: text });
    const sender = m.senderName || (m.senderType === 'admin' ? 'Admin' : 'Someone');
    await notify(
      [idOrNull(job.clientId), idOrNull(job.assignedTo), idOrNull(job.supervisedBy)],
      { kind: 'message', title: `New message on ${jobId}`, body: `${sender}: ${text}`, workOrderId: jobId },
      idOrNull(m.senderId),
    );
  },
);

/** Keeps the support conversation's summary for whoever answers it. */
export const onSupportMessage = onDocumentCreated(
  { document: 'app_support/{uid}/messages/{messageId}', region: REGION, retry: false },
  async (event) => {
    const m = event.data?.data();
    if (!m) return;
    const fromOwner = m.senderRole !== 'admin';
    await db.doc(`app_support/${event.params.uid}`).set({
      userId: event.params.uid,
      ...(fromOwner ? { userName: m.senderName ?? '', userRole: m.senderRole ?? '' } : {}),
      lastMessageAt: m.sentAt ?? serverTime(),
      lastMessagePreview: String(m.text ?? '').slice(0, 120),
      unreadByAdmin: fromOwner,
    }, { merge: true });
  },
);
