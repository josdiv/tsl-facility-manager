// One-time (step 5 of docs/default-db-migration-plan.md): fills the names the
// app shows on the dashboard's existing work_order records — locationName,
// assignedToName, supervisorName, assetName, zoneId/zoneName — as
// onWorkOrderWritten does whenever a job changes. Only those fields are
// written, and updatedAt is left alone, so nobody is notified.
// Prints job numbers and which fields change, never names.
// Dry run by default; pass --apply to write.
// Run from the repo root: node tool/backfill_work_order_names.mjs [--apply]
// Uses the gcloud sign-in (gcloud auth login).
import { execSync } from 'node:child_process';

const apply = process.argv.includes('--apply');
const tok = execSync('gcloud auth print-access-token').toString().trim();
const H = { Authorization: `Bearer ${tok}`, 'x-goog-user-project': 'tsl-facility-manager', 'Content-Type': 'application/json' };
const root = 'https://firestore.googleapis.com/v1/projects/tsl-facility-manager/databases/(default)/documents';
const val = (f) => !f || 'nullValue' in f ? null : f.stringValue ?? f.integerValue ?? f.booleanValue ?? f.doubleValue ?? f.timestampValue ?? null;
const plain = (doc) => Object.fromEntries(Object.entries(doc.fields ?? {}).map(([k, v]) => [k, val(v)]));
const id = (doc) => decodeURIComponent(doc.name.split('/').pop());
const idOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

async function all(col) {
  const out = []; let page = '';
  do {
    const r = await (await fetch(`${root}/${col}?pageSize=300${page ? '&pageToken=' + page : ''}`, { headers: H })).json();
    if (r.error) throw new Error(JSON.stringify(r.error));
    out.push(...(r.documents ?? [])); page = r.nextPageToken;
  } while (page);
  return out;
}
const byId = (docs) => new Map(docs.map((d) => [id(d), plain(d)]));

const [jobs, locations, profiles, assets, zones] = await Promise.all(
  ['work_order', 'location', 'app_profiles', 'assets', 'zone'].map(all));
const [L, P, A, Z] = [byId(locations), byId(profiles), byId(assets), byId(zones)];

let changed = 0, failed = 0;
for (const doc of jobs) {
  const j = plain(doc);
  const want = {
    locationName: String(L.get(idOrNull(j.locationId))?.name ?? ''),
    assignedToName: String(P.get(idOrNull(j.assignedTo))?.name ?? ''),
    supervisorName: String(P.get(idOrNull(j.supervisedBy))?.name ?? ''),
  };
  const asset = A.get(idOrNull(j.assetId));
  if (idOrNull(j.assetId)) want.assetName = String(asset?.equipmentName ?? '');
  if (asset?.zoneId) {
    want.zoneId = String(asset.zoneId);
    want.zoneName = String(Z.get(asset.zoneId)?.name ?? '');
  }
  // Keep names the app already wrote; only fill what's missing or stale.
  const update = Object.fromEntries(Object.entries(want).filter(([k, v]) => (j[k] ?? '') !== v && !(v === '' && j[k])));
  if (!Object.keys(update).length) continue;
  changed++;
  console.log(`${id(doc)}: ${Object.keys(update).join(', ')}`);
  if (!apply) continue;
  const fields = Object.fromEntries(Object.entries(update).map(([k, v]) => [k, { stringValue: v }]));
  const mask = Object.keys(fields).map((k) => `updateMask.fieldPaths=${k}`).join('&');
  const w = await fetch(`${root}/work_order/${encodeURIComponent(id(doc))}?${mask}&currentDocument.updateTime=${doc.updateTime}`, {
    method: 'PATCH', headers: H, body: JSON.stringify({ fields }),
  });
  if (!w.ok) { failed++; console.log(`  failed: ${w.status} ${(await w.text()).slice(0, 200)}`); }
}
console.log(`${jobs.length} jobs, ${changed} need names.${apply ? ` Failed: ${failed}.` : ' Dry run: nothing written. Pass --apply to write.'}`);
