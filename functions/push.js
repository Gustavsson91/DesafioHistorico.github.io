/**
 * Avisos (notificaciones push) — Desafío Histórico
 *
 * Usa Web Push estándar (librería web-push, claves VAPID). Funciona en Android (Chrome) y en iPhone/iPad
 * solo si la app está instalada en la pantalla de inicio (iOS 16.4 o más).
 *
 *   pushRegister       el alumno activa los avisos: se guarda su suscripción (colección pushSubs, cerrada a los navegadores).
 *   pushUnregister     el alumno desactiva los avisos.
 *   pushNotifyRoom     (docente) avisa a los alumnos de un año que hay sala en vivo abierta.
 *   pushNotifyDuel     (alumno) avisa al rival de un reto recibido, o del resultado de un duelo. Se verifica contra el duelo.
 *   pushBroadcast      (docente) aviso manual a todos, a un año o a una división.
 */

const { onCall, HttpsError } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const webpush = require("web-push");

if (!admin.apps.length) admin.initializeApp();
const db = admin.firestore();
const OPTS = { region: "us-central1", enforceAppCheck: false };

// Claves VAPID: la pública también está en la página; la privada solo vive acá, en el servidor.
const VAPID_PUBLIC = "BALmG9jonprE4b1oUHw-t0YI4NFIQ91whY3_7h1AQpTo_YT8dCo_u2bSn-YOV48L0I0ziX0tnH2xKn40G7tOhlY";
const VAPID_PRIVATE = "PhKA9fw-7AEi4FDvGZ134E7-_nSzfejyiTwawITqvmo";
webpush.setVapidDetails("mailto:gustynickolas@gmail.com", VAPID_PUBLIC, VAPID_PRIVATE);

const APP_ID_RE = /^[A-Za-z0-9_.-]{1,60}$/;
const MAX_SUBS_PER_USER = 3;

function clean(value, max) {
  return String(value == null ? "" : value).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
}

function requireAuth(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Hace falta una sesión iniciada.");
  return request.auth;
}

function requireTeacher(request) {
  const auth = requireAuth(request);
  const t = auth.token || {};
  if (!(t.teacher === true && Number(t.teacherUntil) > Date.now())) throw new HttpsError("permission-denied", "Solo el docente puede hacer esto.");
  return auth;
}

function studentOf(auth) {
  const t = auth.token || {};
  if (t.student === true && t.studentName && t.division) {
    return { name: String(t.studentName), division: String(t.division), year: String(t.division).charAt(0) === "3" ? "3° Año" : String(t.division).charAt(0) === "4" ? "4° Año" : "" };
  }
  return null;
}

function appIdOf(data) {
  const id = clean(data && data.appId, 60) || "desafio-historico-gnq";
  if (!APP_ID_RE.test(id)) throw new HttpsError("invalid-argument", "Identificador de aplicación inválido.");
  return id;
}

function validSubscription(sub) {
  return sub && typeof sub.endpoint === "string" && /^https:\/\//.test(sub.endpoint) && sub.endpoint.length < 600
    && sub.keys && typeof sub.keys.p256dh === "string" && typeof sub.keys.auth === "string";
}

// Envía a una lista de documentos pushSubs; borra las suscripciones vencidas. Devuelve cuántos avisos salieron.
async function sendToDocs(docs, message) {
  const payload = JSON.stringify({ title: clean(message.title, 80), body: clean(message.body, 200), url: message.url || "./", tag: message.tag || "desafio" });
  let sent = 0;
  for (const doc of docs) {
    const data = doc.data();
    const keep = [];
    for (const sub of data.subs || []) {
      try {
        await webpush.sendNotification(sub, payload, { TTL: 3600, urgency: "high" });
        sent += 1;
        keep.push(sub);
      } catch (error) {
        if (!(error && (error.statusCode === 404 || error.statusCode === 410))) keep.push(sub);
      }
    }
    if (keep.length !== (data.subs || []).length) await doc.ref.update({ subs: keep });
  }
  return sent;
}

exports.pushRegister = onCall(OPTS, async request => {
  const auth = requireAuth(request);
  const student = studentOf(auth);
  if (!student) throw new HttpsError("permission-denied", "Solo los alumnos con sesión pueden activar avisos.");
  const sub = request.data && request.data.subscription;
  if (!validSubscription(sub)) throw new HttpsError("invalid-argument", "Suscripción inválida.");
  const ref = db.collection("pushSubs").doc(auth.uid);
  const snap = await ref.get();
  const subs = (snap.exists ? snap.data().subs || [] : []).filter(s => s.endpoint !== sub.endpoint);
  subs.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
  await ref.set({ uid: auth.uid, name: student.name, division: student.division, year: student.year, subs: subs.slice(-MAX_SUBS_PER_USER), updatedAt: Date.now() });
  return { ok: true };
});

exports.pushUnregister = onCall(OPTS, async request => {
  const auth = requireAuth(request);
  const endpoint = clean(request.data && request.data.endpoint, 600);
  const ref = db.collection("pushSubs").doc(auth.uid);
  const snap = await ref.get();
  if (snap.exists) {
    const subs = (snap.data().subs || []).filter(s => !endpoint || s.endpoint !== endpoint);
    if (subs.length) await ref.update({ subs }); else await ref.delete();
  }
  return { ok: true };
});

exports.pushNotifyRoom = onCall(OPTS, async request => {
  requireTeacher(request);
  const year = clean(request.data && request.data.year, 20);
  const division = clean(request.data && request.data.division, 60);
  let query = db.collection("pushSubs");
  if (division) query = query.where("division", "==", division);
  else if (year) query = query.where("year", "==", year);
  const snap = await query.get();
  const sent = await sendToDocs(snap.docs, { title: "🟢 ¡Sala en vivo abierta!", body: (division || year ? (division || year) + ": " : "") + "Entrá a Desafío Histórico y tocá «Unirme» para esperar en el lobby.", tag: "sala" });
  return { ok: true, sent };
});

exports.pushNotifyDuel = onCall(OPTS, async request => {
  const auth = requireAuth(request);
  const student = studentOf(auth);
  if (!student) throw new HttpsError("permission-denied", "Solo los alumnos pueden hacer esto.");
  const code = clean(request.data && request.data.code, 40);
  const kind = request.data && request.data.kind === "result" ? "result" : "challenge";
  const appId = appIdOf(request.data);
  if (!code) throw new HttpsError("invalid-argument", "Falta el duelo.");
  const duelSnap = await db.collection("artifacts").doc(appId).collection("public").doc("data").collection("duels").doc(code).get();
  if (!duelSnap.exists) throw new HttpsError("not-found", "No se encontró el duelo.");
  const duel = duelSnap.data();
  const host = duel.host || {};
  const guest = duel.guest || {};
  const isHost = host.uid === auth.uid;
  const isGuest = guest.uid === auth.uid;
  if (!isHost && !isGuest) throw new HttpsError("permission-denied", "No participás de ese duelo.");

  let targetUid, message;
  if (kind === "challenge") {
    if (!isHost || !guest.uid) throw new HttpsError("permission-denied", "Solo quien reta puede avisar.");
    targetUid = guest.uid;
    message = { title: "⚔️ ¡Te retaron a un duelo!", body: clean(host.name, 60) + " te desafió. Entrá a Desafío Histórico para jugarlo.", tag: "duelo-" + code };
  } else {
    const done = (p) => p && (p.finished || p.abandoned);
    if (!done(host) || !done(guest)) throw new HttpsError("failed-precondition", "El duelo todavía no terminó.");
    targetUid = isHost ? guest.uid : host.uid;
    message = { title: "🏆 Ya hay resultado de tu duelo", body: "Entrá a Desafío Histórico para ver cómo te fue.", tag: "duelo-" + code };
  }
  // Un aviso por duelo y tipo.
  const logRef = db.collection("pushLog").doc(appId + "_" + code + "_" + kind);
  const logSnap = await logRef.get();
  if (logSnap.exists) return { ok: true, sent: 0, repeated: true };
  await logRef.set({ at: Date.now(), by: auth.uid });
  const target = await db.collection("pushSubs").doc(targetUid).get();
  const sent = target.exists ? await sendToDocs([target], message) : 0;
  return { ok: true, sent };
});

// Lista de alumnos con avisos activados (solo docente): nombre, división y cantidad de dispositivos.
exports.pushSubscribers = onCall(OPTS, async request => {
  requireTeacher(request);
  const snap = await db.collection("pushSubs").get();
  const rows = [];
  snap.docs.forEach(doc => {
    const d = doc.data() || {};
    const devices = Array.isArray(d.subs) ? d.subs.length : 0;
    if (!devices) return;
    rows.push({ name: String(d.name || "(sin nombre)").slice(0, 80), division: String(d.division || ""), year: String(d.year || ""), devices, updatedAt: Number(d.updatedAt) || 0 });
  });
  rows.sort((a, b) => a.division.localeCompare(b.division, "es") || a.name.localeCompare(b.name, "es"));
  return { ok: true, total: rows.length, students: rows };
});

exports.pushBroadcast = onCall(OPTS, async request => {
  requireTeacher(request);
  const data = request.data || {};
  const title = clean(data.title, 80);
  const body = clean(data.body, 200);
  if (!title || !body) throw new HttpsError("invalid-argument", "Escribí el título y el mensaje.");
  const year = clean(data.year, 20);
  const division = clean(data.division, 60);
  let query = db.collection("pushSubs");
  if (division) query = query.where("division", "==", division);
  else if (year) query = query.where("year", "==", year);
  const snap = await query.get();
  // Destinatarios: "students" (alumnos registrados), "guests" (invitados con cuenta) o todos si no se elige.
  // Los invitados tienen id de cuenta que empieza con "o_"; los alumnos, con "s_".
  const audience = clean(data.audience, 20);
  const docs = snap.docs.filter(doc => {
    const isGuest = doc.id.startsWith("o_");
    if (audience === "guests") return isGuest;
    if (audience === "students") return !isGuest;
    return true;
  });
  // Dirección a la que lleva el aviso al tocarlo. Solo se aceptan destinos de la propia app.
  const url = data.url === "./?datos=1" ? "./?datos=1" : "./";
  const sent = await sendToDocs(docs, { title, body, tag: "aviso", url });
  return { ok: true, sent, recipients: docs.length };
});
