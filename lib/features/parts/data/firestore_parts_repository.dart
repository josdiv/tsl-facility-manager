import 'package:cloud_firestore/cloud_firestore.dart';

import '../../../core/firebase/dashboard_format.dart';
import '../../../core/firebase/firebase_env.dart';
import '../../profile/domain/user_profile.dart';
import '../domain/requisition.dart';

/// Parts requests in the dashboard's `requisition` records, and stock in its
/// `inventory`. The app creates requests (checked field by field by the
/// security rules); approving, rejecting and changing the stock happen in the
/// dashboard.
class FirestorePartsRepository implements PartsRepository {
  FirestorePartsRepository({FirebaseFirestore? firestore})
    : _db = firestore ?? appFirestore();

  final FirebaseFirestore _db;

  @override
  Stream<List<Requisition>> watchRequests(UserProfile user) => _db
      .collection('requisition')
      .where('requestBy', isEqualTo: user.uid)
      .snapshots()
      .map(
        (snap) =>
            [for (final doc in snap.docs) requisitionFrom(doc.id, doc.data())]
              ..sort((a, b) => b.requestedAt.compareTo(a.requestedAt)),
      );

  @override
  Stream<List<StockItem>> watchStock(String locationId) => _db
      .collection('inventory')
      .where('locationId', isEqualTo: locationId)
      .snapshots()
      .map(
        (snap) => [
          for (final doc in snap.docs)
            if (isActiveRecord(doc.data()['status']))
              StockItem(
                id: doc.id,
                name: textOf(doc.data()['itemName']) ?? doc.id,
                quantity: numberOf(doc.data()['quantity'])?.toInt() ?? 0,
                locationId: locationId,
              ),
        ]..sort((a, b) => a.name.compareTo(b.name)),
      );

  @override
  Future<void> request(
    UserProfile user, {
    required StockItem item,
    required int quantity,
    required String reason,
    String? workOrderId,
  }) async {
    final now = FieldValue.serverTimestamp();
    final id =
        'REQ-APP-${_db.collection('requisition').doc().id.substring(0, 10).toUpperCase()}';
    try {
      await _db.doc('requisition/$id').set({
        'requisitionId': id,
        'inventoryId': item.id,
        'itemName': item.name,
        'locationId': item.locationId,
        'workOrderId': workOrderId,
        'quantity': quantity,
        'reason': reason,
        'requestBy': user.uid,
        'requestDate': now,
        'requisitionType': 'Out',
        'status': 'Pending',
        'actionBy': null,
        'actionDate': null,
        'createdAt': now,
        'createdBy': user.uid,
        'source': 'app',
      });
    } on FirebaseException {
      throw const PartsFailure(
        'Your request couldn’t be sent. Check your connection and try again.',
      );
    }
  }
}

/// A parts request from its `requisition` record.
Requisition requisitionFrom(String id, Map<String, dynamic> d) => Requisition(
  ref: textOf(d['requisitionId']) ?? id,
  itemName: textOf(d['itemName']) ?? '',
  quantity: numberOf(d['quantity'])?.toInt() ?? 0,
  reason: textOf(d['reason']) ?? '',
  workOrderId: textOf(d['workOrderId']),
  requestedAt:
      momentOf(d['requestDate']) ?? momentOf(d['createdAt']) ?? DateTime.now(),
  status: switch (wordOf(d['status'])) {
    'approved' => RequisitionStatus.approved,
    'rejected' || 'declined' => RequisitionStatus.rejected,
    _ => RequisitionStatus.pending,
  },
  rejectionReason: textOf(d['rejectionReason']),
);
