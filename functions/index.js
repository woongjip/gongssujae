const { onDocumentCreated, onDocumentUpdated, onDocumentWritten } = require("firebase-functions/v2/firestore");
const admin = require("firebase-admin");
admin.initializeApp();

const SITE_URL = "https://twr.or.kr";

// 새 물품·일자리 알림 기본값. false = 옵트인(notify.newItem 이 true 인 사람만), true = 옵트아웃(false 로 끈 사람만 제외).
// 켜짐 전환 시 이 값과 클라이언트(App.jsx)의 NEW_ITEM_NOTIFY_DEFAULT_ON 을 함께 바꾼다.
const NEW_ITEM_NOTIFY_DEFAULT_ON = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 발송 대상 조회: FCM 토큰(userPrivate 우선, 없으면 users — 전환기 fallback) + 알림 설정(notify)
async function getPushTarget(uid) {
  const priv = await admin.firestore().doc(`userPrivate/${uid}`).get();
  const d = priv.data() || {};
  let token = d.fcmToken || null;
  if (!token) {
    const user = await admin.firestore().doc(`users/${uid}`).get();
    token = user.data()?.fcmToken || null;
  }
  return { token, notify: d.notify || {}, newPostUnread: d.newPostUnread || 0, keywordCount: d.keywordCount || 0 };
}

// 새 물품·일자리 알림이 켜져 있는지 (설정이 없으면 기본값 적용)
const isNewItemOn = (notify) =>
  NEW_ITEM_NOTIFY_DEFAULT_ON ? notify?.newItem !== false : notify?.newItem === true;

// 키워드 알림이 켜져 있는지: 키워드를 등록했고 토글을 끄지 않은 사용자 (토글 기본값은 켜짐)
const isKeywordOn = (notify, keywordCount) => keywordCount > 0 && notify?.keyword !== false;

// 새 글 몫을 배지에 더할 대상: 새 글 알림 또는 키워드 알림을 받는 사용자
const countsNewPostBadge = (notify, keywordCount) => isNewItemOn(notify) || isKeywordOn(notify, keywordCount);

// 앱 아이콘 배지에 더하는 "안 본 새 글 수" (상한 99)
const NEW_POST_BADGE_CAP = 99;
const newPostBadgePart = (n) => Math.min(Math.max(Number(n) || 0, 0), NEW_POST_BADGE_CAP);

// 수신자의 안 읽은 채팅 총 개수 (unreadCount.[uid] 합산)
// sendMsg에서 increment를 addDoc 전에 먼저 커밋하므로 +1 보정 없이 그대로 합산한다.
async function getChatUnreadTotal(uid) {
  const chatsSnap = await admin.firestore()
    .collection("chats")
    .where("participants", "array-contains", uid)
    .get();
  return chatsSnap.docs.reduce((sum, d) => sum + (d.data().unreadCount?.[uid] || 0), 0);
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

    const { token: fcmToken, notify, newPostUnread, keywordCount } = await getPushTarget(recipientId);

    console.log("[onNewMessage]", JSON.stringify({
      tokenTargetUid: recipientId,
      hasToken: !!fcmToken,
      chatEnabled: notify.chat !== false,
    }));

    // 수신자가 채팅 알림을 껐으면 발송하지 않는다 (설정이 없으면 켜짐 — 기존 사용자 영향 없음)
    if (notify.chat === false) return;
    if (!fcmToken) return;

    // 수신자의 안 읽은 메시지 총 개수 (계산은 getChatUnreadTotal 에 있음 — 로직 변경 없음)
    const unreadMsgCount = await getChatUnreadTotal(recipientId);
    // 앱 아이콘 배지 = 안 읽은 채팅 + 안 본 새 글. 새 글·키워드 알림을 받는 사용자만 더한다
    // (둘 다 끈 사용자는 newPostUnread 가 남아 있어도 무시 → 채팅 배지가 기존과 동일).
    const newPostPart = countsNewPostBadge(notify, keywordCount) ? newPostBadgePart(newPostUnread) : 0;
    const badgeCount = unreadMsgCount + newPostPart;

    console.log("[onNewMessage]", JSON.stringify({ unreadMsgCount, newPostPart, badgeCount }));

    await admin.messaging().send({
      token: fcmToken,
      notification: {
        title: msg.fromName || "공쓰재 새 메시지",
        body: msg.text,
      },
      data: { chatId, itemTitle: itemTitle || "", badge: String(badgeCount) },
      apns: {
        payload: { aps: { sound: "default", badge: badgeCount } },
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

// 새 글 알림 수신자: 설정이 켜진 사용자 중 토큰이 있고 작성자 본인이 아닌 사람.
// 옵트인(기본): notify.newItem == true 만 쿼리. 옵트아웃: 토큰 보유자 전체를 읽어 false 로 끈 사람만 제외.
async function getNewPostRecipients(sellerId) {
  const col = admin.firestore().collection("userPrivate");
  const snap = NEW_ITEM_NOTIFY_DEFAULT_ON
    ? await col.where("fcmToken", ">", "").get()
    : await col.where("notify.newItem", "==", true).get();
  const out = [];
  snap.docs.forEach((d) => {
    if (d.id === sellerId) return;
    const x = d.data();
    if (!x.fcmToken) return;
    const on = NEW_ITEM_NOTIFY_DEFAULT_ON ? x.notify?.newItem !== false : x.notify?.newItem === true;
    if (on) out.push({ uid: d.id, token: x.fcmToken });
  });
  return out;
}

// ── 키워드 알림 ──
// 정규화: NFC, 소문자, 연속 공백은 한 칸으로. 공백을 아예 지우지는 않는다 —
// 지우면 "나의 자전거"가 "의자" 키워드에 걸리는 식으로 단어 경계를 넘는 오탐이 생긴다.
const normText = (s) => String(s || "").normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();

// 글에서 비교할 텍스트: 제목 + 물품명(또는 단체명) + 설명 + 분류(카테고리/분야)
function postSearchText(kind, p) {
  const parts = kind === "items"
    ? [p.title, p.itemName, p.desc, ...(Array.isArray(p.category) ? p.category : [p.category])]
    : [p.title, p.org, p.desc, p.field];
  return normText(parts.filter(Boolean).join(" "));
}

// 사용자 키워드(최대 10개·각 20자) 중 글 텍스트에 부분 일치하는 것. 알림 본문에는 사용자가 입력한 표기를 쓴다.
function matchKeywords(keywords, text) {
  const out = [];
  if (!Array.isArray(keywords)) return out;
  for (const raw of keywords.slice(0, 10)) {
    const k = String(raw || "").trim().slice(0, 20);
    const n = normText(k);
    if (n && text.includes(n) && !out.includes(k)) out.push(k);
  }
  return out;
}

// 키워드 알림 수신자: keywordCount > 0 인 사용자의 keywords 를 글 텍스트와 대조 (부분 일치 스캔)
async function getKeywordRecipients(sellerId, text) {
  const snap = await admin.firestore().collection("userPrivate").where("keywordCount", ">", 0).get();
  const out = [];
  snap.docs.forEach((d) => {
    if (d.id === sellerId) return;
    const x = d.data();
    if (!x.fcmToken || x.notify?.keyword === false) return;
    const keywords = matchKeywords(x.keywords, text);
    if (keywords.length > 0) out.push({ uid: d.id, token: x.fcmToken, keywords });
  });
  return out;
}

// 새 글 알림 수신자의 "안 본 새 글 수"를 +1 하고 증가된 실제 값을 돌려준다 (increment 는 원자적이라 연달아 와도 정확).
async function bumpNewPostUnread(uid) {
  const ref = admin.firestore().doc(`userPrivate/${uid}`);
  await ref.update({ newPostUnread: admin.firestore.FieldValue.increment(1) });
  return (await ref.get()).data()?.newPostUnread || 0;
}

// 수신자별 배지 값 = 안 읽은 채팅 + 안 본 새 글. 계산에 실패하면 undefined — 배지를 싣지 않아 서비스워커가 배지를 건드리지 않는다.
async function computeNewPostBadge(uid) {
  try {
    const [chatUnread, newPostUnread] = await Promise.all([getChatUnreadTotal(uid), bumpNewPostUnread(uid)]);
    return chatUnread + newPostBadgePart(newPostUnread);
  } catch (e) {
    console.error("[notifyNewPost] 배지 계산 실패:", uid, e?.message);
    return undefined;
  }
}

// 새 글(items·jobs) 생성 → 알림을 켠 사용자에게 FCM 푸시. 수정에는 반응하지 않는다(생성 트리거만 사용).
async function notifyNewPost(kind, event) {
  const post = event.data?.data();
  if (!post) return;
  const id = event.params.postId;
  const tag = `[notifyNewPost:${kind}]`;
  if (post.hidden === true) return;

  // 1) 롤백 대비: 클라이언트가 연락처 저장 실패 시 방금 만든 글을 지운다. 잠깐 기다린 뒤 아직 있는지 확인.
  await sleep(5000);
  const fresh = await event.data.ref.get();
  if (!fresh.exists) { console.log(tag, "글이 이미 삭제됨(롤백) — 발송 안 함", id); return; }

  // 2) 중복 제출 대비: 같은 작성자·같은 제목이 60초 안에 더 일찍 생긴 글이 있으면 이 글은 건너뛴다.
  const myMs = post.createdAt?.toMillis?.() ?? Date.now();
  const dup = await admin.firestore().collection(kind)
    .where("sellerId", "==", post.sellerId).where("title", "==", post.title).get();
  const earlier = dup.docs.some((d) => {
    if (d.id === id) return false;
    const c = d.data().createdAt?.toMillis?.();
    if (c == null || Math.abs(c - myMs) > 60 * 1000) return false;
    return c < myMs || (c === myMs && d.id < id);
  });
  if (earlier) { console.log(tag, "60초 내 같은 작성자·제목 중복 — 발송 안 함", id); return; }

  // 3) 이벤트 재전달(at-least-once)로 두 번 보내지 않도록 문서 id 로 선점. 이미 있으면 create 가 실패한다.
  try {
    await admin.firestore().doc(`notifyLog/${kind}_${id}`).create({ at: admin.firestore.FieldValue.serverTimestamp() });
  } catch (e) {
    console.log(tag, "이미 처리된 글 — 발송 안 함", id);
    return;
  }

  const [newItemRecipients, keywordRecipients] = await Promise.all([
    getNewPostRecipients(post.sellerId),
    getKeywordRecipients(post.sellerId, postSearchText(kind, post)),
  ]);
  // 새 물품 알림과 키워드 알림이 모두 해당되는 사용자는 한 명으로 합쳐 한 번만 보낸다 (키워드 문구 우선).
  const targets = new Map(); // uid → { uid, token, keywords }
  newItemRecipients.forEach((r) => targets.set(r.uid, { uid: r.uid, token: r.token, keywords: [] }));
  keywordRecipients.forEach((r) => {
    const t = targets.get(r.uid);
    if (t) t.keywords = r.keywords; else targets.set(r.uid, { uid: r.uid, token: r.token, keywords: r.keywords });
  });
  const recipients = [...targets.values()];
  console.log(tag, JSON.stringify({
    id, sellerId: post.sellerId, recipients: recipients.length,
    newItem: newItemRecipients.length, keyword: keywordRecipients.length,
    both: newItemRecipients.filter((r) => keywordRecipients.some((k) => k.uid === r.uid)).length,
  }));
  if (recipients.length === 0) return;

  // TODO: 사용자당 하루 상한 (현재 생략 — 글이 적음). 수신자 목록 단계에서 오늘 발송 수를 확인해 걸러낼 자리.

  const type = kind === "items" ? "item" : "job";
  const label = kind === "items"
    ? (post.postType === "guhami" ? "구해요" : (post.price > 0 ? "새 판매" : "새 나눔"))
    : (post.jobType === "gujik" ? "새 구직" : "새 구인");
  const path = `/?p=${type}/${id}`;
  // aps.badge 는 넣지 않는다: iOS PWA 는 서비스워커의 setAppBadge(data.badge) 만 쓰고, aps.badge 를 같이 보내면 이중 증가했었다.
  const base = {
    webpush: { fcmOptions: { link: `${SITE_URL}${path}` } },
    apns: { payload: { aps: { sound: "default" } } },
  };
  // 키워드가 맞은 사용자에게는 맞은 키워드를 제목에 표시 ("의자" 또는 "의자 외 1")
  const notificationFor = (r) => r.keywords.length > 0
    ? {
        title: `공쓰재 · 키워드 '${r.keywords[0]}'${r.keywords.length > 1 ? ` 외 ${r.keywords.length - 1}` : ""}`,
        body: `${label} · ${String(post.title || "")}`.slice(0, 100),
      }
    : { title: `공쓰재 · ${label}`, body: String(post.title || "").slice(0, 100) };

  let sent = 0, failed = 0;
  for (let i = 0; i < recipients.length; i += 50) {
    const chunk = recipients.slice(i, i + 50);
    const badges = await Promise.all(chunk.map((r) => computeNewPostBadge(r.uid)));
    const res = await admin.messaging().sendEach(chunk.map((r, idx) => ({
      ...base,
      notification: notificationFor(r),
      token: r.token,
      data: { kind: "newPost", link: path, ...(badges[idx] !== undefined ? { badge: String(badges[idx]) } : {}) },
    })));
    await Promise.all(res.responses.map(async (r, idx) => {
      if (r.success) { sent++; return; }
      failed++;
      const code = r.error?.code;
      console.error(tag, "FCM 전송 실패:", code, chunk[idx].uid);
      if (code === "messaging/registration-token-not-registered") {
        await clearFcmToken(chunk[idx].uid, chunk[idx].token);
      }
    }));
  }
  console.log(tag, JSON.stringify({ id, sent, failed }));
}

exports.onItemCreated = onDocumentCreated("items/{postId}", (event) => notifyNewPost("items", event));
exports.onJobCreated = onDocumentCreated("jobs/{postId}", (event) => notifyNewPost("jobs", event));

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
