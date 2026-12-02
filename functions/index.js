const { onDocumentCreated, onDocumentUpdated, onDocumentWritten } = require("firebase-functions/v2/firestore");
const admin = require("firebase-admin");
admin.initializeApp();

// 발송 대상 조회: FCM 토큰(userPrivate 우선, 없으면 users — 전환기 fallback) + 알림 설정(notify)
async function getPushTarget(uid) {
  const priv = await admin.firestore().doc(`userPrivate/${uid}`).get();
  const d = priv.data() || {};
  let token = d.fcmToken || null;
  if (!token) {
    const user = await admin.firestore().doc(`users/${uid}`).get();
    token = user.data()?.fcmToken || null;
  }
  return { token, notify: d.notify || {} };
}

// 무효 토큰 제거: 저장된 값이 방금 실패한 토큰과 같을 때만 지운다
// (그 사이 클라이언트가 새 토큰으로 갱신했다면 건드리지 않음)
async function clearFcmToken(uid, badToken) {
  const del = admin.firestore.FieldValue.delete();
  const privRef = admin.firestore().doc(`userPrivate/${uid}`);
  const userRef = admin.firestore().doc(`users/${uid}`);
  const [priv, user] = await Promise.all([privRef.get(), userRef.get()]);
  if (priv.data()?.fcmToken === badToken) {
    await privRef.update({ fcmToken: del, fcmTokenUpdatedAt: del });
  }
  if (user.data()?.fcmToken === badToken) {
    await userRef.update({ fcmToken: del });
  }
}

// 새 채팅 메시지 → 수신자에게 FCM 푸시 알림
exports.onNewMessage = onDocumentCreated(
  "chats/{chatId}/messages/{messageId}",
  async (event) => {
    const msg = event.data.data();
    const chatId = event.params.chatId;

    const chatDoc = await admin.firestore().doc(`chats/${chatId}`).get();
    if (!chatDoc.exists) return;

    const { participants, itemTitle } = chatDoc.data();
    const recipientId = participants?.find((uid) => uid !== msg.from);

    console.log("[onNewMessage]", JSON.stringify({
      chatId,
      from: msg.from,
      participants,
      recipientId: recipientId || null,
      senderEqualsRecipient: msg.from === recipientId,
    }));

    // 안전장치: recipient를 못 찾거나 발신자 본인이면 중단
    if (!recipientId) {
      console.log("[onNewMessage] recipientId 없음 — 종료");
      return;
    }
    if (recipientId === msg.from) {
      console.log("[onNewMessage] recipientId === msg.from — 발신자 본인. 종료");
      return;
    }

    const { token: fcmToken, notify } = await getPushTarget(recipientId);

    console.log("[onNewMessage]", JSON.stringify({
      tokenTargetUid: recipientId,
      hasToken: !!fcmToken,
      chatEnabled: notify.chat !== false,
    }));

    // 수신자가 채팅 알림을 껐으면 발송하지 않는다 (설정이 없으면 켜짐 — 기존 사용자 영향 없음)
    if (notify.chat === false) return;
    if (!fcmToken) return;

    // 수신자의 안 읽은 메시지 총 개수 계산 (unreadCount.[recipientId] 합산)
    // sendMsg에서 increment를 addDoc 전에 먼저 커밋하므로 +1 보정 없이 그대로 합산한다.
    const chatsSnap = await admin.firestore()
      .collection("chats")
      .where("participants", "array-contains", recipientId)
      .get();

    const unreadMsgCount = chatsSnap.docs.reduce((sum, d) => {
      return sum + (d.data().unreadCount?.[recipientId] || 0);
    }, 0);

    console.log("[onNewMessage]", JSON.stringify({ unreadMsgCount }));

    await admin.messaging().send({
      token: fcmToken,
      notification: {
        title: msg.fromName || "공쓰재 새 메시지",
        body: msg.text,
      },
      data: { chatId, itemTitle: itemTitle || "", badge: String(unreadMsgCount) },
      apns: {
        payload: { aps: { sound: "default", badge: unreadMsgCount } },
      },
      android: {
        notification: { sound: "default", channelId: "chat" },
      },
    }).catch(async (err) => {
      const code = err?.errorInfo?.code;
      console.error("[onNewMessage] FCM 전송 실패:", code, err?.message);
      // 토큰이 등록 해제된 경우에만 제거한다.
      // invalid-argument 는 페이로드 문제로도 나므로 정상 토큰을 지우지 않는다.
      if (code === "messaging/registration-token-not-registered") {
        await clearFcmToken(recipientId, fcmToken);
        console.log("[onNewMessage] 무효 토큰 제거:", recipientId);
      }
    });
  }
);

// FCM 토큰 중복 정리: 같은 토큰이 다른 계정에 남아있으면 서버에서 제거
exports.onFcmTokenUpdated = onDocumentUpdated("users/{uid}", async (event) => {
  const before = event.data.before.data()?.fcmToken;
  const after  = event.data.after.data()?.fcmToken;
  // 토큰이 새로 생기거나 바뀐 경우만 처리
  if (!after || after === before) return;

  const uid = event.params.uid;
  const snap = await admin.firestore()
    .collection("users")
    .where("fcmToken", "==", after)
    .get();

  const stale = snap.docs.filter(d => d.id !== uid);
  if (stale.length === 0) return;

  await Promise.all(stale.map(d => d.ref.update({ fcmToken: admin.firestore.FieldValue.delete() })));
  console.log("[onFcmTokenUpdated] 중복 토큰 제거:", stale.map(d => d.id));
});

// FCM 토큰 중복 정리 (userPrivate 기준): 같은 토큰이 다른 계정에 남아있으면 제거
// 전환기 동안 users.fcmToken 의 중복도 함께 정리한다.
exports.onPrivateFcmTokenWritten = onDocumentWritten("userPrivate/{uid}", async (event) => {
  const before = event.data.before.data()?.fcmToken;
  const after  = event.data.after.data()?.fcmToken;
  if (!after || after === before) return;

  const uid = event.params.uid;
  const del = admin.firestore.FieldValue.delete();
  const [privSnap, userSnap] = await Promise.all([
    admin.firestore().collection("userPrivate").where("fcmToken", "==", after).get(),
    admin.firestore().collection("users").where("fcmToken", "==", after).get(),
  ]);

  const stalePriv  = privSnap.docs.filter(d => d.id !== uid);
  const staleUsers = userSnap.docs.filter(d => d.id !== uid);
  if (stalePriv.length === 0 && staleUsers.length === 0) return;

  await Promise.all([
    ...stalePriv.map(d => d.ref.update({ fcmToken: del, fcmTokenUpdatedAt: del })),
    ...staleUsers.map(d => d.ref.update({ fcmToken: del })),
  ]);
  console.log("[onPrivateFcmTokenWritten] 중복 토큰 제거:", JSON.stringify({
    userPrivate: stalePriv.map(d => d.id),
    users: staleUsers.map(d => d.id),
  }));
});

// 거래 후기 → 판매자 공연온도 업데이트
exports.onReviewCreated = onDocumentWritten("reviews/{reviewId}", async (event) => {
  // 새로 생성된 문서만 처리 (중복 평가 방지)
  // exists는 DocumentSnapshot의 boolean 프로퍼티 (메서드 아님)
  if (event.data.before.exists) {
    console.log("[onReviewCreated] 이미 존재하는 리뷰 — 중복 무시:", event.params.reviewId);
    return;
  }

  const review = event.data.after.data();
  const { revieweeId, delta } = review;

  if (!revieweeId || delta === undefined) {
    console.error("[onReviewCreated] 필수 필드 누락:", review);
    return;
  }

  const userRef = admin.firestore().doc(`users/${revieweeId}`);
  const userSnap = await userRef.get();
  if (!userSnap.exists) {
    console.error("[onReviewCreated] reviewee 문서 없음:", revieweeId);
    return;
  }

  const currentTemp = userSnap.data()?.temp ?? 36.5;
  const newTemp = Math.max(30, Math.min(50, +((currentTemp + delta).toFixed(1))));

  await userRef.update({ temp: newTemp });
  console.log("[onReviewCreated]", JSON.stringify({
    reviewId: event.params.reviewId,
    revieweeId,
    currentTemp,
    delta,
    newTemp,
  }));
});
