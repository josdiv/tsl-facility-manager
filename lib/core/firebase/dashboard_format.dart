import 'package:cloud_firestore/cloud_firestore.dart';

/// Reading the admin dashboard's records, which store some values as text:
/// dates and times as Lagos strings ("2026-12-05", "14:30:00"), numbers as
/// "25", statuses as "Active".

/// Lagos is UTC+1 all year.
const _lagosOffset = Duration(hours: 1);

/// A non-blank string, trimmed, or null.
String? textOf(Object? value) {
  if (value is String) return value.trim().isEmpty ? null : value.trim();
  if (value is num) return '$value';
  return null;
}

/// A number, also from text such as "25".
num? numberOf(Object? value) => switch (value) {
  num n => n,
  String s => num.tryParse(s.trim()),
  _ => null,
};

/// The same word whatever its case or spacing: "In Progress" → "in progress".
String wordOf(Object? value) =>
    (textOf(value) ?? '').toLowerCase().replaceAll(RegExp(r'[\s_-]+'), ' ');

/// Active unless the record says otherwise.
bool isActiveRecord(Object? status) {
  final word = wordOf(status);
  return word.isEmpty || word == 'active';
}

/// A Lagos date ("2026-12-05") and optional time ("14:30" or "14:30:09").
DateTime? lagosDateTime(Object? date, [Object? time]) {
  final d = RegExp(r'^(\d{4})-(\d{2})-(\d{2})').firstMatch(textOf(date) ?? '');
  if (d == null) return null;
  final t = RegExp(r'^(\d{1,2}):(\d{2})(?::(\d{2}))?')
      .firstMatch(textOf(time) ?? '');
  int part(RegExpMatch? m, int i) => int.tryParse(m?.group(i) ?? '') ?? 0;
  return DateTime.utc(
    part(d, 1),
    part(d, 2),
    part(d, 3),
    part(t, 1),
    part(t, 2),
    part(t, 3),
  ).subtract(_lagosOffset).toLocal();
}

/// A moment the app or the dashboard wrote: a Firestore timestamp, or Lagos
/// text such as "2026-12-05 14:30:09".
DateTime? momentOf(Object? value) {
  if (value is Timestamp) return value.toDate();
  if (value is DateTime) return value;
  final s = textOf(value);
  if (s == null) return null;
  final parts = s.split(RegExp(r'[ T]'));
  return lagosDateTime(parts.first, parts.length > 1 ? parts[1] : null);
}

/// A list of strings, also from one string (some dashboard fields hold a
/// single link).
List<String> textList(Object? value) => switch (value) {
  List<Object?> list => [for (final item in list) ?textOf(item)],
  String s when s.trim().isNotEmpty => [s.trim()],
  _ => const [],
};

/// A facility's position and radius from its `location` record, which has
/// one longitude spelt "longitute". Null when the dashboard hasn't set it.
({double latitude, double longitude, double radiusM})? siteOf(
  Map<String, dynamic> location,
) {
  final latitude = numberOf(location['latitude'])?.toDouble();
  final longitude = numberOf(location['longitude'] ?? location['longitute'])
      ?.toDouble();
  final radius = numberOf(location['radius'])?.toDouble();
  if (latitude == null || longitude == null) return null;
  if (latitude == 0 && longitude == 0) return null;
  return (
    latitude: latitude,
    longitude: longitude,
    radiusM: radius != null && radius > 0 ? radius : 100,
  );
}
