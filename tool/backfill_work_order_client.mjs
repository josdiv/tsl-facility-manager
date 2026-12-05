// One-time: adds clientId and clientName to the dashboard's copies of client
// work orders made before the bridge sent them (Dec 2026). Only those two
// fields change, plus the app's sync fingerprint when the copy still matched
// it. Dry run by default; pass --apply to write.
// Run from the repo root: node tool/backfill_work_order_client.mjs [--apply]
// Uses the gcloud sign-in (gcloud auth login).
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { fingerprint } = require('../functions/lib/bridge/shared.js');
const { toAdminWorkOrder } = require('../functions/lib/bridge/outbound.js');

const apply = process.argv.includes('--apply');
const tok = execSync('gcloud auth print-access-token').toString().trim();
const H = { Authorization: `Bearer ${tok}`, 'x-goog-user-project': 'tsl-facility-manager', 'Content-Type': 'application/json' };
const root = db => `https://firestore.googleapis.com/v1/projects/tsl-facility-manager/databases/${db}/documents`;
const val = f => !f || 'nullValue' in f ? null : f.stringValue ?? f.integerValue ?? f.booleanValue ?? f.doubleValue ?? f.timestampValue ?? null;

async function all(db, col) {
  let out = [], page = '';
  do {
    const r = await (await fetch(`${root(db)}/${col}?pageSize=300${page ? '&pageToken=' + page : ''}`, { headers: H })).json();
    if (r.error) throw new Error(JSON.stringify(r.error));
    out.push(...(r.documents ?? [])); page = r.nextPageToken;
  } while (page);
  return out;
}

const keys = Object.keys(toAdminWorkOrder({ ref: 'x' }, []).fields);
const oldKeys = keys.filter(k => k !== 'clientId' && k !== 'clientName');
const pick = (f, ks) => Object.fromEntries(ks.map(k => [k, val(f[k])]));

const orders = (await all('tsl-app', 'workOrders')).filter(d => val(d.fields?.clientId));
for (const o of orders) {
  const ref = val(o.fields.ref), clientId = val(o.fields.clientId), clientName = val(o.fields.clientName) ?? '';
  const r = await fetch(`${root('(default)')}/work_order/${encodeURIComponent(ref)}`, { headers: H });
  if (r.status === 404) { console.log(`${ref}: not in the dashboard, skipped`); continue; }
  const d = await r.json();
  const f = d.fields ?? {};
  if (val(f.clientId) === clientId && val(f.clientName) === clientName) { console.log(`${ref}: already set`); continue; }
  const wasEcho = val(f.appSync) === fingerprint(pick(f, oldKeys));
  const update = { clientId: { stringValue: clientId }, clientName: { stringValue: clientName } };
  if (wasEcho) update.appSync = { stringValue: fingerprint({ ...pick(f, oldKeys), clientId, clientName }) };
  console.log(`${ref}: add clientId ${clientId}${wasEcho ? ' (fingerprint updated)' : ' (dashboard-edited copy; fingerprint left)'}`);
  if (!apply) continue;
  const mask = Object.keys(update).map(k => `updateMask.fieldPaths=${k}`).join('&');
  const w = await fetch(`${root('(default)')}/work_order/${encodeURIComponent(ref)}?${mask}&currentDocument.updateTime=${d.updateTime}`, {
    method: 'PATCH', headers: H, body: JSON.stringify({ fields: update }),
  });
  if (!w.ok) console.log(`  failed: ${w.status} ${(await w.text()).slice(0, 200)}`);
}
console.log(apply ? 'Done.' : 'Dry run: nothing written. Pass --apply to write.');
