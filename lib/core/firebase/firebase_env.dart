import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_storage/firebase_storage.dart';

/// Build-time Firebase settings, passed with --dart-define.
///
///   flutter run --dart-define=USE_EMULATORS=true
///
/// The app works in the admin dashboard's own Firestore database,
/// `(default)`, in the dashboard's collections and formats
/// (docs/default-db-migration-plan.md).
abstract final class FirebaseEnv {
  /// Talk to the Firebase emulators on the development machine instead of the
  /// live project. On a USB-connected Android phone, run
  /// `adb reverse tcp:<port> tcp:<port>` for each emulator port first.
  static const useEmulators = bool.fromEnvironment('USE_EMULATORS');

  /// Run on in-memory sample data with no sign-in, for demos without a
  /// backend.
  static const useSampleData = bool.fromEnvironment('SAMPLE_DATA');

  /// Where the emulators are, used exactly as given. The default suits a
  /// physical phone with `adb reverse` tunnels; an Android emulator needs
  /// `--dart-define=EMULATOR_HOST=10.0.2.2`.
  static const emulatorHost = String.fromEnvironment(
    'EMULATOR_HOST',
    defaultValue: '127.0.0.1',
  );

  static const databaseId = String.fromEnvironment(
    'FIRESTORE_DATABASE',
    defaultValue: '(default)',
  );

  /// Cloud Functions region. Same as the Firestore location's main region.
  static const functionsRegion = 'europe-west1';

  static const authPort = 9099;
  static const firestorePort = 8080;
  static const storagePort = 9199;
  static const functionsPort = 5001;
}

/// The dashboard's Firestore database, which the app shares.
FirebaseFirestore appFirestore() => FirebaseFirestore.instanceFor(
  app: Firebase.app(),
  databaseId: FirebaseEnv.databaseId,
);

FirebaseFunctions appFunctions() =>
    FirebaseFunctions.instanceFor(region: FirebaseEnv.functionsRegion);

/// The app's Cloud Functions are grouped under `app` (functions/src/app), so
/// `reportIssue` is deployed as `app-reportIssue`.
HttpsCallable appCallable(String name, {FirebaseFunctions? functions}) =>
    (functions ?? appFunctions()).httpsCallable('app-$name');

/// Points every Firebase service at the local emulators when
/// [FirebaseEnv.useEmulators] is set. Call once, right after
/// `Firebase.initializeApp`.
Future<void> connectEmulatorsIfEnabled() async {
  if (!FirebaseEnv.useEmulators) return;
  const host = FirebaseEnv.emulatorHost;
  // FlutterFire would rewrite 127.0.0.1 to 10.0.2.2 on Android, which only
  // works on an Android emulator. Use the host exactly as configured.
  await FirebaseAuth.instance.useAuthEmulator(
    host,
    FirebaseEnv.authPort,
    automaticHostMapping: false,
  );
  appFirestore().useFirestoreEmulator(
    host,
    FirebaseEnv.firestorePort,
    automaticHostMapping: false,
  );
  await FirebaseStorage.instance.useStorageEmulator(
    host,
    FirebaseEnv.storagePort,
    automaticHostMapping: false,
  );
  appFunctions().useFunctionsEmulator(
    host,
    FirebaseEnv.functionsPort,
    automaticHostMapping: false,
  );
}
