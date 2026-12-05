import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:tsl_facility_manager/core/constants/app_constants.dart';
import 'package:tsl_facility_manager/core/firebase/app_update.dart';
import 'package:tsl_facility_manager/core/firebase/dashboard_format.dart';
import 'package:tsl_facility_manager/core/session/app_role.dart';
import 'package:tsl_facility_manager/features/auth/data/firebase_auth_repository.dart';
import 'package:tsl_facility_manager/features/messaging/data/firestore_chat_repository.dart';
import 'package:tsl_facility_manager/features/parts/data/firestore_parts_repository.dart';
import 'package:tsl_facility_manager/features/parts/domain/requisition.dart';
import 'package:tsl_facility_manager/features/work_orders/data/firestore_work_order_repository.dart';
import 'package:tsl_facility_manager/features/work_orders/data/sample_work_orders.dart';
import 'package:tsl_facility_manager/features/work_orders/domain/work_order.dart';

/// Reading the dashboard's records, and the Cloud Function calls that change
/// them.
void main() {
  final now = DateTime(2026, 11, 5, 10);
  final orders = {for (final o in sampleWorkOrders(now)) o.id: o};
  const stored = 'locations/marina/workOrders/WO-1048/work/1_0.jpg';

  group('job actions', () {
    test('start sends the job number only', () {
      final open = orders['WO-1047']!;
      final action = workOrderAction(open, open.start(now))!;
      expect(action.name, 'startWork');
      expect(action.data, {'workOrderId': 'WO-1047'});
    });

    test('submit sends the note and the uploaded photos only', () {
      final working = orders['WO-1048']!;
      final submitted = working.submit(
        note: 'Fixed',
        media: [stored, 'https://example.com/old.jpg', '/phone/new.jpg'],
        at: now,
      );
      final action = workOrderAction(working, submitted)!;
      expect(action.name, 'submitWork');
      expect(action.data, {
        'workOrderId': 'WO-1048',
        'note': 'Fixed',
        'photos': [stored],
      });
    });

    test('confirm sends the note and inspection photos', () {
      final review = orders['WO-1043']!;
      final done = review.confirm(at: now, inspectionNote: 'Good');
      final action = workOrderAction(review, done)!;
      expect(action.name, 'confirmWork');
      expect(action.data, {
        'workOrderId': 'WO-1043',
        'note': 'Good',
        'photos': <String>[],
      });
    });

    test('return sends the reason code and can hand over the work', () {
      final review = orders['WO-1043']!;
      final returned = review.returnForCorrection(
        reason: 'Safety concern',
        feedback: 'Cover off',
        media: const [],
        assignee: 'Tunde Bakare',
        assigneeId: 'tunde',
        at: now,
      );
      final action = workOrderAction(review, returned)!;
      expect(action.name, 'returnWork');
      expect(action.data['reason'], 'safety_concern');
      expect(action.data['feedback'], 'Cover off');
      expect(action.data['assignedToId'], 'tunde');
    });

    test('reassigning sends the technician and the note', () {
      final open = orders['WO-1047']!;
      final moved = open.reassign(
        assignee: 'David Adeyemi',
        assigneeId: 'david',
        at: now,
        note: 'Do this first',
      );
      final action = workOrderAction(open, moved)!;
      expect(action.name, 'assignWork');
      expect(action.data, {
        'workOrderId': 'WO-1047',
        'assignedToId': 'david',
        'note': 'Do this first',
      });
    });

    test('photos go under the job number, or the report’s upload ID', () {
      expect(
        photoPath('loc_1', 'WO-1048', 'work', 'a.jpg'),
        'locations/loc_1/workOrders/WO-1048/work/a.jpg',
      );
      expect(photoPath('loc_1', 'x', 'work', stored), stored);
    });
  });

  group('work_order records', () {
    final job = {
      'workOrderId': 'WO-1013',
      'title': 'Leak',
      'description': 'Under the sink',
      'type': 'Client',
      'priority': 'High',
      'status': 'Rejected',
      'locationId': 'loc_1',
      'locationName': 'Mono Mall',
      'assetId': '',
      'assignedTo': 'staff_1',
      'assignedToName': 'Emeka',
      'clientId': 'client_1',
      'clientName': 'Daniel',
      'dueDate': '2026-12-06',
      'dueTime': '09:30',
      'attachments': ['https://example.com/a.jpg'],
      'returnReason': 'safety_concern',
    };

    test(
      'read in the app’s terms, with the dashboard’s Rejected as returned',
      () {
        final order = workOrderFromDoc('WO-1013', job)!;
        expect(order.id, 'WO-1013');
        expect(order.status, WorkOrderStatus.returned);
        expect(order.type, WorkOrderType.client);
        expect(order.isHighPriority, isTrue);
        expect(order.submittedBy, 'Daniel');
        expect(order.submittedById, 'client_1');
        expect(order.assigneeId, 'staff_1');
        expect(order.locationId, 'loc_1');
        expect(order.reportMedia, ['https://example.com/a.jpg']);
        expect(order.returnReason, 'Safety concern');
        // 09:30 in Lagos is 08:30 UTC.
        expect(order.due.toUtc(), DateTime.utc(2026, 12, 6, 8, 30));
      },
    );

    test('every dashboard status, and cancelled jobs hidden', () {
      WorkOrderStatus? status(String s) =>
          workOrderFromDoc('x', {...job, 'status': s})?.status;
      expect(status('Open'), WorkOrderStatus.open);
      expect(status('In Progress'), WorkOrderStatus.inProgress);
      expect(status('Pending Review'), WorkOrderStatus.pendingReview);
      expect(status('Completed'), WorkOrderStatus.completed);
      expect(status('Cancelled'), isNull);
    });

    test('who it came from when no client reported it', () {
      final base = {...job}..remove('clientName');
      expect(
        workOrderFromDoc('x', {...base, 'type': 'SLA'})!.submittedBy,
        'SLA schedule',
      );
      expect(
        workOrderFromDoc('x', {
          ...base,
          'reportedByName': 'Grace',
        })!.submittedBy,
        'Grace',
      );
      // Raised in app 1.0 by a supervisor, before reporters were named.
      expect(
        workOrderFromDoc('x', {
          ...base,
          'clientId': '',
          'source': 'app',
          'supervisorName': 'Sarah',
        })!.submittedBy,
        'Sarah',
      );
      expect(workOrderFromDoc('x', base)!.submittedBy, 'Admin dashboard');
    });

    test('blank dashboard fields read as none', () {
      final order = workOrderFromDoc('x', {
        ...job,
        'assignedTo': '',
        'assignedToName': '',
        'clientId': '',
      })!;
      expect(order.assigneeId, isNull);
      expect(order.assignee, isNull);
      expect(order.submittedById, isNull);
    });
  });

  test('history entries read back as the app words them', () {
    final at = Timestamp.fromDate(now);
    WorkOrderEvent event(String description, [String comment = '']) =>
        eventFromDoc({
          'statusDescription': description,
          'statusComment': comment,
          'createdAt': at,
        });
    expect(event('In Progress').title, 'Technician working on it');
    expect(event('Pending Review').title, 'Work submitted for review');
    expect(event('Returned', 'Cover off').note, 'Cover off');
    expect(event('Completed').title, 'Supervisor confirmed the work');
    final assigned = event('assigned', 'Assigned to David · Do this first');
    expect(assigned.title, 'Assigned to David');
    expect(assigned.note, 'Do this first');
    // The dashboard's own wording is shown as it is.
    expect(event('Escalated to vendor').title, 'Escalated to vendor');
    expect(
      eventFromDoc({
        'statusDescription': 'Open',
        'createdAt': '2026-12-05 10:00:00',
      }).at.toUtc(),
      DateTime.utc(2026, 12, 5, 9),
    );
  });

  test('chat messages from the app and the dashboard', () {
    final fromAdmin = jobMessageFrom({
      'message': 'On our way',
      'senderType': 'admin',
      'senderId': 'admin_1',
      'sendDateTime': '2026-12-05 10:00:00',
    });
    expect(fromAdmin.senderName, 'TSL admin');
    expect(fromAdmin.senderRole, 'admin');
    expect(fromAdmin.text, 'On our way');
  });

  test('parts requests, with the dashboard’s statuses', () {
    final r = requisitionFrom('REQ-APP-1', {
      'requisitionId': 'REQ-APP-1',
      'itemName': 'Valve',
      'quantity': '2',
      'reason': 'Leak',
      'workOrderId': 'WO-1013',
      'requestDate': Timestamp.fromDate(now),
      'status': 'Approved',
    });
    expect(r.ref, 'REQ-APP-1');
    expect(r.quantity, 2);
    expect(r.status, RequisitionStatus.approved);
    expect(
      requisitionFrom('x', {'status': 'Pending'}).status,
      RequisitionStatus.pending,
    );
  });

  group('profiles', () {
    test(
      'staff from app_profiles; inactive or unknown roles can’t sign in',
      () {
        final p = staffProfileFrom('staff_1', {
          'name': 'Grace',
          'role': 'supervisor',
          'status': 'active',
          'locationId': 'loc_1',
          'locationName': 'Mono Mall',
        }, 'g@example.com')!;
        expect(p.role, AppRole.supervisor);
        expect(p.email, 'g@example.com');
        expect(p.facility, 'Mono Mall');
        expect(
          staffProfileFrom('s', {'role': 'staff', 'status': 'inactive'}, null),
          isNull,
        );
        expect(
          staffProfileFrom('s', {'role': 'admin', 'status': 'active'}, null),
          isNull,
        );
      },
    );

    test('clients from their client record', () {
      final p = clientProfileFrom('client_1', {
        'clientName': 'Acme',
        'contactName': 'Daniel',
        'clientEmail': 'd@example.com',
        'clientPhone': '0803',
        'appLocationId': 'loc_1',
        'appLocationName': 'Mono Mall',
      })!;
      expect(p.role, AppRole.client);
      expect(p.name, 'Daniel');
      expect(p.companyName, 'Acme');
      expect(p.locationId, 'loc_1');
      expect(clientProfileFrom('x', null), isNull);
    });

    test('facilities, with the misspelt longitude and a text radius', () {
      final f = facilityFrom('loc_1', {
        'name': 'Mono Mall',
        'latitude': 9.07,
        'longitute': '7.4',
        'radius': '80',
      });
      expect(f.latitude, 9.07);
      expect(f.longitude, 7.4);
      expect(f.radiusM, 80);
      expect(facilityFrom('x', {'name': 'New'}).hasPosition, isFalse);
    });
  });

  test('dashboard values', () {
    expect(isActiveRecord('Active'), isTrue);
    expect(isActiveRecord(null), isTrue);
    expect(isActiveRecord('Inactive'), isFalse);
    expect(textList('https://example.com/a.jpg'), [
      'https://example.com/a.jpg',
    ]);
    expect(textList(['a', '', null]), ['a']);
  });

  test('minimum version', () {
    expect(isOlderVersion('1.0.2', '1.1.0'), isTrue);
    expect(isOlderVersion('1.1.0', '1.1.0'), isFalse);
    expect(isOlderVersion('1.10.0', '1.9.0'), isFalse);
    expect(isOlderVersion('1.0.2', null), isFalse);
    expect(isOlderVersion('1.0.2', 'soon'), isFalse);
  });

  test('the version the check uses matches pubspec.yaml', () {
    final pubspec = File('pubspec.yaml').readAsStringSync();
    final version = RegExp(
      r'^version:\s*([\d.]+)',
      multiLine: true,
    ).firstMatch(pubspec)!.group(1);
    expect(AppConstants.version, version);
  });
}
