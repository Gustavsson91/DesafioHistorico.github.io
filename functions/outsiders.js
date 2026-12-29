// =====================================================================
//  INVITADOS CON CUENTA (outsiders)
//  Cualquier persona puede crear una cuenta con nombre, email, programa y contraseña.
//  La cuenta usa el email como identidad (único). Tiene claims de invitado:
//  student, studentName, division "Invitado · {programa}", track, outsider, medalKey.
//  Así suma XP, medallas y desafío diario, pero sale solo en el ranking de invitados.
//
//  outsiderRegister       crea la cuenta (sin sesión previa).
//  teacherOutsiderList    lista de invitados con cuenta (solo docente).
//  teacherOutsiderReset   genera una clave nueva para un invitado (solo docente); la muestra al docente una vez.
// =====================================================================

const crypto = require("crypto");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");

if (!admin.apps.length) admin.initializeApp();
const db = admin.firestore();
const REGION = "us-central1";
const OUTSIDERS = "outsiderAccounts";
const TRACKS = ["3° Año", "4° Año"];
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,120}\.[^\s@]{2,20}$/;

function cleanText(value, max) {
  return String(value == null ? "" : value).trim().slice(0, max);
}

function outsiderUid(email) {
  return "o_" + crypto.createHash("sha256").update(email).digest("hex").slice(0, 24);
}

function outsiderMedalKey(email) {
  return "inv_" + crypto.createHash("sha256").update("medalla|" + email).digest("hex").slice(0, 32);
}

// Clave nueva para invitados: palabra corta de 4 letras + 2 números (6 caracteres), fácil de dictar.
const RESET_WORDS = ["tala", "ombu", "puma", "faro", "vela", "mapa", "maiz", "tero"];
function randomPassword() {
  const word = RESET_WORDS[crypto.randomInt(RESET_WORDS.length)];
  return word + String(crypto.randomInt(10, 100));
}

function isTeacher(token) {
  return Boolean(token && token.teacher === true && Number(token.teacherUntil) > Date.now());
}

function requireTeacherCall(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Ingresá primero como docente.");
  if (!isTeacher(request.auth.token)) throw new HttpsError("permission-denied", "Ingresá primero como docente.");
}

exports.outsiderRegister = onCall({ region: REGION }, async (request) => {
  const data = request.data || {};
  const name = cleanText(data.name, 60);
  const email = cleanText(data.email, 120).toLowerCase();
  const track = cleanText(data.track, 10);
  const password = typeof data.password === "string" ? data.password : "";
  if (name.length < 2) return { ok: false, reason: "name" };
  if (!EMAIL_RE.test(email)) return { ok: false, reason: "email" };
  if (!TRACKS.includes(track)) return { ok: false, reason: "track" };
  if (password.length < 8 || password.length > 100) return { ok: false, reason: "password" };

  const uid = outsiderUid(email);
  const claims = {
    student: true,
    studentName: name,
    division: "Invitado · " + track,
    track,
    outsider: true,
    medalKey: outsiderMedalKey(email)
  };
  try {
    await admin.auth().createUser({ uid, email, password, displayName: name });
  } catch (e) {
    if (e && (e.code === "auth/uid-already-exists" || e.code === "auth/email-already-exists")) return { ok: false, reason: "exists" };
    console.error("No se pudo crear la cuenta de invitado:", e);
    throw new HttpsError("internal", "No se pudo crear la cuenta. Intentá de nuevo en un momento.");
  }
  try {
    await admin.auth().setCustomUserClaims(uid, claims);
    await db.collection(OUTSIDERS).doc(uid).set({ name, email, track, createdAt: Date.now() });
  } catch (e) {
    console.error("Cuenta de invitado sin claims, se borra:", e);
    try { await admin.auth().deleteUser(uid); } catch (_) {}
    throw new HttpsError("internal", "No se pudo crear la cuenta. Intentá de nuevo en un momento.");
  }
  return { ok: true, email };
});

exports.teacherOutsiderList = onCall({ region: REGION }, async (request) => {
  requireTeacherCall(request);
  const snap = await db.collection(OUTSIDERS).get();
  const docs = snap.docs;
  const blocked = new Map();
  for (let i = 0; i < docs.length; i += 100) {
    const batch = docs.slice(i, i + 100).map(d => ({ uid: d.id }));
    const res = await admin.auth().getUsers(batch);
    res.users.forEach(u => blocked.set(u.uid, u.disabled === true));
  }
  return { accounts: docs.map(d => ({ uid: d.id, name: d.data().name, email: d.data().email, track: d.data().track, createdAt: Number(d.data().createdAt) || 0, blocked: blocked.get(d.id) === true, medalKey: outsiderMedalKey(String(d.data().email || "")) })) };
});

// Bloquea o desbloquea la cuenta de un invitado. Bloquear corta la sesión en todos sus dispositivos.
exports.teacherOutsiderBlock = onCall({ region: REGION }, async (request) => {
  requireTeacherCall(request);
  const uid = cleanText(request.data && request.data.uid, 80);
  const blocked = request.data && request.data.blocked === true;
  if (!/^o_[a-f0-9]{24}$/.test(uid)) return { ok: false, reason: "uid" };
  const snap = await db.collection(OUTSIDERS).doc(uid).get();
  if (!snap.exists) return { ok: false, reason: "not-found" };
  await admin.auth().updateUser(uid, { disabled: blocked });
  if (blocked) {
    try { await admin.auth().revokeRefreshTokens(uid); } catch (e) {}
  }
  return { ok: true, blocked };
});

// Elimina la cuenta de un invitado (no se puede deshacer). Sus puntajes y medallas quedan guardados.
exports.teacherOutsiderDelete = onCall({ region: REGION }, async (request) => {
  requireTeacherCall(request);
  const uid = cleanText(request.data && request.data.uid, 80);
  if (!/^o_[a-f0-9]{24}$/.test(uid)) return { ok: false, reason: "uid" };
  try {
    await admin.auth().deleteUser(uid);
  } catch (e) {
    if (!e || e.code !== "auth/user-not-found") throw e;
  }
  await db.collection(OUTSIDERS).doc(uid).delete();
  try { await db.collection("pushSubs").doc(uid).delete(); } catch (e) {}
  return { ok: true };
});

exports.teacherOutsiderReset = onCall({ region: REGION }, async (request) => {
  requireTeacherCall(request);
  const uid = cleanText(request.data && request.data.uid, 80);
  if (!/^o_[a-f0-9]{24}$/.test(uid)) return { ok: false, reason: "uid" };
  const snap = await db.collection(OUTSIDERS).doc(uid).get();
  if (!snap.exists) return { ok: false, reason: "not-found" };
  const key = randomPassword();
  await admin.auth().updateUser(uid, { password: key });
  return { ok: true, key };
});

// Ingreso de invitado con nombre + contraseña (sin pedir el email).
// El servidor busca la cuenta por nombre, verifica la contraseña y devuelve un token de sesión.
// No devuelve el email. Si hay más de una cuenta con el mismo nombre, pide ingresar con el email.
const WEB_API_KEY = "AIzaSyC2uSlKDf6lXuQARChocdhNyLeU0BOncwU"; // clave pública de la web (la misma que usa la app)

function normalName(value) {
  return String(value == null ? "" : value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

// Buscar a otro invitado registrado para retarlo (solo invitados con cuenta).
// Acepta usuario (nombre) o email. Devuelve solo nombre, uid y programa; nunca el email.
exports.outsiderFindRival = onCall({ region: REGION }, async (request) => {
  const me = request.auth && request.auth.uid;
  if (!me || !/^o_/.test(me)) throw new HttpsError("permission-denied", "Solo invitados con cuenta pueden buscar rivales.");
  const q = cleanText((request.data || {}).query, 120);
  if (q.length < 2) return { ok: false, status: "notfound" };
  let docs;
  if (q.includes("@")) {
    const email = q.toLowerCase();
    if (!EMAIL_RE.test(email)) return { ok: false, status: "notfound" };
    const d = await db.collection(OUTSIDERS).doc(outsiderUid(email)).get();
    docs = d.exists ? [d] : [];
  } else {
    const name = normalName(q);
    const snap = await db.collection(OUTSIDERS).get();
    docs = snap.docs.filter(d => normalName(d.data().name) === name);
  }
  docs = docs.filter(d => d.id !== me);
  if (docs.length === 0) return { ok: false, status: "notfound" };
  if (docs.length > 1) return { ok: false, status: "ambiguous" };
  const uid = docs[0].id;
  const u = await admin.auth().getUser(uid).catch(() => null);
  if (!u || u.disabled) return { ok: false, status: "notfound" };
  const data = docs[0].data();
  return { ok: true, status: "found", uid, name: String(data.name || ""), division: "Invitado · " + String(data.track || "") };
});

exports.outsiderLoginByName = onCall({ region: REGION }, async (request) => {
  const data = request.data || {};
  const name = normalName(cleanText(data.name, 60));
  const password = String(data.password || "");
  if (name.length < 2) return { ok: false, reason: "invalid" };
  if (password.length < 1 || password.length > 100) return { ok: false, reason: "invalid" };

  const snap = await db.collection(OUTSIDERS).get();
  const matches = snap.docs.filter((d) => normalName(d.data().name) === name);
  if (matches.length === 0) return { ok: false, reason: "invalid" };
  if (matches.length > 1) return { ok: false, reason: "ambiguous" };

  const uid = matches[0].id;
  let email = "";
  try {
    email = (await admin.auth().getUser(uid)).email || "";
  } catch (e) {
    return { ok: false, reason: "invalid" };
  }
  if (!email) return { ok: false, reason: "invalid" };

  // Verifica la contraseña con el servicio de Firebase Auth (la cuenta queda protegida por sus propios límites de intentos).
  const res = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + WEB_API_KEY, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, returnSecureToken: false })
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const code = String((body.error && body.error.message) || "");
    if (code.includes("TOO_MANY_ATTEMPTS")) return { ok: false, reason: "locked" };
    if (code.includes("USER_DISABLED")) return { ok: false, reason: "blocked" };
    return { ok: false, reason: "invalid" };
  }
  const token = await admin.auth().createCustomToken(uid);
  return { ok: true, token };
});
