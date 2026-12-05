/**
 * The app's functions on the dashboard's database, deployed as app-…
 * (app-reportIssue, app-clockIn, …) beside the tsl-app ones that the
 * published 1.0.2 still uses. See docs/default-db-migration-plan.md.
 */
export { onLocationRenamed, onStaffWritten } from './accounts';
export { clockIn, clockOut } from './attendance';
export { onRequisitionWritten } from './parts';
export { createClientAccount, deleteMyAccount, sendEmailCode, verifyEmailCode } from './signIn';
export {
  assignWork, confirmWork, onMessageCreated, onSupportMessage, onWorkOrderWritten, reportIssue,
  returnWork, startWork, submitWork,
} from './workOrders';
