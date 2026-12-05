/**
 * Clocking in and out, in the dashboard's `attendance` records. Both need
 * the phone at the facility; the distance is worked out here, not on the
 * phone. Whether someone is clocked in is kept on their app_profiles record.
 */
import { GeoPoint, Timestamp } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { readPosition, requireOnSite } from '../geofence';
import { caller, db, lagosParts, REGION } from './base';
import { siteOf } from './workOrders';

async function openShift(uid: string) {
  const snap = await db.collection('attendance')
    .where('staffId', '==', uid)
    .where('status', '==', 'Clocked In')
    .limit(1)
    .get();
  return snap.docs[0];
}

async function facility(locationId: string | null) {
  if (!locationId) throw new HttpsError('failed-precondition', 'You have no facility assigned.');
  const location = (await db.doc(`location/${locationId}`).get()).data();
  if (!location) throw new HttpsError('not-found', 'Your facility no longer exists.');
  const site = siteOf(location);
  if (!site) throw new HttpsError('failed-precondition', 'location-not-set');
  return { location, site };
}

export const clockIn = onCall({ region: REGION }, async (request) => {
  const who = await caller(request, ['staff', 'supervisor']);
  const position = readPosition(request.data);
  const { location, site } = await facility(who.locationId);
  const distanceM = requireOnSite(site, site.radiusM, position, request.data?.isMocked);
  if (await openShift(who.uid)) throw new HttpsError('already-exists', 'You’re already clocked in.');

  const now = Timestamp.now();
  const at = lagosParts(now);
  const ref = db.collection('attendance').doc();
  const id = `att_app_${ref.id}`;
  const batch = db.batch();
  batch.create(db.doc(`attendance/${id}`), {
    attendanceId: id,
    staffId: who.uid,
    locationId: who.locationId,
    clockInDate: at.date,
    clockInTime: at.time,
    clockOutDate: '',
    clockOutTime: '',
    status: 'Clocked In',
    attendanceStatus: 'Present',
    gpsDistance: distanceM,
    createdAt: now,
    createdBy: 'Staff',
    source: 'app',
    // App details the dashboard doesn't record.
    staffName: who.name,
    locationName: location.name ?? '',
    clockInAt: now,
    clockInGeo: new GeoPoint(position.latitude, position.longitude),
    clockInAccuracyM: Math.round(position.accuracyM),
    clockOutAt: null,
    clockOutGeo: null,
    clockOutDistanceM: null,
  });
  batch.update(db.doc(`app_profiles/${who.uid}`), { onShift: true });
  await batch.commit();
  return { attendanceId: id, distanceM };
});

/** Ends the open shift, from the facility of that shift. */
export const clockOut = onCall({ region: REGION }, async (request) => {
  const who = await caller(request, ['staff', 'supervisor']);
  const shift = await openShift(who.uid);
  if (!shift) {
    // Keep the profile right if the dashboard closed the shift.
    await db.doc(`app_profiles/${who.uid}`).update({ onShift: false });
    throw new HttpsError('failed-precondition', 'You’re not clocked in.');
  }
  const position = readPosition(request.data);
  const { site } = await facility(shift.data().locationId ?? who.locationId);
  const distanceM = requireOnSite(site, site.radiusM, position, request.data?.isMocked);

  const now = Timestamp.now();
  const at = lagosParts(now);
  const batch = db.batch();
  batch.update(shift.ref, {
    clockOutDate: at.date,
    clockOutTime: at.time,
    status: 'Clock Out',
    clockOutAt: now,
    clockOutGeo: new GeoPoint(position.latitude, position.longitude),
    clockOutDistanceM: distanceM,
  });
  batch.update(db.doc(`app_profiles/${who.uid}`), { onShift: false });
  await batch.commit();
  return { attendanceId: shift.id };
});
