import '../../../core/firebase/dashboard_format.dart';
import '../../../core/firebase/firebase_env.dart';
import '../../../core/session/app_role.dart';
import '../../../core/utils/streams.dart';
import '../../profile/domain/user_profile.dart';
import '../domain/auth_repository.dart';

import 'dart:async';

import 'package:flutter/foundation.dart';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';

/// Sign-in with Firebase Auth. A sign-in ID is a dashboard ID: staff and
/// supervisors (`staff_…`) have their public profile in `app_profiles`,
/// clients (`client_…`) their `client` record.
class FirebaseAuthRepository implements AuthRepository {
  FirebaseAuthRepository({
    FirebaseAuth? auth,
    FirebaseFirestore? firestore,
    FirebaseFunctions? functions,
  }) : _auth = auth ?? FirebaseAuth.instance,
       _db = firestore ?? appFirestore(),
       _functions = functions ?? appFunctions();

  final FirebaseAuth _auth;
  final FirebaseFirestore _db;
  final FirebaseFunctions _functions;

  DocumentReference<Map<String, dynamic>> _profileDoc(String uid) =>
      _db.doc('app_profiles/$uid');

  DocumentReference<Map<String, dynamic>> _clientDoc(String uid) =>
      _db.doc('client/$uid');

  @override
  Stream<UserProfile?> watchUser() => _auth.authStateChanges().switchMap(
    (user) => user == null
        ? Stream<UserProfile?>.value(null)
        : _watchProfile(user).map((profile) {
            // Deactivated, deleted, or an account type the app doesn't
            // serve.
            if (profile == null) unawaited(_auth.signOut());
            return profile;
          }),
  );

  /// Staff first; anyone without a staff profile is looked up as a client.
  /// A deactivated profile can't be read at all, which counts as none.
  Stream<UserProfile?> _watchProfile(User user) => _profileDoc(user.uid)
      .snapshots()
      .switchMap(
        (snap) => snap.exists
            ? Stream.value(staffProfileFrom(snap.id, snap.data(), user.email))
            : _clientDoc(user.uid)
                  .snapshots()
                  .map((client) => clientProfileFrom(client.id, client.data())),
      )
      .transform(
        StreamTransformer.fromHandlers(
          handleError: (error, _, sink) => sink.add(null),
        ),
      );

  @override
  Future<void> signInWithPassword(String email, String password) async {
    try {
      final result = await _auth.signInWithEmailAndPassword(
        email: email.trim().toLowerCase(),
        password: password,
      );
      UserProfile? profile;
      try {
        final snap = await _profileDoc(result.user!.uid).get();
        profile = staffProfileFrom(snap.id, snap.data(), result.user!.email);
      } on FirebaseException {
        profile = null; // A deactivated profile can't be read.
      }
      if (profile == null) {
        await _auth.signOut();
        throw const AuthFailure(
          'This account can’t sign in here. Contact your administrator.',
        );
      }
    } on FirebaseAuthException catch (e) {
      throw AuthFailure(_authMessage(e.code));
    }
  }

  @override
  Future<void> sendEmailCode(String email) =>
      _call('sendEmailCode', {'email': email.trim()});

  @override
  Future<String?> verifyEmailCode(String email, String code) async {
    final result = await _call('verifyEmailCode', {
      'email': email.trim(),
      'code': code,
    });
    final ticket = result['signupTicket'];
    if (ticket is String) return ticket;
    await _signInWithToken(result['token'] as String);
    return null;
  }

  @override
  Future<bool> clientSignupAllowed() async {
    if (defaultTargetPlatform != TargetPlatform.iOS) return true;
    try {
      final settings = await _db.doc('app_settings/public').get();
      return settings.data()?['clientSignupOnIos'] != false;
    } on FirebaseException {
      return true; // Offline: let the server decide.
    }
  }

  @override
  Future<void> createClientAccount({
    required String email,
    required String ticket,
    required String name,
    required String company,
    required String phone,
  }) async {
    final result = await _call('createClientAccount', {
      'email': email.trim(),
      'ticket': ticket,
      'name': name.trim(),
      'company': company.trim(),
      'phone': phone.trim(),
    });
    await _signInWithToken(result['token'] as String);
  }

  Future<void> _signInWithToken(String token) async {
    try {
      await _auth.signInWithCustomToken(token);
    } on FirebaseAuthException catch (e) {
      throw AuthFailure(_authMessage(e.code));
    }
  }

  @override
  Future<void> sendPasswordReset(String email) async {
    try {
      await _auth.sendPasswordResetEmail(email: email.trim().toLowerCase());
    } on FirebaseAuthException catch (e) {
      // Same answer whether or not the account exists.
      if (e.code != 'user-not-found') throw AuthFailure(_authMessage(e.code));
    }
  }

  @override
  Future<void> signOut() => _auth.signOut();

  @override
  Future<void> deleteAccount() async {
    await _call('deleteMyAccount', const {});
    // The account is gone on the server; drop the local session too.
    await _auth.signOut();
  }

  /// Clients correct their own name and phone, and choose their facility
  /// (kept on their `client` record for the app). Staff details are kept in
  /// the dashboard.
  @override
  Future<void> updateProfile({
    required String name,
    required String phone,
    Facility? facility,
  }) async {
    final uid = _auth.currentUser?.uid;
    if (uid == null) throw const AuthFailure('Please sign in again.');
    final isClient = await _clientDoc(uid)
        .get()
        .then((snap) => snap.exists, onError: (Object _) => false);
    if (!isClient) {
      throw const AuthFailure(
        'Your name and phone are kept by your administrator. Ask them to '
        'change them.',
      );
    }
    try {
      await _clientDoc(uid).update({
        'contactName': name.trim(),
        'clientPhone': phone.trim(),
        'appLocationId': ?facility?.id,
        'appLocationName': ?facility?.name,
        'updatedAt': FieldValue.serverTimestamp(),
      });
    } on FirebaseException {
      throw const AuthFailure('Your changes couldn’t be saved. Try again.');
    }
  }

  @override
  Future<List<Facility>> facilityOptions() async {
    final uid = _auth.currentUser?.uid;
    if (uid == null) return const [];
    final snap = await _db.collection('location').get();
    final hidden = await _reviewOnlyFacilities(uid);
    return [
      for (final doc in snap.docs)
        if (isActiveRecord(doc.data()['status']) && !hidden.contains(doc.id))
          facilityFrom(doc.id, doc.data()),
    ]..sort((a, b) => a.name.compareTo(b.name));
  }

  /// The App Review demo facility (app_settings/public.reviewFacilityIds) is
  /// kept for every store review but shown only to the review accounts
  /// (reviewAccountIds). Returns the IDs to hide from [uid].
  Future<Set<String>> _reviewOnlyFacilities(String uid) async {
    try {
      final settings = (await _db.doc('app_settings/public').get()).data();
      final reviewers = List<String>.from(
        settings?['reviewAccountIds'] as List? ?? const [],
      );
      if (reviewers.contains(uid)) return const {};
      return {
        ...List<String>.from(
          settings?['reviewFacilityIds'] as List? ?? const [],
        ),
      };
    } on FirebaseException {
      return const {};
    }
  }

  Future<Map<String, dynamic>> _call(
    String name,
    Map<String, dynamic> data,
  ) async {
    try {
      final result = await appCallable(
        name,
        functions: _functions,
      ).call<Object?>(data);
      return Map<String, dynamic>.from(result.data as Map? ?? {});
    } on FirebaseFunctionsException catch (e) {
      final message = e.message ?? '';
      if (message == 'account-locked' || message == 'account-disabled') {
        throw AuthFailure(
          message == 'account-locked'
              ? 'Your company’s account is temporarily locked.'
              : 'Your company’s account is no longer active.',
          code: message,
        );
      }
      throw AuthFailure(
        e.code == 'unavailable' || e.code == 'internal'
            ? 'We couldn’t reach the server. Check your connection and try '
                  'again.'
            : message,
      );
    }
  }

  static String _authMessage(String code) => switch (code) {
    'invalid-credential' ||
    'wrong-password' ||
    'user-not-found' ||
    'invalid-email' => 'That email and password don’t match.',
    'user-disabled' => 'This account has been turned off.',
    'too-many-requests' => 'Too many tries. Wait a few minutes and try again.',
    'network-request-failed' =>
      'We couldn’t reach the server. Check your connection and try again.',
    _ => 'Sign-in failed. Please try again.',
  };
}

/// A facility from its `location` record.
Facility facilityFrom(String id, Map<String, dynamic> data) {
  final site = siteOf(data);
  return Facility(
    id,
    textOf(data['name']) ?? id,
    latitude: site?.latitude,
    longitude: site?.longitude,
    radiusM: site?.radiusM ?? 100,
  );
}

/// A staff member or supervisor from their `app_profiles` record. Null when
/// missing or inactive. Their email is their sign-in email; their phone stays
/// in the dashboard.
UserProfile? staffProfileFrom(
  String uid,
  Map<String, dynamic>? data,
  String? email,
) {
  if (data == null || data['status'] != 'active') return null;
  final role = switch (data['role']) {
    'staff' => AppRole.staff,
    'supervisor' => AppRole.supervisor,
    _ => null,
  };
  if (role == null) return null;
  return UserProfile(
    uid: uid,
    role: role,
    name: data['name'] as String? ?? '',
    phone: '',
    email: email ?? '',
    facility: data['locationName'] as String? ?? '',
    locationId: textOf(data['locationId']),
    designation: textOf(data['designation']),
  );
}

/// A client from their `client` record. Null when there is none.
UserProfile? clientProfileFrom(String uid, Map<String, dynamic>? data) {
  if (data == null) return null;
  final company = textOf(data['clientName']);
  return UserProfile(
    uid: uid,
    role: AppRole.client,
    name: textOf(data['contactName']) ?? company ?? '',
    phone: textOf(data['clientPhone']) ?? '',
    email: textOf(data['clientEmail']) ?? '',
    facility: textOf(data['appLocationName']) ?? '',
    locationId: textOf(data['appLocationId']),
    companyId: uid,
    companyName: company,
  );
}
