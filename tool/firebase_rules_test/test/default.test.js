// Rules for the dashboard's database, (default): firestore.default.rules.
// Seeded in the dashboard's own formats (docs/default-db-migration-plan.md).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, describe, it } from 'node:test';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import {
  collection, deleteDoc, doc, getDoc, getDocs, query, serverTimestamp, setDoc, Timestamp, updateDoc, where,
} from 'firebase/firestore';

const root = fileURLToPath(new URL('../../../', import.meta.url));
let env;

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-tsl-default',
    firestore: { host: '127.0.0.1', port: 8085, rules: readFileSync(`${root}firestore.default.rules`, 'utf8') },
  });
});
after(async () => { await env.cleanup(); });

const past = Timestamp.fromDate(new Date('2026-11-01T09:00:00Z'));

// Sign-in IDs are dashboard IDs.
const SARAH = 'staff_sarah';   // supervisor, Marina
const MUSA = 'staff_musa';     // supervisor, Cedar
const EMEKA = 'staff_emeka';   // staff, Marina, clocked in
const TUNDE = 'staff_tunde';   // staff, Marina, not clocked in
const GRACE = 'staff_grace';   // staff, Cedar, clocked in
const GONE = 'staff_gone';     // staff, deactivated
const DANIEL = 'client_daniel';
const NGOZI = 'client_ngozi';
const NOBODY = 'someone_else'; // signed in, but neither staff nor client

const profiles = {
  [SARAH]: { name: 'Sarah James', role: 'supervisor', locationId: 'loc_marina', onShift: true },
  [MUSA]: { name: 'Musa Bello', role: 'supervisor', locationId: 'loc_cedar', onShift: true },
  [EMEKA]: { name: 'Emeka Okafor', role: 'staff', locationId: 'loc_marina', onShift: true },
  [TUNDE]: { name: 'Tunde Bakare', role: 'staff', locationId: 'loc_marina', onShift: false },
  [GRACE]: { name: 'Grace Eze', role: 'staff', locationId: 'loc_cedar', onShift: true },
  [GONE]: { name: 'Former Staff', role: 'staff', locationId: 'loc_marina', onShift: false, status: 'inactive' },
};

function job(id, overrides = {}) {
  return {
    workOrderId: id, title: 'Air conditioning not cooling', description: 'East wing', type: 'Client',
    priority: 'High', status: 'Open', locationId: 'loc_marina', assetId: '', assignedTo: EMEKA,
    supervisedBy: SARAH, dueDate: '2026-12-06', dueTime: '09:00', attachments: [],
    clientId: DANIEL, clientName: 'Daniel Clarke', createdBy: 'Client', source: 'app', createdAt: past,
    ...overrides,
  };
}

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const put = (p, d) => setDoc(doc(db, p), d);
    await put('admin/admin_001', { username: 'admin', password: '$2y$hash', fullName: 'Admin' });
    for (const [id, p] of Object.entries(profiles)) {
      await put(`staff/${id}`, {
        staffId: id, name: p.name, email: `${id}@example.com`, phone: '0800', password: '$2y$hash',
        role: p.role === 'supervisor' ? 'Supervisor' : 'Staff', assignedFacility: p.locationId,
        status: p.status === 'inactive' ? 'Inactive' : 'Active', designation: 'Technician',
      });
      await put(`app_profiles/${id}`, { status: 'active', designation: 'Technician', ...p });
    }
    for (const [id, name] of [[DANIEL, 'Daniel Clarke'], [NGOZI, 'Ngozi Obi']]) {
      await put(`client/${id}`, {
        clientID: id, clientName: name, contactName: name, clientEmail: `${id}@example.com`,
        clientPhone: '0801', clientOTP: null, createdBy: 'app', createdAt: past,
      });
    }
    await put('location/loc_marina', { locationId: 'loc_marina', name: 'Marina Towers', latitude: 6.45, longitude: 3.4, radius: 100, status: 'Active' });
    await put('location/loc_cedar', { locationId: 'loc_cedar', name: 'Cedar Court', latitude: 9.05, longitude: 7.49, radius: 100, status: 'Active' });
    await put('zone/ZN_1', { zoneId: 'ZN_1', locationId: 'loc_marina', name: 'Tower A' });
    await put('assets/AST-1', { assetId: 'AST-1', zoneId: 'ZN_1', equipmentName: 'Chiller 1', status: 'Active' });
    await put('documents/DOC_1', { docId: 'DOC_1', locationId: 'loc_marina', title: 'Warranty' });
    await put('inventory/inv_marina', { inventoryId: 'inv_marina', locationId: 'loc_marina', itemName: 'Air filter', quantity: 24 });
    await put('inventory/inv_cedar', { inventoryId: 'inv_cedar', locationId: 'loc_cedar', itemName: 'Generator oil', quantity: 6 });
    await put('sla_schedules/sla_1', { slaId: 'sla_1', locationId: 'loc_marina', assignedTo: EMEKA });

    await put('work_order/WO-1001', job('WO-1001'));
    await put('work_order/WO-1002', job('WO-1002', { clientId: NGOZI, clientName: 'Ngozi Obi', assignedTo: TUNDE }));
    await put('work_order/WO-1003', job('WO-1003', { status: 'Completed' }));
    // A dashboard SLA job at Cedar: no client fields at all.
    const cedar = job('WO-555001', { type: 'SLA', locationId: 'loc_cedar', assignedTo: GRACE, supervisedBy: MUSA, createdBy: 'System Cron' });
    delete cedar.clientId; delete cedar.clientName;
    await put('work_order/WO-555001', cedar);
    // At Cedar, but Sarah is named as its supervisor in the dashboard.
    await put('work_order/WO-1004', job('WO-1004', { locationId: 'loc_cedar', assignedTo: GRACE, clientId: NGOZI }));

    await put('workorder_status/STAT_1', { statusId: 'STAT_1', workOrderId: 'WO-1001', statusDescription: 'Reported', createdBy: 'Client', createdAt: past });
    await put('workorder_status/STAT_2', { statusId: 'STAT_2', workOrderId: 'WO-1002', statusDescription: 'Reported', createdBy: 'Client', createdAt: past });
    await put('workorder_message/msg_1', { msgId: 'msg_1', workOrderId: 'WO-1001', senderId: 'admin_001', senderType: 'admin', message: 'On it', sendDateTime: past });
    await put('workorder_message/msg_2', { msgId: 'msg_2', workOrderId: 'WO-1002', senderId: 'admin_001', senderType: 'admin', message: 'Hi', sendDateTime: past });

    await put('attendance/att_1', { attendanceId: 'att_1', staffId: EMEKA, locationId: 'loc_marina', status: 'Clock Out', attendanceStatus: 'Present' });
    await put('attendance/att_2', { attendanceId: 'att_2', staffId: GRACE, locationId: 'loc_cedar', status: 'Clocked In', attendanceStatus: 'Present' });
    await put('requisition/req_001', { requisitionId: 'req_001', inventoryId: 'inv_marina', requestBy: EMEKA, locationId: 'loc_marina', status: 'Pending' });
    // A request made in the dashboard, which has no locationId.
    await put('requisition/req_002', { requisitionId: 'req_002', inventoryId: 'inv_marina', requestBy: 'staff_001', status: 'Pending' });

    await put(`app_notifications/${EMEKA}/items/n1`, { title: 'New job', readAt: null, createdAt: past });
    await put('app_settings/public', { clientSignupOnIos: true, minVersion: '1.1.0' });
    await put('app_settings/appReview', { codeHash: 'x' });
    await put('app_counters/workOrders', { next: 1013 });
    await put('app_email_codes/abc', { codeHash: 'x' });
  });
});

const as = (uid) => env.authenticatedContext(uid).firestore();
const anon = () => env.unauthenticatedContext().firestore();

describe('who can get in', () => {
  it('refuses anyone not signed in', async () => {
    await assertFails(getDoc(doc(anon(), 'location/loc_marina')));
    await assertFails(getDoc(doc(anon(), 'work_order/WO-1001')));
  });

  it('refuses a sign-in that is neither staff nor a client', async () => {
    await assertFails(getDoc(doc(as(NOBODY), 'location/loc_marina')));
  });

  it('refuses deactivated staff', async () => {
    await assertFails(getDoc(doc(as(GONE), 'location/loc_marina')));
  });

  it('never lets a phone read staff or dashboard logins, which hold passwords', async () => {
    for (const uid of [SARAH, EMEKA, DANIEL]) {
      await assertFails(getDoc(doc(as(uid), `staff/${uid}`)));
      await assertFails(getDoc(doc(as(uid), `staff/${EMEKA}`)));
      await assertFails(getDocs(collection(as(uid), 'staff')));
      await assertFails(getDoc(doc(as(uid), 'admin/admin_001')));
    }
  });

  it('keeps counters, sign-in codes and review settings server-only', async () => {
    await assertFails(getDoc(doc(as(SARAH), 'app_counters/workOrders')));
    await assertFails(getDoc(doc(as(DANIEL), 'app_email_codes/abc')));
    await assertFails(getDoc(doc(as(DANIEL), 'app_settings/appReview')));
    await assertFails(getDoc(doc(as(SARAH), 'sla_schedules/sla_1')));
  });

  it('lets anyone read the public app settings', async () => {
    await assertSucceeds(getDoc(doc(anon(), 'app_settings/public')));
    await assertFails(setDoc(doc(as(SARAH), 'app_settings/public'), { minVersion: '0' }));
  });
});

describe('client records', () => {
  it('lets a client read only their own', async () => {
    await assertSucceeds(getDoc(doc(as(DANIEL), `client/${DANIEL}`)));
    await assertFails(getDoc(doc(as(DANIEL), `client/${NGOZI}`)));
    await assertFails(getDocs(collection(as(DANIEL), 'client')));
    await assertFails(getDoc(doc(as(SARAH), `client/${DANIEL}`)));
  });

  it('lets a client correct their name and phone, nothing else', async () => {
    const db = as(DANIEL);
    await assertSucceeds(updateDoc(doc(db, `client/${DANIEL}`), { contactName: 'Dan Clarke', clientPhone: '0809', updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(db, `client/${DANIEL}`), { clientEmail: 'new@example.com', updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(db, `client/${NGOZI}`), { contactName: 'X', clientPhone: '1', updatedAt: serverTimestamp() }));
  });

  it('lets a client choose the facility the app starts on, if it exists', async () => {
    const db = as(DANIEL);
    await assertSucceeds(updateDoc(doc(db, `client/${DANIEL}`), { contactName: 'Dan', clientPhone: '0809', appLocationId: 'loc_cedar', appLocationName: 'Cedar Court', updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(db, `client/${DANIEL}`), { contactName: 'Dan', clientPhone: '0809', appLocationId: 'loc_nowhere', appLocationName: 'Nowhere', updatedAt: serverTimestamp() }));
  });

  it('leaves sign-up and deletion to Cloud Functions', async () => {
    await assertFails(setDoc(doc(as(NOBODY), `client/${NOBODY}`), { clientID: NOBODY, clientName: 'Me' }));
    await assertFails(deleteDoc(doc(as(DANIEL), `client/${DANIEL}`)));
  });
});

describe('facilities, zones, assets, documents, stock', () => {
  it('lets clients and the field team see every facility, zone and asset', async () => {
    for (const uid of [DANIEL, EMEKA, MUSA]) {
      await assertSucceeds(getDocs(collection(as(uid), 'location')));
      await assertSucceeds(getDocs(query(collection(as(uid), 'zone'), where('locationId', '==', 'loc_marina'))));
      await assertSucceeds(getDocs(query(collection(as(uid), 'assets'), where('zoneId', 'in', ['ZN_1']))));
    }
  });

  it('never lets the app change them', async () => {
    await assertFails(updateDoc(doc(as(SARAH), 'location/loc_marina'), { radius: 5000 }));
    await assertFails(setDoc(doc(as(SARAH), 'zone/ZN_9'), { locationId: 'loc_marina' }));
    await assertFails(updateDoc(doc(as(SARAH), 'inventory/inv_marina'), { quantity: 0 }));
  });

  it('shows documents and stock only to the field team at that facility', async () => {
    await assertSucceeds(getDoc(doc(as(EMEKA), 'documents/DOC_1')));
    await assertSucceeds(getDocs(query(collection(as(EMEKA), 'inventory'), where('locationId', '==', 'loc_marina'))));
    await assertFails(getDoc(doc(as(GRACE), 'documents/DOC_1')));
    await assertFails(getDoc(doc(as(GRACE), 'inventory/inv_marina')));
    await assertFails(getDoc(doc(as(DANIEL), 'inventory/inv_marina')));
  });
});

describe('work orders', () => {
  it('lets a client read only their own jobs', async () => {
    const db = as(DANIEL);
    await assertSucceeds(getDoc(doc(db, 'work_order/WO-1001')));
    await assertFails(getDoc(doc(db, 'work_order/WO-1002')));
    await assertFails(getDoc(doc(db, 'work_order/WO-555001')));
    await assertSucceeds(getDocs(query(collection(db, 'work_order'), where('clientId', '==', DANIEL))));
    await assertFails(getDocs(collection(db, 'work_order')));
  });

  it('lets staff read only the jobs assigned to them', async () => {
    await assertSucceeds(getDoc(doc(as(EMEKA), 'work_order/WO-1001')));
    await assertFails(getDoc(doc(as(EMEKA), 'work_order/WO-1002')));
    await assertSucceeds(getDocs(query(collection(as(EMEKA), 'work_order'), where('assignedTo', '==', EMEKA))));
    await assertFails(getDocs(query(collection(as(EMEKA), 'work_order'), where('locationId', '==', 'loc_marina'))));
  });

  it('lets supervisors read their facility’s jobs and the ones they supervise elsewhere', async () => {
    await assertSucceeds(getDocs(query(collection(as(SARAH), 'work_order'), where('locationId', '==', 'loc_marina'))));
    await assertSucceeds(getDocs(query(collection(as(SARAH), 'work_order'), where('supervisedBy', '==', SARAH))));
    await assertSucceeds(getDoc(doc(as(SARAH), 'work_order/WO-1004')));
    await assertFails(getDoc(doc(as(SARAH), 'work_order/WO-555001')));
    await assertFails(getDocs(query(collection(as(SARAH), 'work_order'), where('locationId', '==', 'loc_cedar'))));
    await assertSucceeds(getDoc(doc(as(MUSA), 'work_order/WO-555001')));
  });

  it('leaves every change to Cloud Functions', async () => {
    await assertFails(updateDoc(doc(as(EMEKA), 'work_order/WO-1001'), { status: 'In Progress' }));
    await assertFails(updateDoc(doc(as(SARAH), 'work_order/WO-1001'), { assignedTo: TUNDE }));
    await assertFails(setDoc(doc(as(DANIEL), 'work_order/WO-2000'), job('WO-2000')));
    await assertFails(deleteDoc(doc(as(SARAH), 'work_order/WO-1001')));
  });

  it('shows a job’s history to whoever can see the job', async () => {
    await assertSucceeds(getDocs(query(collection(as(DANIEL), 'workorder_status'), where('workOrderId', '==', 'WO-1001'))));
    await assertSucceeds(getDocs(query(collection(as(SARAH), 'workorder_status'), where('workOrderId', '==', 'WO-1002'))));
    await assertFails(getDocs(query(collection(as(DANIEL), 'workorder_status'), where('workOrderId', '==', 'WO-1002'))));
    await assertFails(getDocs(collection(as(DANIEL), 'workorder_status')));
    await assertFails(setDoc(doc(as(EMEKA), 'workorder_status/STAT_9'), { workOrderId: 'WO-1001', statusDescription: 'Completed' }));
  });
});

describe('job chat', () => {
  const message = (uid, type, name, overrides = {}) => ({
    msgId: 'msg_app_x', workOrderId: 'WO-1001', senderId: uid, senderType: type, senderName: name,
    message: 'Hello', sendDateTime: serverTimestamp(), ...overrides,
  });
  const send = (uid, data) => setDoc(doc(as(uid), `workorder_message/${data.msgId}`), data);

  it('shows a job’s messages to whoever can see the job', async () => {
    await assertSucceeds(getDocs(query(collection(as(DANIEL), 'workorder_message'), where('workOrderId', '==', 'WO-1001'))));
    await assertFails(getDocs(query(collection(as(DANIEL), 'workorder_message'), where('workOrderId', '==', 'WO-1002'))));
  });

  it('lets the client, the technician and the supervisor write', async () => {
    await assertSucceeds(send(DANIEL, message(DANIEL, 'client', 'Daniel Clarke')));
    await assertSucceeds(send(EMEKA, message(EMEKA, 'staff', 'Emeka Okafor', { msgId: 'msg_app_y' })));
    await assertSucceeds(send(SARAH, message(SARAH, 'supervisor', 'Sarah James', { msgId: 'msg_app_z' })));
  });

  it('needs staff to be clocked in', async () => {
    await assertFails(send(TUNDE, message(TUNDE, 'staff', 'Tunde Bakare', { workOrderId: 'WO-1002' })));
  });

  it('refuses posing as someone else, other jobs and finished jobs', async () => {
    await assertFails(send(DANIEL, message(DANIEL, 'admin', 'Daniel Clarke')));
    await assertFails(send(DANIEL, message(EMEKA, 'client', 'Daniel Clarke')));
    await assertFails(send(DANIEL, message(DANIEL, 'client', 'Daniel Clarke', { workOrderId: 'WO-1002' })));
    await assertFails(send(DANIEL, message(DANIEL, 'client', 'Daniel Clarke', { workOrderId: 'WO-1003' })));
    await assertFails(setDoc(doc(as(DANIEL), 'workorder_message/msg_other'), message(DANIEL, 'client', 'Daniel Clarke')));
    await assertFails(send(DANIEL, message(DANIEL, 'client', 'Daniel Clarke', { sendDateTime: past })));
  });

  it('never lets anyone edit or delete a message', async () => {
    await assertFails(updateDoc(doc(as(DANIEL), 'workorder_message/msg_1'), { message: 'changed' }));
    await assertFails(deleteDoc(doc(as(SARAH), 'workorder_message/msg_1')));
  });
});

describe('attendance', () => {
  it('lets staff see their own clock-ins and supervisors their facility’s', async () => {
    await assertSucceeds(getDocs(query(collection(as(EMEKA), 'attendance'), where('staffId', '==', EMEKA))));
    await assertFails(getDoc(doc(as(EMEKA), 'attendance/att_2')));
    await assertSucceeds(getDocs(query(collection(as(SARAH), 'attendance'), where('locationId', '==', 'loc_marina'))));
    await assertFails(getDocs(query(collection(as(SARAH), 'attendance'), where('locationId', '==', 'loc_cedar'))));
    await assertFails(getDoc(doc(as(DANIEL), 'attendance/att_1')));
  });

  it('leaves clocking in and out to Cloud Functions', async () => {
    await assertFails(setDoc(doc(as(EMEKA), 'attendance/att_9'), { staffId: EMEKA, locationId: 'loc_marina', status: 'Clocked In' }));
    await assertFails(updateDoc(doc(as(EMEKA), 'attendance/att_1'), { status: 'Clocked In' }));
  });
});

describe('parts requests', () => {
  const request = (uid, overrides = {}) => ({
    requisitionId: 'req_app_1', inventoryId: 'inv_marina', itemName: 'Air filter', locationId: 'loc_marina',
    workOrderId: 'WO-1001', quantity: 2, reason: 'Filter is clogged', requestBy: uid,
    requestDate: serverTimestamp(), requisitionType: 'Out', status: 'Pending', actionBy: null, actionDate: null,
    createdAt: serverTimestamp(), createdBy: uid, source: 'app', ...overrides,
  });
  const make = (uid, data) => setDoc(doc(as(uid), `requisition/${data.requisitionId}`), data);

  it('lets staff and supervisors ask for parts at their facility', async () => {
    await assertSucceeds(make(EMEKA, request(EMEKA)));
    await assertSucceeds(make(SARAH, request(SARAH, { requisitionId: 'req_app_2', workOrderId: null })));
  });

  it('refuses another facility’s stock, made-up items and pre-approved requests', async () => {
    await assertFails(make(EMEKA, request(EMEKA, { inventoryId: 'inv_cedar', itemName: 'Generator oil' })));
    await assertFails(make(EMEKA, request(EMEKA, { itemName: 'Gold bar' })));
    await assertFails(make(EMEKA, request(EMEKA, { status: 'Approved' })));
    await assertFails(make(EMEKA, request(EMEKA, { quantity: 0 })));
    await assertFails(make(EMEKA, request(EMEKA, { requestBy: TUNDE })));
    await assertFails(make(EMEKA, request(EMEKA, { workOrderId: 'WO-1002' })));
    await assertFails(setDoc(doc(as(EMEKA), 'requisition/req_other'), request(EMEKA)));
    await assertFails(make(DANIEL, request(DANIEL)));
  });

  it('shows requests to the requester and the facility’s supervisor', async () => {
    await assertSucceeds(getDocs(query(collection(as(EMEKA), 'requisition'), where('requestBy', '==', EMEKA))));
    await assertSucceeds(getDocs(query(collection(as(SARAH), 'requisition'), where('locationId', '==', 'loc_marina'))));
    await assertFails(getDoc(doc(as(TUNDE), 'requisition/req_001')));
    await assertFails(getDoc(doc(as(MUSA), 'requisition/req_001')));
  });

  it('leaves approval to the dashboard', async () => {
    await assertFails(updateDoc(doc(as(SARAH), 'requisition/req_001'), { status: 'Approved' }));
  });
});

describe('app-only records', () => {
  it('lets clients see who handles their job, and supervisors list their team', async () => {
    await assertSucceeds(getDoc(doc(as(DANIEL), `app_profiles/${EMEKA}`)));
    await assertSucceeds(getDocs(query(collection(as(SARAH), 'app_profiles'), where('locationId', '==', 'loc_marina'))));
    await assertFails(getDocs(query(collection(as(SARAH), 'app_profiles'), where('locationId', '==', 'loc_cedar'))));
    await assertFails(getDocs(query(collection(as(EMEKA), 'app_profiles'), where('locationId', '==', 'loc_marina'))));
    await assertFails(updateDoc(doc(as(EMEKA), `app_profiles/${EMEKA}`), { onShift: true }));
  });

  it('keeps notifications to their owner, who can only mark them read', async () => {
    await assertSucceeds(getDocs(collection(as(EMEKA), `app_notifications/${EMEKA}/items`)));
    await assertSucceeds(updateDoc(doc(as(EMEKA), `app_notifications/${EMEKA}/items/n1`), { readAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(as(EMEKA), `app_notifications/${EMEKA}/items/n1`), { title: 'x' }));
    await assertFails(getDocs(collection(as(SARAH), `app_notifications/${EMEKA}/items`)));
    await assertFails(setDoc(doc(as(EMEKA), `app_notifications/${EMEKA}/items/n2`), { title: 'fake' }));
  });

  it('lets people register their own phones for push', async () => {
    await assertSucceeds(setDoc(doc(as(DANIEL), `app_devices/${DANIEL}/tokens/t1`), { platform: 'ios', createdAt: serverTimestamp() }));
    await assertFails(setDoc(doc(as(DANIEL), `app_devices/${EMEKA}/tokens/t1`), { platform: 'ios', createdAt: serverTimestamp() }));
  });

  it('keeps support chat to its owner', async () => {
    const msg = (uid, role, name) => ({ text: 'Help', senderId: uid, senderName: name, senderRole: role, sentAt: serverTimestamp() });
    await assertSucceeds(setDoc(doc(as(DANIEL), `app_support/${DANIEL}/messages/m1`), msg(DANIEL, 'client', 'Daniel Clarke')));
    await assertSucceeds(setDoc(doc(as(EMEKA), `app_support/${EMEKA}/messages/m1`), msg(EMEKA, 'staff', 'Emeka Okafor')));
    await assertFails(setDoc(doc(as(DANIEL), `app_support/${DANIEL}/messages/m2`), msg(DANIEL, 'admin', 'Daniel Clarke')));
    await assertFails(getDocs(collection(as(EMEKA), `app_support/${DANIEL}/messages`)));
  });
});
