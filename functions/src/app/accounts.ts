/**
 * Staff and supervisors are managed in the dashboard (`staff`). For each one
 * the app keeps:
 * - app_profiles/{staffId}: the details phones may read (no password, email
 *   or phone), plus whether they're clocked in;
 * - a sign-in account with the same ID and the dashboard password;
 * - sign-in claims for the Storage rules (role, active, locs).
 */
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { logger } from 'firebase-functions';
import { appRole, auth, db, managesAccounts, REGION, serverTime } from './base';

type Doc = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The public profile for a staff record; inactive when the role isn't one the app uses. */
export function profileFromStaff(d: Doc | undefined, locationName: string | null) {
  const role = appRole(d?.role);
  const active = !!d && !!role && String(d.status ?? '').trim().toLowerCase() === 'active';
  return {
    name: str(d?.name) ?? str(d?.email) ?? 'Staff member',
    role: role ?? 'staff',
    status: active ? 'active' : 'inactive',
    designation: str(d?.designation),
    locationId: str(d?.assignedFacility),
    locationName,
  };
}

/** Claims the Storage rules read. */
export function claimsFrom(profile: ReturnType<typeof profileFromStaff>) {
  return {
    role: profile.role,
    active: profile.status === 'active',
    locs: profile.locationId ? [profile.locationId] : [],
  };
}

const BCRYPT = /^\$2[abxy]\$\d\d\$[./A-Za-z0-9]{53}$/;

/**
 * Keeps the sign-in account in step with the dashboard: email, name,
 * enabled, and the password (the dashboard's bcrypt hash, which Firebase
 * reads as the identical $2a$ form).
 */
async function ensureAccount(uid: string, email: string, name: string, enabled: boolean, hash: string | null, passwordChanged: boolean) {
  const existing = await auth.getUser(uid).catch((e) => {
    if (e.code === 'auth/user-not-found') return null;
    throw e;
  });
  if (!existing && await auth.getUserByEmail(email).catch(() => null)) {
    logger.warn(`staff ${uid}: email already used by another sign-in account`);
    return;
  }
  const disabled = !enabled;
  if (hash && BCRYPT.test(hash) && (passwordChanged || !existing)) {
    const record = { uid, email, displayName: name, disabled, passwordHash: Buffer.from(hash.replace(/^\$2[bxy]\$/, '$2a$')) };
    const importOne = () => auth.importUsers([record], { hash: { algorithm: 'BCRYPT' } });
    let result = await importOne();
    if (result.failureCount && existing && /existing account/i.test(result.errors[0].error.message)) {
      // Same ID, so nothing in the app changes; the person signs in again.
      await auth.deleteUser(uid);
      result = await importOne();
    }
    if (result.failureCount) throw result.errors[0].error;
  } else if (!existing) {
    await auth.createUser({ uid, email, displayName: name, disabled });
  } else if (existing.email !== email || existing.displayName !== name || existing.disabled !== disabled) {
    await auth.updateUser(uid, { email, displayName: name, disabled });
  }
}

export const onStaffWritten = onDocumentWritten(
  { document: 'staff/{staffId}', region: REGION, retry: false },
  async (event) => {
    const id = event.params.staffId;
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    const locationId = str(after?.assignedFacility);
    const location = locationId ? (await db.doc(`location/${locationId}`).get()).data() : undefined;
    const profile = profileFromStaff(after, str(location?.name));

    await db.doc(`app_profiles/${id}`).set(
      { ...profile, ...(profile.status === 'active' ? {} : { onShift: false }), updatedAt: serverTime() },
      { merge: true },
    );

    if (managesAccounts()) {
      const email = str(after?.email)?.toLowerCase();
      if (!after || !email) {
        await auth.updateUser(id, { disabled: true }).catch(() => undefined);
      } else {
        const hash = typeof after.password === 'string' ? after.password : null;
        await ensureAccount(id, email, profile.name, profile.status === 'active', hash, before?.password !== after.password);
      }
    }
    // Importing a password replaces the account's claims, so set them last.
    await auth.setCustomUserClaims(id, claimsFrom(profile)).catch((e) =>
      logger.info(`no sign-in account for ${id} yet: ${(e as Error).message}`));
  },
);

/** Keeps the facility name on profiles when the dashboard renames one. */
export const onLocationRenamed = onDocumentWritten(
  { document: 'location/{locationId}', region: REGION, retry: false },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (before?.name === after?.name) return;
    const snap = await db.collection('app_profiles').where('locationId', '==', event.params.locationId).get();
    await Promise.all(snap.docs.map((d) => d.ref.update({ locationName: str(after?.name) })));
  },
);
