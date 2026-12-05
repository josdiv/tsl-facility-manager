import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import '../constants/app_constants.dart';
import '../theme/app_colors.dart';
import 'firebase_env.dart';

/// Whether this build is too old to use, by `app_settings/public.minVersion`
/// (for example "1.1.0"), which can be raised from the console when older
/// versions stop working with the server.
abstract interface class AppUpdateCheck {
  Stream<bool> watchUpdateRequired();
}

/// The live setting. Without it, or offline, the app carries on.
class FirestoreAppUpdateCheck implements AppUpdateCheck {
  FirestoreAppUpdateCheck({FirebaseFirestore? firestore})
    : _db = firestore ?? appFirestore();

  final FirebaseFirestore _db;

  @override
  Stream<bool> watchUpdateRequired() => _db
      .doc('app_settings/public')
      .snapshots()
      .map(
        (snap) => isOlderVersion(
          AppConstants.version,
          snap.data()?['minVersion'] as String?,
        ),
      )
      .handleError((Object _) {});
}

/// Sample data never needs an update.
class NoAppUpdateCheck implements AppUpdateCheck {
  const NoAppUpdateCheck();

  @override
  Stream<bool> watchUpdateRequired() => Stream.value(false);
}

/// Whether [version] ("1.0.2") is older than [minimum] ("1.1.0"). A missing
/// or unreadable minimum never blocks.
bool isOlderVersion(String version, String? minimum) {
  List<int>? parts(String? v) {
    final numbers = v?.trim().split('+').first.split('.');
    if (numbers == null || numbers.any((n) => int.tryParse(n) == null)) {
      return null;
    }
    return [for (final n in numbers) int.parse(n)];
  }

  final have = parts(version);
  final need = parts(minimum);
  if (have == null || need == null) return false;
  for (var i = 0; i < need.length || i < have.length; i++) {
    final h = i < have.length ? have[i] : 0;
    final n = i < need.length ? need[i] : 0;
    if (h != n) return h < n;
  }
  return false;
}

/// Shown instead of the app when this version is too old.
class UpdateRequiredScreen extends StatelessWidget {
  const UpdateRequiredScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final text = Theme.of(context).textTheme;
    final store = defaultTargetPlatform == TargetPlatform.iOS
        ? 'the App Store'
        : 'Google Play';
    return Material(
      color: Colors.white,
      child: SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(32),
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              const Icon(
                Icons.system_update,
                size: 56,
                color: AppColors.primary,
              ),
              const SizedBox(height: 16),
              Text(
                'Update required',
                textAlign: TextAlign.center,
                style: text.headlineMedium,
              ),
              const SizedBox(height: 8),
              Text(
                'This version of ${AppConstants.appName} no longer works. '
                'Update it from $store, then open it again.',
                textAlign: TextAlign.center,
                style: text.bodyMedium,
              ),
            ],
          ),
        ),
      ),
    );
  }
}
