// One-time, before the app's functions take over (step 5 of
// docs/default-db-migration-plan.md): writes app_profiles/{staffId} for every
// dashboard staff record, as onStaffWritten would, and onShift from any open
// `attendance` record. Afterwards onStaffWritten keeps them up to date.
// Prints IDs and roles only, never names, emails or passwords.
// Dry run by default; pass --apply to write.
// Run from the repo root after `npm --prefix functions run build`:
//   node tool/backfill_app_profiles.mjs [--apply]
// Uses the gcloud sign-in (gcloud auth login).
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// accounts.js loads base.js, which needs an app; nothing is read through it.
createRequire(new URL('../functions/package.json', import.meta.url))('firebase-admin/app').initializeApp({ projectId: 'tsl-facility-manager' });
const { profileFromStaff } = require('../functions/lib/app/accounts.js');

const apply = process.argv.includes('--apply');
const tok = execSync('gcloud auth print-access-token').toString().trim();
const H = { Authorization: `Bearer ${tok}`, 'x-goog-user-project': 'tsl-facility-manager', 'Content-Type': 'application/json' };
const root = 'https://firestore.googleapis.com/v1/projects/tsl-facility-manager/databases/(default)/documents';
const val = (f) => !f || 'nullValue' in f ? null : f.stringValue ?? f.integerValue ?? f.booleanValue ?? f.doubleValue ?? f.timestampValue ?? null;
const plain = (doc) => Object.fromEntries(Object.entries(doc.fields ?? {}).map(([k, v]) => [k, val(v)]));
const id = (doc) => decodeURIComponent(doc.name.split('/').pop());
const enc = (v) => v == null ? { nullValue: null } : typeof v === 'boolean' ? { booleanValue: v } : { stringValue: String(v) };

async function all(col) {
  const out = []; let page = '';
  do {
    const r = await (await fetch(`${root}/${col}?pageSize=300${page ? '&pageToken=' + page : ''}`, { headers: H })).json();
    if (r.error) throw new Error(JSON.stringify(r.error));
    out.push(...(r.documents ?? [])); page = r.nextPageToken;
  } while (page);
  return out;
}

const [staff, locations, attendance, existing] = await Promise.all([all('staff'), all('location'), all('attendance'), all('app_profiles')]);
const locationName = new Map(locations.map((d) => [id(d), plain(d).name ?? null]));
const clockedIn = new Set(attendance.map(plain).filter((a) => a.status === 'Clocked In').map((a) => a.staffId));
const have = new Set(existing.map(id));

let counts = { active: 0, inactive: 0, written: 0, failed: 0 };
for (const doc of staff) {
  const staffId = id(doc);
  const s = plain(doc);
  const p = profileFromStaff(s, null);
  const profile = { ...p, locationName: p.locationId ? locationName.get(p.locationId) ?? null : null, onShift: p.status === 'active' && clockedIn.has(staffId) };
  counts[profile.status]++;
  console.log(`${staffId}: ${have.has(staffId) ? 'update' : 'create'}, ${profile.role}, ${profile.status}${profile.locationId ? `, at ${profile.locationId}` : ', no facility'}${profile.onShift ? ', clocked in' : ''}`);
  if (!apply) continue;
  const fields = Object.fromEntries(Object.entries(profile).map(([k, v]) => [k, enc(v)]));
  fields.updatedAt = { timestampValue: new Date().toISOString() };
  const mask = Object.keys(fields).map((k) => `updateMask.fieldPaths=${k}`).join('&');
  const w = await fetch(`${root}/app_profiles/${encodeURIComponent(staffId)}?${mask}`, { method: 'PATCH', headers: H, body: JSON.stringify({ fields }) });
  if (w.ok) counts.written++; else { counts.failed++; console.log(`  failed: ${w.status} ${(await w.text()).slice(0, 200)}`); }
}
console.log(`${staff.length} staff records: ${counts.active} active, ${counts.inactive} inactive.`);
console.log(apply ? `Written ${counts.written}, failed ${counts.failed}.` : 'Dry run: nothing written. Pass --apply to write.');
