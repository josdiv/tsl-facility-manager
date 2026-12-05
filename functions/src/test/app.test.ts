import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { claimsFrom, profileFromStaff } from '../app/accounts';
import { appRole, lagosParts, photoFields, Status } from '../app/base';
import { historyEntry, noticesFor, siteOf } from '../app/workOrders';

test('dashboard roles in the app’s terms', () => {
  assert.equal(appRole('Staff'), 'staff');
  assert.equal(appRole('Technician'), 'staff');
  assert.equal(appRole('Supervisor'), 'supervisor');
  assert.equal(appRole('Facility Supervisor'), 'supervisor');
  assert.equal(appRole('Admin'), null);
});

test('a staff record’s public profile leaves out the password, email and phone', () => {
  const staff = {
    staffId: 'staff_1', name: 'Grace Eze', email: 'g@x.com', phone: '0800', password: '$2y$10$hash',
    role: 'Supervisor', status: 'Active', designation: 'Facility Supervisor', assignedFacility: 'loc_1',
  };
  const p = profileFromStaff(staff, 'Mono Mall');
  assert.deepEqual(p, {
    name: 'Grace Eze', role: 'supervisor', status: 'active', designation: 'Facility Supervisor',
    locationId: 'loc_1', locationName: 'Mono Mall',
  });
  assert.deepEqual(claimsFrom(p), { role: 'supervisor', active: true, locs: ['loc_1'] });
});

test('deactivated, deleted and unknown-role staff get an inactive profile', () => {
  assert.equal(profileFromStaff({ role: 'Staff', status: 'Inactive' }, null).status, 'inactive');
  assert.equal(profileFromStaff(undefined, null).status, 'inactive');
  assert.equal(profileFromStaff({ role: 'Admin', status: 'Active' }, null).status, 'inactive');
  assert.equal(claimsFrom(profileFromStaff(undefined, null)).active, false);
});

test('a facility’s position, including the misspelt longitude and text radius', () => {
  assert.deepEqual(siteOf({ latitude: 9.07, longitude: 7.4, radius: 120 }), { latitude: 9.07, longitude: 7.4, radiusM: 120 });
  assert.deepEqual(siteOf({ latitude: 9.07, longitute: 7.4, radius: '80' }), { latitude: 9.07, longitude: 7.4, radiusM: 80 });
  assert.equal(siteOf({ latitude: 0, longitude: 0, radius: 100 }), null);
  assert.equal(siteOf({ name: 'No position' }), null);
});

test('times in Lagos, as the dashboard writes them', () => {
  const t = Timestamp.fromDate(new Date('2026-12-05T23:30:09Z'));
  assert.deepEqual(lagosParts(t), { date: '2026-12-06', time: '00:30:09', hhmm: '00:30' });
});

test('a history entry in the dashboard’s format', () => {
  const at = Timestamp.fromDate(new Date('2026-12-05T09:00:00Z'));
  const e = historyEntry('WO-1013', { id: 'staff_1', name: 'Emeka', role: 'staff' }, Status.pendingReview, 'Fixed', ['a', 'b'], at);
  assert.match(e.id, /^STAT_app_[0-9a-f]{16}$/);
  assert.deepEqual(e.data, {
    statusId: e.id, workOrderId: 'WO-1013', staffId: 'staff_1', statusDescription: 'Pending Review',
    statusComment: 'Fixed', others: 'Emeka', photo1: 'a', photo2: 'b', photo3: '', photo4: '',
    createdAt: at, createdBy: 'Staff', source: 'app',
  });
  assert.deepEqual(photoFields(['1', '2', '3', '4', '5']), { photo1: '1', photo2: '2', photo3: '3', photo4: '4' });
});

const job = { workOrderId: 'WO-1013', title: 'Leak', type: 'Client', status: Status.open, assignedTo: '', clientId: 'client_1', locationName: 'Mono Mall' };
const names = { assignee: 'Emeka', actor: '' };
const kinds = (plans: ReturnType<typeof noticesFor>) => plans.map((p) => `${p.to}:${p.notice.kind}`);

test('a new client request tells the supervisors, and the technician if assigned', () => {
  assert.deepEqual(kinds(noticesFor(undefined, job, names)), ['reviewers:system']);
  assert.deepEqual(kinds(noticesFor(undefined, { ...job, assignedTo: 'staff_1' }, names)), ['reviewers:system', 'assignee:assigned']);
});

test('a new SLA job from the dashboard’s scheduler tells its technician only', () => {
  assert.deepEqual(kinds(noticesFor(undefined, { ...job, type: 'SLA', assignedTo: 'staff_1', clientId: '' }, names)), ['assignee:sla_due']);
});

test('assigning tells the technician, and the client the first time', () => {
  assert.deepEqual(kinds(noticesFor(job, { ...job, assignedTo: 'staff_1' }, names)), ['assignee:assigned', 'client:assigned']);
  assert.deepEqual(kinds(noticesFor({ ...job, assignedTo: 'staff_1' }, { ...job, assignedTo: 'staff_2' }, names)), ['assignee:assigned']);
  assert.deepEqual(kinds(noticesFor({ ...job, assignedTo: 'staff_1' }, { ...job, assignedTo: '' }, names)), []);
});

test('status changes, from the app or the dashboard', () => {
  const on = (from: string, to: string) => kinds(noticesFor({ ...job, assignedTo: 'staff_1', status: from }, { ...job, assignedTo: 'staff_1', status: to }, names));
  assert.deepEqual(on(Status.inProgress, Status.pendingReview), ['reviewers:submitted']);
  assert.deepEqual(on(Status.pendingReview, Status.rejected), ['assignee:returned']);
  assert.deepEqual(on(Status.pendingReview, Status.completed), ['client:completed', 'assignee:completed']);
  assert.deepEqual(on(Status.open, Status.inProgress), []);
  assert.deepEqual(on(Status.open, Status.open), []);
});
