/**
 * Cloud Functions for TSL Facility Manager. The data contract is in
 * docs/firestore-schema.md ("Cloud Functions").
 */
/** The app on the dashboard's database (app-…). */
export * as app from './app';
export { createClientAccount, createUser, deleteMyAccount, sendEmailCode, verifyEmailCode } from './auth';
export { clockIn, clockOut } from './attendance';
export {
  bridgeAsset,
  bridgeClient,
  bridgeDocument,
  bridgeInventory,
  bridgeLocation,
  bridgeSla,
  bridgeStaff,
  bridgeZone,
} from './bridge/triggers';
export {
  pullMessageFromAdmin,
  pullRequisitionFromAdmin,
  pullWorkOrderFromAdmin,
  pushAttendanceToAdmin,
  pushEventToAdmin,
  pushMessageToAdmin,
  pushRequisitionToAdmin,
  pushWorkOrderToAdmin,
} from './bridge/shared';
export { onCompanyAccessChange, onUserAccessChange } from './claims';
export {
  actionRequisition,
  assignAssetRef,
  assignInventoryRef,
  onRequisitionCreated,
  onUserNameChange,
} from './parts';
export { createWorkOrder, onSlaScheduleWrite, runSlaSchedules } from './sla';
export {
  onSupportMessage,
  onWorkOrderMessage,
  onWorkOrderWrite,
  reportIssue,
} from './workOrders';
