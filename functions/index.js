/**
 * Acceso docente en el servidor — Desafío Histórico (Colegio Don Bosco)
 *
 * Tres funciones callable (Firebase Functions v2, región us-central1):
 *   - teacherLogin           valida la clave y, si es correcta, marca la sesión como "docente" por 8 horas.
 *   - teacherChangePassword  cambia la clave (hay que estar ingresado como docente y dar la clave actual).
 *   - teacherLogout          quita la marca de docente.
 *
 * La clave NUNCA está en la página. Se guarda como hash scrypt con sal en Firestore
 * (documento teacherAuth/credentials), que ninguna regla deja leer ni escribir a los navegadores.
 *
 * Clave inicial: 1943. Con el primer ingreso correcto se guarda su hash y desde entonces
 * vale la clave que se haya guardado. Conviene cambiarla apenas se pueda por una más larga.
 *
 * Límite de intentos: contador GLOBAL (no por usuario ni por IP, porque esos datos se pueden falsear).
 * Tras 8 fallos seguidos se bloquea 2 minutos, y cada nuevo bloqueo duplica la espera (tope: 30 minutos).
 * Si el docente se bloquea a sí mismo, puede borrar el documento teacherAuthAttempts/global
 * desde la consola de Firebase (Firestore) y se levanta al instante.
 */

const { onCall, HttpsError } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const crypto = require("crypto");
const { promisify } = require("util");

if (!admin.apps.length) admin.initializeApp();
const db = admin.firestore();
const scrypt = promisify(crypto.scrypt);

const REGION = "us-central1";
const INITIAL_PASSWORD = "1943";
const CREDENTIALS_REF = db.doc("teacherAuth/credentials");
const ATTEMPTS_REF = db.doc("teacherAuthAttempts/global");

const SESSION_MS = 8 * 60 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 6;
const MAX_PASSWORD_LENGTH = 200;
const MAX_FAILS_BEFORE_LOCK = 8;
const LOCK_BASE_MS = 2 * 60 * 1000;
const LOCK_MAX_MS = 30 * 60 * 1000;

const sha256 = (text) => crypto.createHash("sha256").update(text).digest();

function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha256(String(a)), sha256(String(b)));
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(password, salt, 64);
  return { salt: salt.toString("hex"), hash: derived.toString("hex") };
}

async function matchesStored(password, stored) {
  const derived = await scrypt(password, Buffer.from(stored.salt, "hex"), 64);
  const expected = Buffer.from(stored.hash, "hex");
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

function requireAuth(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Hace falta una sesión iniciada.");
  return request.auth.uid;
}

function isTeacherToken(token) {
  return Boolean(token && token.teacher === true && Number(token.teacherUntil) > Date.now());
}

// ------------------------------------------------------ límite de intentos

async function lockSecondsRemaining() {
  const snap = await ATTEMPTS_REF.get();
  const lockedUntil = snap.exists ? Number(snap.data().lockedUntil) || 0 : 0;
  return lockedUntil > Date.now() ? Math.ceil((lockedUntil - Date.now()) / 1000) : 0;
}

async function registerFailure() {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ATTEMPTS_REF);
    const data = snap.exists ? snap.data() : { fails: 0, lockLevel: 0, lockedUntil: 0 };
    const fails = (Number(data.fails) || 0) + 1;
    let lockLevel = Number(data.lockLevel) || 0;
    let lockedUntil = 0;
    let remaining = Math.max(0, MAX_FAILS_BEFORE_LOCK - fails);
    let nextFails = fails;
    if (fails >= MAX_FAILS_BEFORE_LOCK) {
      const duration = Math.min(LOCK_MAX_MS, LOCK_BASE_MS * Math.pow(2, lockLevel));
      lockedUntil = Date.now() + duration;
      lockLevel += 1;
      nextFails = 0;
      remaining = 0;
    }
    tx.set(ATTEMPTS_REF, { fails: nextFails, lockLevel, lockedUntil, updatedAt: Date.now() });
    return {
      remainingAttempts: remaining,
      retryAfterSeconds: lockedUntil ? Math.ceil((lockedUntil - Date.now()) / 1000) : 0,
    };
  });
}

async function clearFailures() {
  await ATTEMPTS_REF.delete().catch(() => {});
}

// ------------------------------------------------------ verificación de clave

async function verifyPassword(password) {
  const snap = await CREDENTIALS_REF.get();
  if (snap.exists) return matchesStored(password, snap.data());

  // Todavía no hay clave guardada: vale la clave inicial, y se guarda su hash.
  if (!safeEqual(password, INITIAL_PASSWORD)) return false;
  const stored = await hashPassword(password);
  await db.runTransaction(async (tx) => {
    const again = await tx.get(CREDENTIALS_REF);
    if (!again.exists) tx.set(CREDENTIALS_REF, { ...stored, createdAt: Date.now(), updatedAt: Date.now() });
  });
  return true;
}

async function guardedVerify(password) {
  const locked = await lockSecondsRemaining();
  if (locked > 0) return { ok: false, reason: "locked", retryAfterSeconds: locked };

  if (await verifyPassword(password)) {
    await clearFailures();
    return { ok: true };
  }
  const failure = await registerFailure();
  return {
    ok: false,
    reason: failure.retryAfterSeconds > 0 ? "locked" : "invalid",
    remainingAttempts: failure.remainingAttempts,
    retryAfterSeconds: failure.retryAfterSeconds,
  };
}

function readPassword(value, label) {
  const text = typeof value === "string" ? value : "";
  if (!text || text.length > MAX_PASSWORD_LENGTH) {
    throw new HttpsError("invalid-argument", label + " no es válida.");
  }
  return text;
}

async function setTeacherClaims(uid, enabled) {
  const user = await admin.auth().getUser(uid);
  const claims = { ...(user.customClaims || {}) };
  if (enabled) {
    claims.teacher = true;
    claims.teacherUntil = Date.now() + SESSION_MS;
  } else {
    delete claims.teacher;
    delete claims.teacherUntil;
  }
  await admin.auth().setCustomUserClaims(uid, claims);
  return claims.teacherUntil || 0;
}

// -------------------------------------------------------------- funciones

exports.teacherLogin = onCall({ region: REGION }, async (request) => {
  const uid = requireAuth(request);
  const password = readPassword(request.data && request.data.password, "La clave");

  const result = await guardedVerify(password);
  if (!result.ok) return result;

  const expiresAt = await setTeacherClaims(uid, true);
  return { ok: true, expiresAt };
});

exports.teacherChangePassword = onCall({ region: REGION }, async (request) => {
  const uid = requireAuth(request);
  if (!isTeacherToken(request.auth.token)) {
    throw new HttpsError("permission-denied", "Ingresá primero como docente.");
  }
  const currentPassword = readPassword(request.data && request.data.currentPassword, "La clave actual");
  const newPassword = readPassword(request.data && request.data.newPassword, "La nueva clave");
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new HttpsError("invalid-argument", "La nueva clave debe tener al menos " + MIN_PASSWORD_LENGTH + " caracteres.");
  }
  if (newPassword === currentPassword) {
    throw new HttpsError("invalid-argument", "La nueva clave debe ser distinta de la actual.");
  }

  const result = await guardedVerify(currentPassword);
  if (!result.ok) return result;

  const stored = await hashPassword(newPassword);
  await CREDENTIALS_REF.set({ ...stored, updatedAt: Date.now(), updatedBy: uid }, { merge: true });
  return { ok: true };
});

exports.teacherLogout = onCall({ region: REGION }, async (request) => {
  const uid = requireAuth(request);
  await setTeacherClaims(uid, false);
  return { ok: true };
});


// =====================================================================
//  CUENTAS DE ALUMNOS
//  Cada alumno de la nómina tiene una cuenta de Firebase Auth cuyo uid sale de su división + nombre.
//  Primer ingreso: con los últimos 4 números del DNI (que el docente carga). Ahí el sistema genera una
//  clave automática, crea la cuenta y deja al alumno adentro; los 4 números dejan de servir.
//  La clave generada la ve solo el docente (teacherGetStudentKey).
//  Colección studentAuth/{uid}: sin acceso desde navegadores (las reglas la dejan cerrada).
// =====================================================================

const STUDENTS = "studentAuth";
const STUDENT_MAX_FAILS = 5;
const STUDENT_LOCK_MS = 15 * 60 * 1000;
const STUDENT_EMAIL_DOMAIN = "alumnos.desafio.local";

const KEY_WORDS = [
  "roble", "cedro", "condor", "puma", "lapacho", "ombu", "quebracho", "tala", "algarrobo", "jacaranda",
  "ceibo", "palmera", "pampa", "sierra", "cumbre", "volcan", "glaciar", "laguna", "arroyo", "cabildo",
  "granero", "faro", "puerto", "vela", "ancla", "brujula", "mapa", "pluma", "tintero", "sable",
  "escudo", "bandera", "trigo", "maiz", "olivo", "nogal", "durazno", "membrillo", "zorzal", "hornero",
  "ñandu", "yaguarete", "guanaco", "vizcacha", "carpincho", "tero", "chimango", "cardenal", "mistol", "chañar"
].map((w) => w.normalize("NFD").replace(/[\u0300-\u036f]/g, ""));

function normalizeText(text) {
  return String(text || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

// IMPORTANTE: el mismo cálculo existe en la página (studentUid). Si se cambia uno, cambiar el otro.
function studentUid(name, division) {
  const digest = crypto.createHash("sha256").update(normalizeText(division) + "|" + normalizeText(name)).digest("hex");
  return "s_" + digest.slice(0, 24);
}

function medalKeyFor(name) {
  return normalizeText(name).slice(0, 120);
}

function studentEmail(uid) {
  return uid + "@" + STUDENT_EMAIL_DOMAIN;
}

function generateStudentKey() {
  const word = KEY_WORDS[crypto.randomInt(KEY_WORDS.length)];
  return word + "-" + String(crypto.randomInt(100, 1000));
}

function cleanText(value, max) {
  return String(value == null ? "" : value).trim().slice(0, max);
}

function requireTeacher(request) {
  requireAuth(request);
  if (!isTeacherToken(request.auth.token)) {
    throw new HttpsError("permission-denied", "Ingresá primero como docente.");
  }
}

exports.studentClaim = onCall({ region: REGION }, async (request) => {
  requireAuth(request);
  const name = cleanText(request.data && request.data.name, 120);
  const division = cleanText(request.data && request.data.division, 60);
  const secret = cleanText(request.data && request.data.secret, 40);
  if (!name || !division || !/^\d{4}$/.test(secret)) return { ok: false, reason: "format" };

  const uid = studentUid(name, division);
  const ref = db.collection(STUDENTS).doc(uid);
  const snap = await ref.get();
  if (!snap.exists) return { ok: false, reason: "unknown" };
  const record = snap.data();
  if (record.claimed) return { ok: false, reason: "claimed" };
  if (Number(record.lockedUntil) > Date.now()) {
    return { ok: false, reason: "locked", retryAfterSeconds: Math.ceil((Number(record.lockedUntil) - Date.now()) / 1000) };
  }

  if (!(await matchesStored(secret, record.init))) {
    const outcome = await db.runTransaction(async (tx) => {
      const fresh = await tx.get(ref);
      const data = fresh.data() || {};
      const fails = (Number(data.fails) || 0) + 1;
      const lock = fails >= STUDENT_MAX_FAILS;
      tx.set(ref, { fails: lock ? 0 : fails, lockedUntil: lock ? Date.now() + STUDENT_LOCK_MS : 0 }, { merge: true });
      return { remaining: Math.max(0, STUDENT_MAX_FAILS - fails), lock };
    });
    return outcome.lock
      ? { ok: false, reason: "locked", retryAfterSeconds: Math.ceil(STUDENT_LOCK_MS / 1000) }
      : { ok: false, reason: "invalid", remainingAttempts: outcome.remaining };
  }

  // Clave correcta: se reserva la cuenta de forma atómica (evita que dos dispositivos la activen a la vez).
  const key = generateStudentKey();
  const reserved = await db.runTransaction(async (tx) => {
    const fresh = await tx.get(ref);
    if (!fresh.exists || fresh.data().claimed) return false;
    tx.set(ref, { claimed: true, key, claimedAt: Date.now(), fails: 0, lockedUntil: 0 }, { merge: true });
    return true;
  });
  if (!reserved) return { ok: false, reason: "claimed" };

  const email = studentEmail(uid);
  try {
    try {
      await admin.auth().createUser({ uid, email, password: key, displayName: record.name });
    } catch (e) {
      if (e && (e.code === "auth/uid-already-exists" || e.code === "auth/email-already-exists")) {
        await admin.auth().updateUser(uid, { email, password: key, displayName: record.name });
      } else {
        throw e;
      }
    }
    await admin.auth().setCustomUserClaims(uid, {
      student: true,
      studentName: record.name,
      division: record.division,
      medalKey: medalKeyFor(record.name),
    });
  } catch (e) {
    console.error("No se pudo crear la cuenta del alumno:", e);
    await ref.set({ claimed: false, key: null }, { merge: true });
    throw new HttpsError("internal", "No se pudo activar la cuenta. Intentá de nuevo en un momento.");
  }
  return { ok: true, email, key };
});

exports.teacherImportStudents = onCall({ region: REGION, timeoutSeconds: 120 }, async (request) => {
  requireTeacher(request);
  const list = Array.isArray(request.data && request.data.students) ? request.data.students : [];
  if (list.length === 0 || list.length > 300) {
    throw new HttpsError("invalid-argument", "La lista debe tener entre 1 y 300 alumnos.");
  }
  let saved = 0;
  let skippedActive = 0;
  const invalid = [];
  const queue = list.slice();
  const worker = async () => {
    while (queue.length) {
      const item = queue.shift();
      const name = cleanText(item && item.name, 120);
      const division = cleanText(item && item.division, 60);
      const digits = String((item && item.dni) || "").replace(/\D/g, "");
      if (!name || !division || digits.length < 4) { invalid.push(name || "(sin nombre)"); continue; }
      const last4 = digits.slice(-4);
      const uid = studentUid(name, division);
      const ref = db.collection(STUDENTS).doc(uid);
      const existing = await ref.get();
      if (existing.exists && existing.data().claimed) { skippedActive += 1; continue; }
      const init = await hashPassword(last4);
      await ref.set({ name, division, init, claimed: false, key: null, fails: 0, lockedUntil: 0, importedAt: Date.now() }, { merge: true });
      saved += 1;
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return { ok: true, saved, skippedActive, invalid };
});

exports.teacherListStudents = onCall({ region: REGION }, async (request) => {
  requireTeacher(request);
  const snap = await db.collection(STUDENTS).get();
  const students = snap.docs.map((d) => {
    const data = d.data();
    return { uid: d.id, name: data.name || "", division: data.division || "", claimed: Boolean(data.claimed), claimedAt: Number(data.claimedAt) || 0 };
  });
  return { ok: true, students };
});

exports.teacherGetStudentKey = onCall({ region: REGION }, async (request) => {
  requireTeacher(request);
  const uid = cleanText(request.data && request.data.uid, 80);
  const snap = await db.collection(STUDENTS).doc(uid).get();
  if (!snap.exists || !snap.data().claimed || !snap.data().key) {
    return { ok: false, reason: "not-active" };
  }
  return { ok: true, name: snap.data().name, key: snap.data().key };
});

exports.teacherResetStudent = onCall({ region: REGION }, async (request) => {
  requireTeacher(request);
  const uid = cleanText(request.data && request.data.uid, 80);
  const ref = db.collection(STUDENTS).doc(uid);
  const snap = await ref.get();
  if (!snap.exists) return { ok: false, reason: "unknown" };
  try {
    await admin.auth().deleteUser(uid);
  } catch (e) {
    if (!e || e.code !== "auth/user-not-found") throw e;
  }
  await ref.set({ claimed: false, key: null, fails: 0, lockedUntil: 0 }, { merge: true });
  try { await db.collection("pushSubs").doc(uid).delete(); } catch (e) {}
  return { ok: true };
});

// Elimina al alumno de la lista, tenga o no cuenta activada: borra su acceso y su entrada en la lista.
// Sus partidas, medallas y ranking no se borran (si se vuelve a cargar el mismo alumno, recupera su historial).
exports.teacherStudentDelete = onCall({ region: REGION }, async (request) => {
  requireTeacher(request);
  const uid = cleanText(request.data && request.data.uid, 80);
  if (!/^s_[a-f0-9]{24}$/.test(uid)) throw new HttpsError("invalid-argument", "Alumno inválido.");
  const ref = db.collection(STUDENTS).doc(uid);
  const snap = await ref.get();
  if (!snap.exists) return { ok: false, reason: "unknown" };
  try {
    await admin.auth().deleteUser(uid);
  } catch (e) {
    if (!e || e.code !== "auth/user-not-found") throw e;
  }
  await ref.delete();
  try { await db.collection("pushSubs").doc(uid).delete(); } catch (e) {}
  return { ok: true };
});

// Cierra la sesión del alumno en todos sus dispositivos (conserva su clave y su cuenta) y le corta los avisos push.
exports.teacherLogoutStudent = onCall({ region: REGION }, async (request) => {
  requireTeacher(request);
  const uid = cleanText(request.data && request.data.uid, 80);
  const snap = await db.collection(STUDENTS).doc(uid).get();
  if (!snap.exists) return { ok: false, reason: "unknown" };
  try {
    await admin.auth().revokeRefreshTokens(uid);
  } catch (e) {
    if (!e || e.code !== "auth/user-not-found") throw e;
  }
  try { await db.collection("pushSubs").doc(uid).delete(); } catch (e) {}
  return { ok: true };
});

// Suspensión de alumnos (studentBlocks/{uid}, solo servidor): un alumno suspendido no puede iniciar ni cerrar partidas.
exports.teacherSetBlock = onCall({ region: REGION }, async (request) => {
  requireTeacher(request);
  const uid = cleanText(request.data && request.data.uid, 80);
  if (!/^s_[a-f0-9]{24}$/.test(uid)) throw new HttpsError("invalid-argument", "Alumno inválido.");
  const ref = db.collection("studentBlocks").doc(uid);
  if (request.data && request.data.blocked === false) {
    await ref.delete();
    return { ok: true, blocked: false };
  }
  await ref.set({ blocked: true, reason: cleanText(request.data && request.data.reason, 200), name: cleanText(request.data && request.data.name, 120), at: new Date().toISOString() });
  return { ok: true, blocked: true };
});

exports.teacherListBlocks = onCall({ region: REGION }, async (request) => {
  requireTeacher(request);
  const snap = await db.collection("studentBlocks").get();
  return { blocks: snap.docs.map(d => ({ uid: d.id, ...d.data() })) };
});

// Partidas con puntaje calculado en el servidor.
Object.assign(exports, require("./quiz"));
Object.assign(exports, require("./push"));
Object.assign(exports, require("./outsiders"));
