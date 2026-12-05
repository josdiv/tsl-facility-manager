/**
 * Parts requests, in the dashboard's `requisition` records. The app creates
 * them (checked by the security rules); approving, rejecting and changing
 * the stock happen in the dashboard. This tells the people concerned.
 */
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { db, idOrNull, REGION } from './base';
import { notify, supervisorsAt } from './notify';

export const onRequisitionWritten = onDocumentWritten(
  { document: 'requisition/{id}', region: REGION, retry: false },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!after) return;
    const requester = idOrNull(after.requestBy);
    const jobId = idOrNull(after.workOrderId);
    const item = after.itemName
      || (idOrNull(after.inventoryId) ? (await db.doc(`inventory/${after.inventoryId}`).get()).data()?.itemName : null)
      || 'parts';

    if (!before) {
      // Requests made in the app go to the facility's supervisors.
      if (after.source !== 'app') return;
      const who = requester ? (await db.doc(`app_profiles/${requester}`).get()).data() : undefined;
      await notify(await supervisorsAt(idOrNull(after.locationId)), {
        kind: 'requisition',
        title: 'Parts requested',
        body: `${who?.name ?? 'Someone'} asked for ${after.quantity} × ${item}`,
        workOrderId: jobId,
      }, requester);
      return;
    }

    // The dashboard approved or rejected it.
    const status = String(after.status ?? '');
    if (status === before.status || !['Approved', 'Rejected'].includes(status)) return;
    await notify([requester], {
      kind: 'requisition',
      title: status === 'Approved' ? 'Parts approved' : 'Parts request declined',
      body: status === 'Approved'
        ? `${after.quantity} × ${item} is ready to collect`
        : `${after.quantity} × ${item}${after.rejectionReason ? `: ${after.rejectionReason}` : ''}`,
      workOrderId: jobId,
    });
  },
);
