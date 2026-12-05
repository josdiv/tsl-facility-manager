# Plan: one database — moving the app onto `(default)`

5 December 2026. Step 1 of the move: what the app will read and write in the
dashboard's database. Nothing has been changed yet; this comes from a
read-only survey of both databases on 5 Dec.

## The goal

The mobile app and the admin dashboard work on the **same records in the
same database**, `(default)`. A job the technician starts in the app is the
very record the boss sees in the dashboard: nothing is copied.

When it's done:

- the app's database `tsl-app` is deleted
- the bridge (the Cloud Functions that copy records between the two
  databases) is deleted, about 1,300 lines of code
- the dashboard's collections and formats stay as they are. The app adapts to
  them; the dashboard doesn't have to change

## How it maps

### Collections the app will use directly

| Dashboard collection | Replaces the app's | The app reads | The app writes |
|---|---|---|---|
| `staff` | `users` (staff, supervisors) | Through `app_profiles` (see below), never directly | Nothing |
| `client` | `users` (clients), `companies` | Own record only | Sign-up (as today), deletion |
| `location` | `locations` | Yes | No |
| `zone` | `zones` | Yes | No |
| `assets` | `assets` | Yes | No |
| `work_order` | `workOrders` | Yes | Through Cloud Functions, as today |
| `workorder_status` | `workOrders/…/events` | Yes | Through Cloud Functions |
| `workorder_message` | `workOrders/…/messages` | Yes | Yes |
| `attendance` | `attendance` | Own records; supervisors their facility | Through Cloud Functions (GPS check) |
| `requisition` | `requisitions` | Own; supervisors their facility | Yes |
| `inventory` | `inventory` | Yes | No (the dashboard owns stock) |
| `documents` | `documents` | Yes | No |
| `sla_schedules` | `slaSchedules` | No | No |

**SLA jobs:** the dashboard's own scheduler already creates SLA jobs ("System
Cron" in `work_order`). The app's scheduler (`functions/src/sla.ts`) is
removed, so jobs are never created twice. The app shows SLA jobs like any
other.

### Field by field

The app keeps the dashboard's formats: capitalised values (`Open`,
`In Progress`, `Supervisor`), dates and times as text in Lagos time
(`2026-12-05`, `09:00`), and the dashboard's IDs. Where the app needs
something the dashboard doesn't record, it **adds a field** to the same
record. Adding a field doesn't affect the dashboard; nothing it uses is
renamed or removed.

**`work_order`** (ID is the job number, e.g. `WO-1012`)

- Read as is: `title`, `description`, `type` (`Client`/`SLA`), `priority`,
  `status`, `locationId`, `assetId` (`""` = none), `assignedTo`,
  `supervisedBy`, `dueDate` + `dueTime`, `attachments` (report photos),
  `clientId`, `clientName`, `createdBy`, `slaId`, `task`.
- Statuses: `Open`, `In Progress`, `Pending Review`, `Rejected` (the app's
  "returned"), `Completed`, and `Cancelled` for jobs cancelled in the app.
- Added by the app:
  - where: `zoneId`, `reportGeo`, `reportAccuracyM`, `reportDistanceM`
  - progress: `startedAt`, `submittedAt`, `completedAt`, `returnedAt`,
    `returnReason`, `returnFeedback`, `workNote`, `workPhotos`,
    `returnPhotos`, `assignmentNote`
  - display: `assignedToName`, `supervisorName`, `locationName`,
    `assetName`, `zoneName`, `lastMessageAt`, `lastMessagePreview`. A Cloud
    Function keeps the names right when the dashboard reassigns a job.
- New job numbers continue the app's sequence (`WO-1013`, …). The
  dashboard's own six-digit numbers are left alone.

**`workorder_status`** (job history, shown in the app's timeline)

- The app writes `statusId`, `workOrderId`, `staffId` (who), `statusDescription`
  (`Reported`, `assigned`, `In Progress`, `Pending Review`, `Returned`,
  `Completed`, `Cancelled`), `statusComment`, `others` (who, by name),
  `photo1`–`photo4`, `createdAt`, `createdBy` (`Staff`, `Supervisor`,
  `Client`, `Admin`).
- The app's timeline shows the dashboard's own history entries too (today it
  doesn't).

**`workorder_message`** (job chat)

- As the dashboard has it: `msgId`, `workOrderId`, `senderId`, `senderType`,
  `message`, `sendDateTime`. Added: `senderName`, so the app can label
  messages without looking people up.

**`attendance`**

- As the dashboard has it: `attendanceId`, `staffId`, `locationId`,
  `clockInDate`, `clockInTime`, `clockOutDate`, `clockOutTime`, `status`
  (`Clocked In`/`Clock Out`), `attendanceStatus` (`Present`), `gpsDistance`,
  `createdBy` (`Staff`).
- Added: `clockInGeo`, `clockInAccuracyM`, `clockOutGeo`,
  `clockOutDistanceM`.
- The admin's hand-entered records (`Absent`) show in the staff member's
  history.

**`requisition`** (parts requests)

- As the dashboard has it: `requisitionId`, `inventoryId`, `quantity`,
  `reason`, `requestBy`, `requestDate`, `requisitionType` (`Out`), `status`
  (`Pending`, `Approved`, `Rejected`), `actionBy`, `actionDate`.
- Added: `workOrderId`, `itemName`, `locationId`.
- Approving and adjusting stock stay in the dashboard. The requester gets a
  push notification when the status changes.

**`staff`**

- Read (by Cloud Functions only): `role` (`Staff`/`Supervisor`),
  `assignedFacility`, `status`, `designation`, `name`, `email`, `password`.
- The app writes nothing to `staff`. Whether someone is clocked in
  (`onShift`) is kept on their `app_profiles` record.

**`client`**

- As today: `clientID` (also the client's sign-in account ID), `clientName`,
  `contactName`, `clientEmail`, `clientPhone`, `createdBy: "app"`.
- The app's `companies` collection and its monthly report limit (unused, all
  empty) go away.

**`location`, `zone`, `assets`**

- `location`: `latitude`, `longitude`, `radius`, `name`, `address`, `status`,
  `type`, `siteManager`. One facility has its longitude spelt `longitute`;
  the app reads either spelling.
- `assets` has no facility, only a zone. The app finds a facility's assets
  through its zones.

### New collections in `(default)`, used only by the app

The dashboard has nothing like these, so they get their own collections,
all starting with `app_` so the dashboard developer can ignore them:

| Collection | What it holds |
|---|---|
| `app_profiles` | Each staff member's and supervisor's public details: name, role, designation, facility, and whether they're clocked in |
| `app_notifications/{person}/items` | In-app notifications |
| `app_devices/{person}/tokens` | Phones registered for push notifications |
| `app_email_codes` | Sign-in codes (hashed, expire in minutes) |
| `app_support/{person}/messages` | Chat with the support team |
| `app_settings` | App Review access, the minimum app version |
| `app_counters` | The next job number |

**Why `app_profiles` and not `staff` directly:** every `staff` record holds
the person's dashboard password (as a hash), email and phone. Database rules
can't hide single fields, so if phones could read `staff`, any signed-in
user could download every password hash. `app_profiles` holds only what the
app shows. A Cloud Function fills it in whenever the dashboard changes a
staff record. Nothing is ever written back to `staff` from there.

### Sign-in

- Accounts and IDs don't change. A staff member's sign-in ID is already
  their `staffId` (`staff_…`), and a client's is their `clientID`
  (`client_…`).
- When the dashboard adds, edits or deactivates a staff member, a Cloud
  Function updates their sign-in account: password, role, facility,
  enabled or not. This is what the bridge does today, minus the copying.

## Security rules for `(default)`

`(default)` is in Firebase's test mode today. Anyone with the project's
public config can read and change everything, and that mode **stops working
on 16 December 2026**. The new rules let the app's users reach only what they
need:

- No phone can ever read `admin` or `staff`.
- Clients read their own `client` record, the facility list, and their own
  jobs.
- Staff read their facility and the jobs assigned to them. Supervisors read
  their facility's jobs, attendance and parts requests.
- Job progress (start, submit, approve, return) goes through Cloud Functions,
  as today.

Server keys (service accounts) aren't affected by rules. If the dashboard
connects with the **public web config** instead, these rules lock it out. So
when the rules go live I'll check the dashboard straight away (sign-in, jobs,
staff, attendance), and put the old rules back within a minute if anything
breaks. I'll ask before publishing.

## The switch-over

1.0.2, the version in people's hands, talks to `tsl-app` and has no way to
make people update.

1. Build 1.1.0 on `(default)`, with a **minimum version check**
   (`app_settings`): from then on, an old version shows "Please update" and
   a link to the store. That way this situation can't happen again.
2. Test on the phone against the live data: client report, assign, start,
   submit, return, confirm, chat, clock in and out, parts request, and every
   status changed from the dashboard.
3. Submit 1.1.0 to both stores. **The bridge keeps running during review**,
   so 1.0.2 keeps working.
4. Once both stores have approved it, switch the bridge off. Anyone still on
   1.0.2 then sees old data until they update. At the same moment, set
   `app_counters/workOrders.next` to `tsl-app` `counters/workOrders.next`:
   while the bridge runs, the new functions number jobs from the old
   counter, so both apps share one sequence (a second counter gave WO-1003
   twice on 5 Dec and the bridge copied one job over the other).
5. A week later, delete `tsl-app` and the bridge code.

## Clean-up in `(default)` (optional)

My test records from November could be removed. These are jobs WO-1001 to
WO-1004 and attendance at `test-site`, with sign-in IDs that aren't dashboard
staff. They're harmless, but they show up in the dashboard's lists. I'll
only remove them if you agree.

## Steps and time

| # | Step | Time |
|---|---|---|
| 1 | This plan | done |
| 2 | Security rules for `(default)`, with tests (`firestore.default.rules`, 32 tests) | done 5 Dec |
| 3 | Cloud Functions on `(default)` (`functions/src/app`, deployed as `app-…`): reporting, job progress, clock-in/out, parts, notifications, sign-in sync, `app_profiles`. 10 unit tests, 22 end-to-end checks (`tool/default_smoke.sh`) | done 5 Dec, not deployed |
| 4 | App data layer on `(default)` (dashboard collections, `app-…` functions, `app_` collections), minimum version check (`app_settings/public.minVersion`). Clients keep their chosen facility in `client.appLocationId`/`appLocationName`; staff name and phone stay with the dashboard | done 5 Dec |
| 5 | Phone testing with the dashboard | 1–2 days |
| 6 | 1.1.0 to both stores, then switch-over | store review, then 1 day |

About two weeks of work, plus store review. Steps 2–4 are built and tested
against the Firebase emulator first, so nothing live changes until the
switch-over.
