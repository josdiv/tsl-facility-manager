import 'package:cloud_firestore/cloud_firestore.dart';

import '../../../core/firebase/dashboard_format.dart';
import '../../../core/firebase/firebase_env.dart';
import '../../profile/domain/user_profile.dart';
import '../domain/chat.dart';

/// Chats: a job's in the dashboard's `workorder_message` records, which the
/// dashboard's own chat shares, and support in `app_support/{uid}/messages`.
/// The previews are kept by Cloud Functions.
class FirestoreChatRepository implements ChatRepository {
  FirestoreChatRepository({FirebaseFirestore? firestore})
    : _db = firestore ?? appFirestore();

  final FirebaseFirestore _db;

  @override
  Stream<List<ChatMessage>> watch(ChatRef chat) => switch (chat) {
    WorkOrderChat(:final workOrderId) =>
      _db
          .collection('workorder_message')
          .where('workOrderId', isEqualTo: workOrderId)
          .snapshots()
          .map(
            (snap) =>
                [for (final doc in snap.docs) jobMessageFrom(doc.data())]
                  ..sort((a, b) => a.sentAt.compareTo(b.sentAt)),
          ),
    SupportChat(:final uid) =>
      _db
          .collection('app_support/$uid/messages')
          .orderBy('sentAt')
          .snapshots()
          .map(
            (snap) => [for (final doc in snap.docs) messageFromDoc(doc.data())],
          ),
  };

  @override
  Future<void> send(ChatRef chat, String text, UserProfile sender) async {
    try {
      // Offline, Firestore keeps the message and sends it later, so don't
      // wait for the server here.
      switch (chat) {
        case WorkOrderChat(:final workOrderId):
          final doc = _db.collection('workorder_message').doc();
          final id = 'MSG_app_${doc.id}';
          _db.doc('workorder_message/$id').set({
            'msgId': id,
            'workOrderId': workOrderId,
            'senderId': sender.uid,
            'senderType': sender.role.path,
            'senderName': sender.name,
            'message': text,
            'sendDateTime': FieldValue.serverTimestamp(),
          }).ignore();
        case SupportChat(:final uid):
          _db.collection('app_support/$uid/messages').add({
            'text': text,
            'senderId': sender.uid,
            'senderName': sender.name,
            'senderRole': sender.role.path,
            'sentAt': FieldValue.serverTimestamp(),
          }).ignore();
      }
    } on FirebaseException {
      throw const ChatFailure('Your message couldn’t be sent. Try again.');
    }
  }
}

/// A job message from its `workorder_message` record. The dashboard sends as
/// `admin`. A message still waiting for the server has no time yet, so it
/// shows as sent now.
ChatMessage jobMessageFrom(Map<String, dynamic> d) {
  final role = textOf(d['senderType']) ?? '';
  return ChatMessage(
    text: textOf(d['message']) ?? '',
    senderId: textOf(d['senderId']) ?? '',
    senderName: textOf(d['senderName']) ?? (role == 'admin' ? 'TSL admin' : ''),
    senderRole: role,
    sentAt: momentOf(d['sendDateTime']) ?? DateTime.now(),
  );
}

/// A support message from its document.
ChatMessage messageFromDoc(Map<String, dynamic> d) => ChatMessage(
  text: d['text'] as String? ?? '',
  senderId: d['senderId'] as String? ?? '',
  senderName: d['senderName'] as String? ?? '',
  senderRole: d['senderRole'] as String? ?? '',
  sentAt: (d['sentAt'] as Timestamp?)?.toDate() ?? DateTime.now(),
);
