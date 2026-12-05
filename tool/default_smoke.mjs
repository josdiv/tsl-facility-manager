/**
 * End-to-end check of the app's functions on the dashboard's database
 * (functions/src/app), on the local emulators only. Seeds dashboard-style
 * records into (default), then signs in as a client, a supervisor and a
 * technician and takes a job through every step.
 *
 *   tool/default_smoke.sh
 *
 * Needs PHP, to make password hashes exactly like the dashboard's.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !process.env.FIREBASE_STORAGE_EMULATOR_HOST) {
  console.error('Run inside firebase emulators:exec; refusing to touch the live project.');
  process.exit(1);
}
const require = createRequire(new URL('../functions/package.json', import.meta.url));
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { getStorage } = require('firebase-admin/storage');

const PROJECT = process.env.GCLOUD_PROJECT;
const app = initializeApp({ projectId: PROJECT, storageBucket: `${PROJECT}.appspot.com` });
const db = getFirestore(app);
const auth = getAuth(app);
const bucket = getStorage(app).bucket();

const bcrypt = (password) => execFileSync('php', ['-r', 'echo password_hash($argv[1], PASSWORD_BCRYPT);', password]).toString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, check, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(400);
  }
}
const data = (path) => db.doc(path).get().then((s) => s.data());
let passed = 0;
const ok = (label) => { passed++; console.log(`  ✓ ${label}`); };

const authHost = `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1`;
async function signInWithToken(token) {
  const r = await (await fetch(`${authHost}/accounts:signInWithCustomToken?key=fake`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, returnSecureToken: true }),
  })).json();
  return r.idToken;
}
async function call(name, payload, idToken) {
  const res = await fetch(`http://127.0.0.1:5001/${PROJECT}/europe-west1/app-${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}) },
    body: JSON.stringify({ data: payload }),
  });
  const body = await res.json();
  if (body.error) { const e = new Error(body.error.message); e.status = body.error.status; throw e; }
  return body.result;
}
async function refused(promise, message) {
  try { await promise; } catch (e) { if (!message || e.message === message) return e; throw e; }
  throw new Error(`expected a refusal (${message})`);
}
async function upload(path) {
  await bucket.file(path).save(Buffer.from('fake jpeg'), {
    contentType: 'image/jpeg',
    metadata: { metadata: { firebaseStorageDownloadTokens: 'smoke-token' } },
  });
  return path;
}
const notes = async (uid) => (await db.collection(`app_notifications/${uid}/items`).get()).docs.map((d) => d.data().title);

// The facility is in Abuja; "here" is 20 m away, "away" is about 2 km.
const here = { latitude: 9.0701, longitude: 7.4001, accuracyM: 10 };
const away = { latitude: 9.088, longitude: 7.4, accuracyM: 10 };
const now = Timestamp.now();

console.log('Seeding dashboard records');
await db.doc('location/loc_s1').set({ locationId: 'loc_s1', name: 'Smoke Plaza', latitude: 9.07, longitute: 7.4, radius: '120', status: 'Active', siteManager: 'staff_s1', type: 'Office', address: '1 Test Way', createdAt: now, createdBy: 'admin' });
await db.doc('zone/ZN_s1').set({ zoneId: 'ZN_s1', locationId: 'loc_s1', name: 'Plant room', createdAt: now });
await db.doc('assets/AST-s1').set({ assetId: 'AST-s1', zoneId: 'ZN_s1', equipmentName: 'Generator 2', status: 'Active', createdAt: now });
await db.doc('inventory/inv_s1').set({ inventoryId: 'inv_s1', locationId: 'loc_s1', itemName: 'Fuel filter', quantity: 8, alertThreshold: 2, status: 'Active' });
const staff = (id, name, role) => db.doc(`staff/${id}`).set({
  staffId: id, name, email: `${id}@example.com`, phone: '08030000000', password: bcrypt('secret123'),
  role, status: 'Active', designation: role, assignedFacility: 'loc_s1', createdAt: now, createdBy: 'admin',
});
await staff('staff_s1', 'Sade Supervisor', 'Supervisor');
await staff('staff_s2', 'Tayo Technician', 'Staff');
await staff('staff_s3', 'Kemi Technician', 'Staff');
await db.doc('work_order/WO-1001').set({ workOrderId: 'WO-1001', title: 'Dashboard job', status: 'Open', locationId: 'loc_s1', createdBy: 'Admin', createdAt: now });
const reviewCode = '424242';
await db.doc('app_settings/appReview').set({ email: 'newclient@example.com', codeHash: createHash('sha256').update(`newclient@example.com:${reviewCode}`).digest('hex') });

console.log('Staff profiles and sign-in');
const sup = await until('supervisor profile', () => data('app_profiles/staff_s1').then((p) => p?.status === 'active' && p));
assert.equal(sup.role, 'supervisor');
assert.equal(sup.locationName, 'Smoke Plaza');
assert.equal(sup.password, undefined);
assert.equal(sup.email, undefined);
ok('a staff record gets a public profile, without password or email');
// The Auth emulator can't check imported bcrypt hashes (checked on live
// Firebase on 22 Nov 2026), so this checks the account carries the
// dashboard's hash, then signs in with a token.
const account = await until('technician account', () => auth.getUser('staff_s2').catch(() => null));
assert.equal(account.email, 'staff_s2@example.com');
assert.equal(account.displayName, 'Tayo Technician');
assert.ok(account.passwordHash, 'has the dashboard password');
assert.equal(account.disabled, false);
ok('staff get a sign-in account with their dashboard email and password');
const supToken = await signInWithToken(await auth.createCustomToken('staff_s1'));
const techToken = await signInWithToken(await auth.createCustomToken('staff_s2'));
const claims = await until('claims', async () => (await auth.getUser('staff_s2')).customClaims);
assert.deepEqual(claims, { role: 'staff', active: true, locs: ['loc_s1'] });
ok('sign-in claims for the Storage rules');

console.log('Client sign-up');
await call('sendEmailCode', { email: 'newclient@example.com' });
const { signupTicket } = await call('verifyEmailCode', { email: 'newclient@example.com', code: reviewCode });
assert.ok(signupTicket);
const { token } = await call('createClientAccount', { email: 'newclient@example.com', ticket: signupTicket, name: 'Ada Client', phone: '0809' });
const clientToken = await signInWithToken(token);
const clients = await db.collection('client').where('clientEmail', '==', 'newclient@example.com').get();
const client = clients.docs[0];
assert.equal(client.data().contactName, 'Ada Client');
assert.equal(client.data().clientID, client.id);
assert.match(client.id, /^client_[0-9a-f]{14}$/);
ok(`a new client gets a dashboard client record (${client.id}) and is signed in`);

console.log('Reporting');
const photo = await upload('locations/loc_s1/workOrders/upload0001abc/report/leak.jpg');
await refused(call('reportIssue', { uploadId: 'upload0002abc', title: 'Far away', description: 'x', locationId: 'loc_s1', position: away }, clientToken), 'outside-geofence');
ok('a report from outside the facility is refused');
const report = await call('reportIssue', {
  uploadId: 'upload0001abc', title: 'Generator leaking', description: 'Oil under generator 2',
  locationId: 'loc_s1', assetId: 'AST-s1', photos: [photo], position: here,
}, clientToken);
assert.equal(report.ref, 'WO-1002', 'skips WO-1001, which the dashboard already has');
const wo = await data(`work_order/${report.ref}`);
assert.equal(wo.workOrderId, 'WO-1002');
assert.equal(wo.type, 'Client');
assert.equal(wo.status, 'Open');
assert.equal(wo.priority, 'Medium');
assert.equal(wo.clientId, client.id);
assert.equal(wo.clientName, 'Ada Client');
assert.equal(wo.supervisedBy, 'staff_s1');
assert.equal(wo.assetId, 'AST-s1');
assert.equal(wo.zoneId, 'ZN_s1');
assert.equal(wo.assignedTo, '');
assert.match(wo.dueDate, /^\d{4}-\d{2}-\d{2}$/);
assert.match(wo.attachments[0], /^http.*leak\.jpg/);
ok(`the job is a dashboard work order (${report.ref}) with the client ID, asset, zone and photo link`);
const again = await call('reportIssue', { uploadId: 'upload0001abc', title: 'Generator leaking', description: 'Oil', locationId: 'loc_s1', position: here }, clientToken);
assert.equal(again.ref, report.ref);
ok('tapping send twice doesn’t create a second job');
const history = async () => (await db.collection('workorder_status').where('workOrderId', '==', report.ref).get()).docs.map((d) => d.data());
assert.deepEqual((await history()).map((h) => `${h.statusDescription}/${h.createdBy}`), ['Reported/Client']);
ok('its history starts with “Reported” by the client');
await until('supervisor told about the request', async () => (await notes('staff_s1')).includes('New request'));
ok('the supervisor is told');

console.log('Assigning and doing the work');
await refused(call('assignWork', { workOrderId: report.ref, assignedToId: 'staff_s2' }, supToken), 'not-on-shift');
ok('a supervisor who isn’t clocked in can’t assign');
await refused(call('clockIn', away, supToken), 'outside-geofence');
const shift = await call('clockIn', here, supToken);
const att = await data(`attendance/${shift.attendanceId}`);
assert.equal(att.status, 'Clocked In');
assert.equal(att.staffId, 'staff_s1');
assert.match(att.clockInDate, /^\d{4}-\d{2}-\d{2}$/);
assert.equal((await data('app_profiles/staff_s1')).onShift, true);
ok('clock-in is a dashboard attendance record, only at the facility');
await call('assignWork', { workOrderId: report.ref, assignedToId: 'staff_s2', note: 'Bring absorbent pads' }, supToken);
assert.equal((await data(`work_order/${report.ref}`)).assignedTo, 'staff_s2');
await until('technician told', async () => (await notes('staff_s2')).includes('New assignment'));
await until('client told', async () => (await notes(client.id)).includes('Technician assigned'));
ok('assigning tells the technician and the client');

await refused(call('startWork', { workOrderId: report.ref }, techToken), 'not-on-shift');
await call('clockIn', here, techToken);
await refused(call('startWork', { workOrderId: report.ref }, supToken), 'You can’t do that with this account.');
await call('startWork', { workOrderId: report.ref }, techToken);
assert.equal((await data(`work_order/${report.ref}`)).status, 'In Progress');
const workPhoto = await upload(`locations/loc_s1/workOrders/${report.ref}/work/fixed.jpg`);
await refused(call('submitWork', { workOrderId: report.ref, note: 'Replaced seal', photos: [] }, techToken), 'Add at least one photo of the work.');
await call('submitWork', { workOrderId: report.ref, note: 'Replaced seal', photos: [workPhoto] }, techToken);
assert.equal((await data(`work_order/${report.ref}`)).status, 'Pending Review');
await until('supervisor told work is ready', async () => (await notes('staff_s1')).includes('Work ready for review'));
ok('the technician starts and submits with a photo; the supervisor is told');

await call('returnWork', { workOrderId: report.ref, reason: 'incomplete_finishing', feedback: 'Clean the floor too', assignedToId: 'staff_s3' }, supToken);
let job = await data(`work_order/${report.ref}`);
assert.equal(job.status, 'Rejected');
assert.equal(job.assignedTo, 'staff_s3');
await until('new technician told', async () => (await notes('staff_s3')).includes('New assignment'));
ok('returning the work, to another technician, shows as Rejected in the dashboard');

await call('assignWork', { workOrderId: report.ref, assignedToId: 'staff_s2' }, supToken);
await call('submitWork', { workOrderId: report.ref, note: 'Floor cleaned', photos: [workPhoto] }, techToken);
await call('confirmWork', { workOrderId: report.ref, note: 'Looks good' }, supToken);
job = await data(`work_order/${report.ref}`);
assert.equal(job.status, 'Completed');
await until('client told it’s done', async () => (await notes(client.id)).includes('Request resolved'));
await refused(call('startWork', { workOrderId: report.ref }, techToken), 'This job has moved on. Pull to refresh.');
ok('the supervisor confirms; the client is told; finished jobs can’t move');
assert.deepEqual((await history()).sort((a, b) => a.createdAt.toMillis() - b.createdAt.toMillis()).map((h) => h.statusDescription),
  ['Reported', 'assigned', 'In Progress', 'Pending Review', 'Returned', 'assigned', 'assigned', 'Pending Review', 'Completed']);
const submitted = (await history()).find((h) => h.statusDescription === 'Pending Review');
assert.match(submitted.photo1, /fixed\.jpg/);
assert.equal(submitted.createdBy, 'Staff');
ok('every step is in the dashboard’s history, with photos');

console.log('Chat, dashboard changes, parts');
await db.doc('workorder_message/msg_app_1').set({ msgId: 'msg_app_1', workOrderId: report.ref, senderId: client.id, senderType: 'client', senderName: 'Ada Client', message: 'Thank you!', sendDateTime: Timestamp.now() });
await until('chat preview', async () => (await data(`work_order/${report.ref}`)).lastMessagePreview === 'Thank you!');
await until('technician told about the message', async () => (await notes('staff_s2')).includes(`New message on ${report.ref}`));
ok('a message updates the job’s preview and tells the others');

await db.doc('work_order/WO-777001').set({ workOrderId: 'WO-777001', title: 'Monthly generator service', type: 'SLA', status: 'In Progress', locationId: 'loc_s1', assetId: 'AST-s1', assignedTo: 'staff_s3', supervisedBy: 'staff_s1', createdBy: 'System Cron', createdAt: Timestamp.now() });
await until('SLA job names filled in', async () => (await data('work_order/WO-777001')).assignedToName === 'Kemi Technician');
await until('SLA technician told', async () => (await notes('staff_s3')).includes('SLA task due'));
await db.doc('work_order/WO-777001').update({ assignedTo: 'staff_s2' });
await until('dashboard reassignment reaches the new technician', async () => (await data('work_order/WO-777001')).assignedToName === 'Tayo Technician');
ok('jobs the dashboard creates or reassigns get names and notifications');

await db.doc('requisition/req_app_1').set({ requisitionId: 'req_app_1', inventoryId: 'inv_s1', itemName: 'Fuel filter', locationId: 'loc_s1', workOrderId: report.ref, quantity: 2, reason: 'Worn', requestBy: 'staff_s2', requestDate: Timestamp.now(), requisitionType: 'Out', status: 'Pending', actionBy: null, actionDate: null, createdAt: Timestamp.now(), createdBy: 'staff_s2', source: 'app' });
await until('supervisor told about parts', async () => (await notes('staff_s1')).includes('Parts requested'));
await db.doc('requisition/req_app_1').update({ status: 'Approved', actionBy: 'admin_001' });
await until('requester told about approval', async () => (await notes('staff_s2')).includes('Parts approved'));
ok('parts requests tell the supervisor, and the dashboard’s approval tells the requester');

console.log('Clock-out, deactivation, deletion');
await refused(call('clockOut', away, techToken), 'outside-geofence');
await call('clockOut', here, techToken);
assert.equal((await data('app_profiles/staff_s2')).onShift, false);
const closed = (await db.collection('attendance').where('staffId', '==', 'staff_s2').get()).docs[0].data();
assert.equal(closed.status, 'Clock Out');
assert.match(closed.clockOutTime, /^\d{2}:\d{2}:\d{2}$/);
ok('clock-out only at the facility, recorded in the dashboard’s format');

await db.doc('staff/staff_s3').update({ status: 'Inactive' });
await until('profile deactivated', async () => (await data('app_profiles/staff_s3')).status === 'inactive');
await until('sign-in disabled', async () => (await auth.getUser('staff_s3')).disabled);
ok('deactivating staff in the dashboard turns off their profile and sign-in');

await call('deleteMyAccount', {}, clientToken);
assert.equal((await db.doc(`client/${client.id}`).get()).exists, false);
assert.equal((await db.collection(`app_notifications/${client.id}/items`).get()).size, 0);
assert.equal((await data(`work_order/${report.ref}`)).clientId, client.id);
ok('a client deleting their account removes their record; their jobs stay');

console.log(`\nAll ${passed} checks passed.`);
process.exit(0);
