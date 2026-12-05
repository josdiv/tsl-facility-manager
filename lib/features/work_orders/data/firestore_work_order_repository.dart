import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';

import '../../../core/firebase/dashboard_format.dart';
import '../../../core/firebase/firebase_env.dart';
import '../../../core/media/photo_service.dart';
import '../../../core/session/app_role.dart';
import '../../../core/utils/streams.dart';
import '../../attendance/domain/attendance.dart';
import '../../profile/domain/user_profile.dart';
import '../domain/work_order.dart';
import '../domain/work_order_repository.dart';

/// Work orders in the dashboard's `work_order` records, whose document ID is
/// the job number (`WO-1048`), with their history in `workorder_status`.
///
/// The app reads them directly; every change goes through the app's Cloud
/// Functions (functions/src/app/workOrders.ts), which write the job and its
/// history entry in the dashboard's format.
class FirestoreWorkOrderRepository implements WorkOrderRepository {
  FirestoreWorkOrderRepository({
    required PhotoService photos,
    required LocationService location,
    FirebaseFirestore? firestore,
    FirebaseFunctions? functions,
    FirebaseAuth? auth,
  }) : _photos = photos,
       _location = location,
       _db = firestore ?? appFirestore(),
       _functions = functions ?? appFunctions(),
       _auth = auth ?? FirebaseAuth.instance;

  final PhotoService _photos;
  final LocationService _location;
  final FirebaseFirestore _db;
  final FirebaseFunctions _functions;
  final FirebaseAuth _auth;

  CollectionReference<Map<String, dynamic>> get _orders =>
      _db.collection('work_order');

  /// Uploads any photos still on the phone to
  /// locations/{locationId}/workOrders/{folder}/{kind}/ and returns the list
  /// with their Storage paths. [folder] is the job number, or for a new
  /// report the upload ID sent with it.
  Future<List<String>> _upload(
    String? locationId,
    String folder,
    String kind,
    List<String> photos,
  ) async {
    if (!photos.any(isLocalPhoto)) return photos;
    if (locationId == null) {
      throw const WorkOrderFailure(
        'This task has no facility, so photos can’t be added.',
      );
    }
    final stamp = DateTime.now().millisecondsSinceEpoch;
    try {
      // Storage checks the account in the sign-in token, so make sure the
      // token is current before the first upload.
      await _auth.currentUser?.getIdToken(true);
      return [
        for (final (i, photo) in photos.indexed)
          isLocalPhoto(photo)
              ? await _photos.upload(
                  photo,
                  photoPath(
                    locationId,
                    folder,
                    kind,
                    '${stamp}_$i.${_extension(photo)}',
                  ),
                )
              : photo,
      ];
    } on FirebaseException {
      throw const WorkOrderFailure(
        'Your photos couldn’t upload. Check your connection and try again.',
      );
    }
  }

  static String _extension(String path) {
    final extension = path.split('.').last.toLowerCase();
    return const {
          'jpg',
          'jpeg',
          'png',
          'webp',
          'heic',
          'heif',
        }.contains(extension)
        ? extension
        : 'jpg';
  }

  @override
  Stream<List<WorkOrder>> watch(UserProfile? user) {
    if (user == null) return Stream.value(const []);
    return switch (user.role) {
      // Newest first.
      AppRole.client => _ordersFrom(
        _orders.where('clientId', isEqualTo: user.uid),
      ).map((orders) => orders..sort((a, b) => b.due.compareTo(a.due))),
      AppRole.staff => _ordersFrom(
        _orders.where('assignedTo', isEqualTo: user.uid),
      ).map(_byDue),
      // Their facility's jobs, plus any job elsewhere the dashboard names
      // them on as supervisor.
      AppRole.supervisor => combineLatest2(
        user.locationId == null
            ? Stream.value(const <WorkOrder>[])
            : _ordersFrom(
                _orders.where('locationId', isEqualTo: user.locationId),
              ),
        _ordersFrom(_orders.where('supervisedBy', isEqualTo: user.uid)),
        (here, named) => _byDue([
          ...here,
          ...named.where((o) => !here.any((h) => h.id == o.id)),
        ]),
      ),
    };
  }

  static List<WorkOrder> _byDue(List<WorkOrder> orders) =>
      orders..sort((a, b) => a.due.compareTo(b.due));

  Stream<List<WorkOrder>> _ordersFrom(Query<Map<String, dynamic>> query) =>
      query.snapshots().map(
        (snap) => [
          for (final doc in snap.docs) ?workOrderFromDoc(doc.id, doc.data()),
        ],
      );

  @override
  Stream<List<WorkOrderEvent>> watchHistory(String id) => _db
      .collection('workorder_status')
      .where('workOrderId', isEqualTo: id)
      .snapshots()
      .map((snap) {
        final entries =
            [
              for (final doc in snap.docs)
                (doc.data(), momentOf(doc.data()['createdAt'])),
            ]..sort(
              (a, b) =>
                  (a.$2 ?? DateTime.now()).compareTo(b.$2 ?? DateTime.now()),
            );
        return [for (final (data, _) in entries) eventFromDoc(data)];
      });

  @override
  Future<void> update(WorkOrder before, WorkOrder after) async {
    if (_auth.currentUser == null) {
      throw WorkOrderFailure('${after.id} couldn’t be updated. Try again.');
    }
    // New photos go up first; the function checks they're there.
    final uploaded = after.withMedia(
      work: await _upload(after.locationId, after.id, 'work', after.workMedia),
      returned: await _upload(
        after.locationId,
        after.id,
        'return',
        after.returnMedia,
      ),
      inspection: await _upload(
        after.locationId,
        after.id,
        'inspection',
        after.inspectionMedia,
      ),
    );
    final action = workOrderAction(before, uploaded);
    if (action == null) return;
    try {
      await appCallable(
        action.name,
        functions: _functions,
      ).call<Object?>(action.data);
    } on FirebaseFunctionsException catch (e) {
      throw WorkOrderFailure(switch (e.message) {
        'not-on-shift' => 'Clock in first to update ${after.id}.',
        _ when e.code == 'unavailable' || e.code == 'internal' =>
          '${after.id} couldn’t be updated. Check your connection.',
        final message? when message.isNotEmpty => message,
        _ => '${after.id} couldn’t be updated. Try again.',
      });
    }
  }

  @override
  Future<String> report(IssueDraft draft, UserProfile reporter) async {
    // Reports are only accepted from the facility itself, so read the
    // location first, before any photo is uploaded.
    final fix = await _reportLocation();
    // Photos go up under this ID before the job has a number. Sending the
    // same ID again returns the job already made, so a retry never
    // duplicates it.
    final uploadId = _orders.doc().id;
    final locationId = draft.location.id;
    final photos = await _upload(locationId, uploadId, 'report', draft.media);
    try {
      final result = await appCallable('reportIssue', functions: _functions)
          .call<Object?>({
            'uploadId': uploadId,
            'title': draft.title,
            'description': draft.description,
            'locationId': locationId,
            'zoneId': draft.zone?.id,
            'assetId': draft.asset?.id,
            'assignedToId': draft.assignee?.uid,
            'photos': [
              for (final photo in photos)
                photoPath(locationId, uploadId, 'report', photo),
            ],
            'position': {
              'latitude': fix.latitude,
              'longitude': fix.longitude,
              'accuracyM': fix.accuracyM,
              'isMocked': fix.isMocked,
            },
          });
      return (result.data as Map)['ref'] as String;
    } on FirebaseFunctionsException catch (e) {
      if (e.message == 'monthly-limit') {
        throw const WorkOrderFailure(
          'Your company has used all its requests for this month.',
          code: 'monthly-limit',
        );
      }
      final details = e.details is Map ? e.details as Map : const {};
      final distance = details['distanceM'];
      throw WorkOrderFailure(switch (e.message) {
        'outside-geofence' =>
          'You’re ${distance is num ? distanceLabel(distance) : 'too far'} '
              'from ${draft.location.name}. You can only report an issue '
              'while you’re at the facility.',
        'weak-signal' =>
          'Your GPS signal is too weak to confirm you’re at the facility. '
              'Move near a window or outdoors and try again.',
        'mock-location' =>
          'Your location appears to come from a location-faking app. Turn it '
              'off to report an issue.',
        'no-site-position' =>
          '${draft.location.name} has no map position yet, so reports can’t '
              'be checked there. Ask the facility team to set it.',
        'not-on-shift' => 'Clock in first to raise a work order.',
        _ when e.code == 'unavailable' || e.code == 'internal' =>
          'We couldn’t send your request. Check your connection.',
        _ => e.message ?? 'We couldn’t send your request.',
      }, code: e.message == 'outside-geofence' ? 'outside-geofence' : null);
    }
  }

  /// The phone's location for a report, or a failure saying how to fix it.
  Future<LocationFix> _reportLocation() async {
    try {
      await _location.ensurePermission();
      return await _location.currentFix();
    } on LocationUnavailable catch (e) {
      throw WorkOrderFailure(switch (e.problem) {
        LocationProblem.serviceOff =>
          'Turn on your phone’s location so we can confirm you’re at the '
              'facility, then try again.',
        _ =>
          'Allow TSL Facility Manager to use your location. Reports can only '
              'be sent from the facility.',
      });
    } on Object {
      throw const WorkOrderFailure(
        'We couldn’t read your location. Move near a window or outdoors and '
        'try again.',
      );
    }
  }

  Future<List<QueryDocumentSnapshot<Map<String, dynamic>>>> _zoneDocs(
    String locationId,
  ) async {
    final snap = await _db
        .collection('zone')
        .where('locationId', isEqualTo: locationId)
        .get();
    return [
      for (final doc in snap.docs)
        if (isActiveRecord(doc.data()['status'])) doc,
    ];
  }

  @override
  Future<List<Zone>> zones(String locationId) async => [
    for (final doc in await _zoneDocs(locationId))
      Zone(doc.id, textOf(doc.data()['name']) ?? doc.id),
  ]..sort((a, b) => a.name.compareTo(b.name));

  /// Assets have no facility in the dashboard, only a zone, so they're found
  /// through the facility's zones.
  @override
  Future<List<Asset>> assets(String locationId) async {
    final zones = {
      for (final doc in await _zoneDocs(locationId))
        doc.id: Zone(doc.id, textOf(doc.data()['name']) ?? doc.id),
    };
    final ids = zones.keys.toList();
    final assets = <Asset>[];
    // `whereIn` takes up to 30 values.
    for (var i = 0; i < ids.length; i += 30) {
      final snap = await _db
          .collection('assets')
          .where(
            'zoneId',
            whereIn: ids.sublist(i, (i + 30).clamp(0, ids.length)),
          )
          .get();
      for (final doc in snap.docs) {
        final d = doc.data();
        if (!const {
          '',
          'active',
          'maintenance',
          'under maintenance',
        }.contains(wordOf(d['status']))) {
          continue;
        }
        assets.add(
          Asset(
            doc.id,
            textOf(d['equipmentName']) ?? doc.id,
            zone: zones[d['zoneId']],
          ),
        );
      }
    }
    return assets..sort((a, b) => a.name.compareTo(b.name));
  }

  @override
  Stream<List<TeamMember>> watchTeam(String locationId) => _db
      .collection('app_profiles')
      .where('locationId', isEqualTo: locationId)
      .snapshots()
      .map(
        (snap) => [
          for (final doc in snap.docs)
            if (doc.data()['role'] == 'staff' &&
                doc.data()['status'] == 'active')
              TeamMember(
                uid: doc.id,
                name: doc.data()['name'] as String? ?? '',
                designation: textOf(doc.data()['designation']),
                onShift: doc.data()['onShift'] == true,
              ),
        ]..sort((a, b) => a.name.compareTo(b.name)),
      );
}

// ---------------------------------------------------------------- Mapping

/// The dashboard's statuses. "Rejected" is work the supervisor sent back,
/// which the app calls returned. Cancelled jobs aren't shown.
const _statuses = {
  'open': WorkOrderStatus.open,
  'in progress': WorkOrderStatus.inProgress,
  'pending review': WorkOrderStatus.pendingReview,
  'rejected': WorkOrderStatus.returned,
  'returned': WorkOrderStatus.returned,
  'completed': WorkOrderStatus.completed,
};

/// Return reasons as the app shows them, and as the server takes them.
const returnReasonCodes = {
  'Incomplete finishing': 'incomplete_finishing',
  'Work not satisfactory': 'not_satisfactory',
  'Safety concern': 'safety_concern',
  'Wrong resolution': 'wrong_resolution',
};

/// Storage path for a photo. Already-stored photos keep their path.
String photoPath(
  String? locationId,
  String folder,
  String kind,
  String photo,
) => photo.startsWith('locations/')
    ? photo
    : 'locations/$locationId/workOrders/$folder/$kind/$photo';

/// A work order from its `work_order` record. Null for statuses the app
/// doesn't show (cancelled).
WorkOrder? workOrderFromDoc(String id, Map<String, dynamic>? d) {
  if (d == null) return null;
  final status = _statuses[wordOf(d['status'])];
  if (status == null) return null;
  final sla = wordOf(d['type']) == 'sla';
  final clientName = textOf(d['clientName']);
  return WorkOrder(
    id: id,
    title: textOf(d['title']) ?? '',
    description: textOf(d['description']) ?? '',
    type: sla ? WorkOrderType.sla : WorkOrderType.client,
    status: status,
    location: textOf(d['locationName']) ?? '',
    zone: textOf(d['zoneName']) ?? '',
    asset: textOf(d['assetName']) ?? '',
    locationId: textOf(d['locationId']),
    zoneId: textOf(d['zoneId']),
    due:
        momentOf(d['dueAt']) ??
        lagosDateTime(d['dueDate'], d['dueTime'] ?? '23:59') ??
        momentOf(d['createdAt']) ??
        DateTime.now(),
    submittedBy:
        clientName ??
        textOf(d['reportedByName']) ??
        (sla
            ? 'SLA schedule'
            // Raised in the app without a client: by the supervisor.
            : wordOf(d['source']) == 'app' && textOf(d['clientId']) == null
            ? textOf(d['supervisorName']) ?? 'Supervisor'
            : 'Admin dashboard'),
    submittedById: textOf(d['clientId']),
    assignee: textOf(d['assignedToName']),
    assigneeId: textOf(d['assignedTo']),
    isHighPriority: const {
      'high',
      'critical',
      'urgent',
    }.contains(wordOf(d['priority'])),
    reportMedia: textList(d['attachments']),
    workNote: textOf(d['workNote']),
    workMedia: textList(d['workPhotos']),
    submittedAt: momentOf(d['submittedAt']),
    returnReason: returnReasonCodes.entries
        .where((e) => e.value == d['returnReason'])
        .firstOrNull
        ?.key,
    returnFeedback: textOf(d['returnFeedback']),
    returnMedia: textList(d['returnPhotos']),
    inspectionNote: textOf(d['inspectionNote']),
    inspectionChecks: textList(d['inspectionChecks']),
    inspectionMedia: textList(d['inspectionPhotos']),
    assignmentNote: textOf(d['assignmentNote']),
    lastMessageAt: momentOf(d['lastMessageAt']),
    lastMessagePreview: textOf(d['lastMessagePreview']),
  );
}

/// A timeline entry from a `workorder_status` record, written by the app's
/// functions or by the dashboard.
WorkOrderEvent eventFromDoc(Map<String, dynamic> d) {
  final at = momentOf(d['createdAt']) ?? DateTime.now();
  final description = textOf(d['statusDescription']) ?? '';
  final comment = textOf(d['statusComment']);
  return switch (wordOf(description)) {
    'reported' || 'open' => WorkOrderEvent('Issue reported', at),
    'assigned' || 'reassigned' => () {
      // "Assigned to <name>", then any note after " · ".
      final parts = (comment ?? 'Assigned').split(' · ');
      return WorkOrderEvent(
        parts.first,
        at,
        note: parts.length > 1 ? parts.skip(1).join(' · ') : null,
      );
    }(),
    'in progress' => WorkOrderEvent('Technician working on it', at),
    'pending review' => WorkOrderEvent('Work submitted for review', at),
    'returned' ||
    'rejected' => WorkOrderEvent('Returned for correction', at, note: comment),
    'completed' => WorkOrderEvent('Supervisor confirmed the work', at),
    'cancelled' => WorkOrderEvent('Cancelled', at, note: comment),
    '' => WorkOrderEvent('Updated', at, note: comment),
    _ => WorkOrderEvent(description, at, note: comment),
  };
}

/// The Cloud Function call that makes a change: its name (without the
/// `app-` group) and what to send.
class WorkOrderAction {
  const WorkOrderAction(this.name, this.data);

  final String name;
  final Map<String, Object?> data;
}

/// The call that turns [before] into [after], a [WorkOrder] transition such
/// as `start` or `submit`. New photos in [after] must already be uploaded:
/// only stored photos (Storage paths) are sent. Null when nothing changed.
WorkOrderAction? workOrderAction(WorkOrder before, WorkOrder after) {
  final id = after.id;
  List<String> stored(List<String> photos) => [
    for (final photo in photos)
      if (isStoredPhoto(photo)) photo,
  ];
  if (before.status != after.status) {
    return switch (after.status) {
      WorkOrderStatus.inProgress => WorkOrderAction('startWork', {
        'workOrderId': id,
      }),
      WorkOrderStatus.pendingReview => WorkOrderAction('submitWork', {
        'workOrderId': id,
        'note': after.workNote,
        'photos': stored(after.workMedia),
      }),
      WorkOrderStatus.completed => WorkOrderAction('confirmWork', {
        'workOrderId': id,
        'note': after.inspectionNote,
        'photos': stored(after.inspectionMedia),
      }),
      WorkOrderStatus.returned => WorkOrderAction('returnWork', {
        'workOrderId': id,
        'reason': returnReasonCodes[after.returnReason],
        'feedback': after.returnFeedback,
        'photos': stored(after.returnMedia),
        if (after.assigneeId != before.assigneeId)
          'assignedToId': after.assigneeId,
      }),
      WorkOrderStatus.open => null,
    };
  }
  if (before.assigneeId != after.assigneeId && after.assigneeId != null) {
    return WorkOrderAction('assignWork', {
      'workOrderId': id,
      'assignedToId': after.assigneeId,
      'note': after.assignmentNote,
    });
  }
  return null;
}
