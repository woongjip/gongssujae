import { initializeApp } from "firebase/app";
import {
  getFirestore, collection, addDoc, updateDoc, deleteDoc,
  doc, onSnapshot, query, orderBy, serverTimestamp,
  setDoc, getDoc, where, getDocs, increment, deleteField,
  arrayUnion, arrayRemove, Timestamp
} from "firebase/firestore";
import {
  getAuth, createUserWithEmailAndPassword,
  signInWithEmailAndPassword, onAuthStateChanged, signOut,
  sendPasswordResetEmail, sendEmailVerification, deleteUser
} from "firebase/auth";
import { getMessaging, getToken, onMessage, isSupported } from "firebase/messaging";
import { getStorage, ref as storageRef, uploadBytes, getDownloadURL, deleteObject } from "firebase/storage";
import { getAnalytics, logEvent as _logEvent, isSupported as isAnalyticsSupported } from "firebase/analytics";

const firebaseConfig = {
  apiKey: "AIzaSyBRvtpDpSO6JAT-UJHVApDmLCXhanIFuqM",
  authDomain: "gonssujae.firebaseapp.com",
  projectId: "gonssujae",
  storageBucket: "gonssujae.firebasestorage.app",
  messagingSenderId: "779975780698",
  appId: "1:779975780698:web:6d82afbd89c7fb5d0cab63",
  measurementId: "G-YJL3VCPTJW"
};

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app);
export const auth = getAuth(app);
export const storage = getStorage(app);

let _analytics = null;
isAnalyticsSupported().then(ok => {
  if (!ok) return;
  _analytics = getAnalytics(app);
  console.log('[공쓰재] Firebase Analytics 초기화 완료');
}).catch(e => console.warn('[공쓰재] Analytics 초기화 실패:', e));

export function logEvent(name, params) {
  if (_analytics) try { _logEvent(_analytics, name, params); } catch (_) {}
}
export { storageRef, uploadBytes, getDownloadURL, deleteObject };

export const VAPID_KEY = "BCgJza_FMPGfPIr977rEmVY1bQR06sb8p5gPmyc5tMe5_OUzR6fMWN7IpOdCYFmIUPUMIeEzQz2paKo3xGd-kYY";

export async function getMessagingInstance() {
  try {
    const supported = await isSupported();
    if (!supported) return null;
    return getMessaging(app);
  } catch { return null; }
}

// 같은 토큰이라도 이 간격이 지나면 fcmTokenUpdatedAt 을 다시 기록 (토큰 나이 추적)
const FCM_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
let _lastFcmCheck = 0;
let _fcmBusy = false;

// getToken 실패 시 3초 뒤 1회 재시도 (iOS 앱에서 서비스워커 준비 전 호출되는 경우 대비)
async function getTokenWithRetry(msg) {
  try {
    return await getToken(msg, { vapidKey: VAPID_KEY });
  } catch (e) {
    console.warn("FCM getToken 실패, 3초 후 재시도:", e);
    await new Promise(r => setTimeout(r, 3000));
    return await getToken(msg, { vapidKey: VAPID_KEY });
  }
}

// 토큰을 userPrivate(본인·어드민만 읽기)에 저장. 전환기 동안 users.fcmToken 에도 함께 기록.
// force 가 아니면, 저장된 토큰이 같고 7일 이내로 갱신됐으면 쓰기를 생략한다.
async function saveFcmToken(uid, token, { force = false } = {}) {
  if (!force) {
    try {
      const snap = await getDoc(doc(db, "userPrivate", uid));
      const d = snap.exists() ? snap.data() : {};
      const age = d.fcmTokenUpdatedAt?.toMillis ? Date.now() - d.fcmTokenUpdatedAt.toMillis() : Infinity;
      if (d.fcmToken === token && age < FCM_REFRESH_MS) return;
    } catch (e) { /* 읽기 실패 시 그냥 쓴다 */ }
  }
  await setDoc(doc(db, "userPrivate", uid), { fcmToken: token, fcmTokenUpdatedAt: serverTimestamp() }, { merge: true });
  try { await updateDoc(doc(db, "users", uid), { fcmToken: token }); }
  catch (e) { console.warn("users.fcmToken 호환 쓰기 실패(무시):", e); }
}

// 이미 권한이 있을 때만 조용히 토큰 갱신. 앱 시작·복귀 시 호출.
// minIntervalMs: 이 간격 안에 성공한 적이 있으면 건너뜀 (복귀 시 과도한 호출 방지)
export async function registerFCMToken(uid, { minIntervalMs = 0 } = {}) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  if (minIntervalMs && Date.now() - _lastFcmCheck < minIntervalMs) return;
  if (_fcmBusy) return;
  _fcmBusy = true;
  try {
    const msg = await getMessagingInstance();
    if (!msg) return;
    const token = await getTokenWithRetry(msg);
    if (!token) return;
    await saveFcmToken(uid, token);
    _lastFcmCheck = Date.now();
  } catch (e) { console.warn("FCM 등록 실패:", e); }
  finally { _fcmBusy = false; }
}

// 사용자 액션(버튼 클릭)에서만 호출 — 권한 요청 포함
export async function requestAndRegisterFCM(uid) {
  if (typeof Notification === "undefined") return false;
  const msg = await getMessagingInstance();
  if (!msg) return false;
  try {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") return false;
    const token = await getTokenWithRetry(msg);
    if (!token) return false;
    await saveFcmToken(uid, token, { force: true });
    _lastFcmCheck = Date.now();
    return true;
  } catch (e) { console.warn("FCM 등록 실패:", e); return false; }
}

export async function unregisterFCMToken(uid) {
  try {
    await setDoc(doc(db, "userPrivate", uid), { fcmToken: deleteField(), fcmTokenUpdatedAt: deleteField() }, { merge: true });
  } catch (e) { console.warn("FCM 토큰 제거 실패(userPrivate):", e); }
  try { await updateDoc(doc(db, "users", uid), { fcmToken: deleteField() }); }
  catch (e) { console.warn("FCM 토큰 제거 실패(users):", e); }
}

export {
  collection, addDoc, updateDoc, deleteDoc, doc,
  onSnapshot, query, orderBy, serverTimestamp,
  setDoc, getDoc, where, getDocs, increment, deleteField,
  arrayUnion, arrayRemove, Timestamp,
  createUserWithEmailAndPassword, signInWithEmailAndPassword,
  onAuthStateChanged, signOut, sendPasswordResetEmail, sendEmailVerification, deleteUser,
};
