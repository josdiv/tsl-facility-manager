/**
 * Clients sign in with a code emailed to them, and sign themselves up: their
 * record is the dashboard's `client` record, whose ID is also their sign-in
 * ID. Staff and supervisors sign in with their dashboard email and password
 * (accounts.ts).
 */
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { Timestamp } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { sendMail } from '../mail';
import { auth, db, optionalText, REGION, text } from './base';

const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_AFTER_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;
/** How long a new client has to fill in the sign-up form after their code. */
const TICKET_TTL_MS = 30 * 60 * 1000;

const normaliseEmail = (value: unknown) => text(value, 'Email', 3, 254).toLowerCase();
const emailKey = (email: string) => createHash('sha256').update(email).digest('hex');
const hashCode = (email: string, code: string) => createHash('sha256').update(`${email}:${code}`).digest('hex');
const codeRef = (email: string) => db.doc(`app_email_codes/${emailKey(email)}`);

/** The client record for an email, if any (emails are stored lower case by the app). */
async function findClient(email: string) {
  for (const value of new Set([email, email.toLowerCase()])) {
    const snap = await db.collection('client').where('clientEmail', '==', value).limit(1).get();
    if (snap.docs[0]) return snap.docs[0];
  }
  return undefined;
}

/** Signs a client in. Storage rules read the claims, so they're set first. */
async function clientToken(uid: string): Promise<string> {
  await auth.setCustomUserClaims(uid, { role: 'client', active: true, locs: [] }).catch((e) => {
    // A new client has no sign-in account until the token is first used.
    if (e.code !== 'auth/user-not-found') throw e;
  });
  return auth.createCustomToken(uid, { role: 'client', active: true, locs: [] });
}

/**
 * Emails a 6-digit code to a client, or to someone signing up as one.
 * Always answers the same way, so the form can't be used to find out which
 * emails have accounts.
 */
export const sendEmailCode = onCall({ region: REGION }, async (request) => {
  const email = normaliseEmail(request.data?.email);
  const ref = codeRef(email);
  const existing = (await ref.get()).data();
  if (existing && Date.now() - existing.sentAt.toMillis() < RESEND_AFTER_MS) {
    throw new HttpsError('resource-exhausted', 'Please wait a minute before asking for another code.');
  }
  const client = await findClient(email);

  // App Review: reviewers can't read the inbox, so one review email signs in
  // with a fixed code. Its hash is in app_settings/appReview, which only the
  // server can read (tool/set_review_code.cjs); nothing is emailed.
  const review = (await db.doc('app_settings/appReview').get()).data();
  if (review?.email === email && typeof review.codeHash === 'string') {
    await ref.set({
      uid: client?.id ?? null, codeHash: review.codeHash, attempts: 0,
      sentAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + CODE_TTL_MS),
    });
    return { sent: true };
  }

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  await ref.set({
    uid: client?.id ?? null, codeHash: hashCode(email, code), attempts: 0,
    sentAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + CODE_TTL_MS),
  });
  try {
    await sendMail(
      email,
      'Your TSL Facility Manager verification code',
      'Your TSL Facility Manager verification code\n\n' +
        'Enter this code in the app to continue:\n\n' +
        code +
        '\n\nThe code expires in 10 minutes. If you didn’t ask for it, you can ignore this email.',
    );
  } catch (error) {
    logger.error('verification code email failed', error);
    await ref.delete();
    throw new HttpsError('unavailable', 'We couldn’t send the code. Please try again.');
  }
  logger.info(client ? 'sign-in code sent' : 'sign-up code sent');
  return { sent: true };
});

/**
 * Checks the code. A client gets a token to sign in with; a new email gets a
 * short-lived sign-up ticket for [createClientAccount] instead.
 */
export const verifyEmailCode = onCall({ region: REGION }, async (request) => {
  const email = normaliseEmail(request.data?.email);
  const code = text(request.data?.code, 'Code', 6, 6);
  const ref = codeRef(email);
  const invalid = new HttpsError('invalid-argument', 'That code is wrong or has expired.');

  const outcome = await db.runTransaction(async (tx) => {
    const entry = (await tx.get(ref)).data();
    if (!entry?.codeHash || entry.expiresAt.toMillis() < Date.now()) throw invalid;
    if (entry.attempts >= MAX_ATTEMPTS) {
      throw new HttpsError('resource-exhausted', 'Too many tries. Ask for a new code.');
    }
    if (entry.codeHash !== hashCode(email, code)) {
      tx.update(ref, { attempts: entry.attempts + 1 });
      return null;
    }
    if (entry.uid) {
      tx.delete(ref);
      return { uid: entry.uid as string };
    }
    const ticket = randomBytes(24).toString('hex');
    tx.set(ref, {
      uid: null, codeHash: null, ticketHash: hashCode(email, ticket), attempts: 0,
      sentAt: entry.sentAt, expiresAt: Timestamp.fromMillis(Date.now() + TICKET_TTL_MS),
    });
    return { ticket };
  });
  if (!outcome) throw invalid;
  if ('ticket' in outcome) return { signupTicket: outcome.ticket };
  if (!(await db.doc(`client/${outcome.uid}`).get()).exists) throw invalid;
  return { token: await clientToken(outcome.uid) };
});

/** A new client signs up after proving their email: their `client` record is created. */
export const createClientAccount = onCall({ region: REGION }, async (request) => {
  const data = request.data ?? {};
  const email = normaliseEmail(data.email);
  const ticket = text(data.ticket, 'Ticket', 10, 100);
  const name = text(data.name, 'Name', 1, 100);
  const companyName = optionalText(data.company, 'Company', 200);
  const phone = optionalText(data.phone, 'Phone', 20);
  const ref = codeRef(email);
  const expired = new HttpsError('invalid-argument', 'Your sign-up has expired. Ask for a new code.');

  await db.runTransaction(async (tx) => {
    const entry = (await tx.get(ref)).data();
    if (!entry?.ticketHash || entry.expiresAt.toMillis() < Date.now()) throw expired;
    if (entry.ticketHash !== hashCode(email, ticket)) throw expired;
    tx.delete(ref);
  });

  if (await findClient(email)) {
    throw new HttpsError('already-exists', 'You already have an account. Sign in with a new code.');
  }
  if (await auth.getUserByEmail(email).catch(() => null)) {
    throw new HttpsError('already-exists', 'This email belongs to a staff account. Use “Staff or supervisor? Sign in”.');
  }

  const id = `client_${randomBytes(7).toString('hex')}`;
  await db.doc(`client/${id}`).create({
    clientID: id,
    clientName: companyName ?? name,
    contactName: name,
    clientEmail: email,
    clientPhone: phone ?? '',
    clientOTP: null,
    createdAt: Timestamp.now(),
    createdBy: 'app',
  });
  logger.info(`client ${id} signed up`);
  return { token: await clientToken(id) };
});

/**
 * A client deletes their own account, as the app stores require: their
 * sign-in, `client` record, notifications, phones and support chat go.
 * Requests they reported stay with the facility team as work records. Staff
 * and supervisor accounts are managed in the dashboard.
 */
export const deleteMyAccount = onCall({ region: REGION }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Please sign in again.');
  const record = db.doc(`client/${uid}`);
  const client = (await record.get()).data();
  if (!client) {
    const staff = (await db.doc(`app_profiles/${uid}`).get()).exists;
    throw staff
      ? new HttpsError('permission-denied', 'Staff and supervisor accounts are managed by your administrator.')
      : new HttpsError('not-found', 'This account has already been deleted.');
  }
  const email = typeof client.clientEmail === 'string' ? client.clientEmail.toLowerCase() : null;
  await Promise.all([
    db.recursiveDelete(db.collection(`app_notifications/${uid}/items`)),
    db.recursiveDelete(db.collection(`app_devices/${uid}/tokens`)),
    db.recursiveDelete(db.doc(`app_support/${uid}`)),
    email ? codeRef(email).delete() : Promise.resolve(),
  ]);
  await record.delete();
  await auth.deleteUser(uid).catch((error) => {
    if (error.code !== 'auth/user-not-found') throw error;
  });
  logger.info(`client ${uid} deleted their account`);
  return { deleted: true };
});
