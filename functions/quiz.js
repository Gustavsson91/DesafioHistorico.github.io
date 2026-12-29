/**
 * Partidas con puntaje calculado en el servidor — Desafío Histórico
 *
 * El navegador YA NO calcula ni escribe el puntaje del ranking ni el historial de partidas.
 * Todo pasa por estas funciones (Firebase Functions v2, us-central1):
 *   quizStart          abre una sesión de partida (guarda las claves de respuesta en el servidor) y devuelve las consignas sin respuestas.
 *   quizBeginQuestion  el servidor anota cuándo se mostró cada consigna (de ahí sale el bonus por tiempo).
 *   quizAnswer         valida la respuesta y calcula los puntos (base + bonus por tiempo), las vidas y el total.
 *   quizHint / quizFifty  pista y 50/50 (una vez por partida, solo en los modos que los permiten).
 *   quizFinish         cierra la partida y es el ÚNICO que escribe el historial (attempts) y el ranking (leaderboard).
 *
 * Las sesiones viven en la colección quizSessions y los contadores diarios en quizDaily; las reglas de Firestore
 * las dejan cerradas a los navegadores (solo el servidor, con credenciales de administrador, las toca).
 */

const { onCall, HttpsError } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const QUESTION_BANK = require("./question-bank.private.json");
const progress = require("./progress");

if (!admin.apps.length) admin.initializeApp();
const db = admin.firestore();
const REGION = "us-central1";
const OPTS = { region: REGION, enforceAppCheck: false };

const BY_ID = new Map(QUESTION_BANK.map(question => [question.id, question]));
const ALLOWED_TYPES = new Set(["mc", "vf", "order", "fill"]);

// Mismas reglas que la app: segundos por consigna, bonus máximo por tiempo, vidas y comodines.
const MODES = {
  challenge: { duration: 40, maxBonus: 125, hasLives: true, lifelines: true, ranked: 10 },
  blitz: { duration: 0, totalSeconds: 90, maxBonus: 0, hasLives: false, lifelines: false, ranked: 25, noJustify: true },
  // Racha: sin reloj; cada acierto suma 100 y el primer error termina la partida.
  racha: { duration: 15, fillDuration: 20, maxBonus: 0, hasLives: false, lifelines: false, ranked: 25, endOnWrong: true, noJustify: true },
  review: { duration: 0, maxBonus: 0, hasLives: false, lifelines: true, ranked: 0 }
};
// Control de integridad: salir de la app mientras se responde (Desafío / Contrarreloj) anula los puntos de esa consigna.
const AWAY_PENALTY_MS = 4000;
const DAILY_LIMITS = { challenge: 1, blitz: 1, racha: 1, review: 2, duel: 2 };
const MEMO_FAST_ATTEMPTS = 25; // Banderas: terminar con menos de 25 intentos (el mínimo posible es 15)
const SESSION_MS = 3 * 60 * 60 * 1000;
const FILL_DURATION = 50;       // completar el texto: mismo tiempo que muestra la pantalla
const GRACE_MS = 4000;          // margen por demora de red antes de dar la respuesta por fuera de tiempo
const MIN_ELAPSED_MS = 400;     // nadie lee y responde en menos que esto
const APP_ID_RE = /^[A-Za-z0-9_.-]{1,60}$/;

function shuffled(values) {
  const out = values.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// Palabras de otras consignas de completar del mismo año: sirven de "distractor"
// para la pista (una palabra que NO va en ningún espacio).
const FILL_POOL = new Map();
for (const item of QUESTION_BANK) {
  if (item.type !== "fill" || !Array.isArray(item.fillAnswers)) continue;
  if (!FILL_POOL.has(item.year)) FILL_POOL.set(item.year, []);
  for (const w of item.fillAnswers) FILL_POOL.get(item.year).push(String(w).trim());
}

function makeFillQuestion(source) {
  const fillParts = Array.isArray(source.fillParts) ? source.fillParts.map(String) : [];
  const fillAnswers = Array.isArray(source.fillAnswers) ? source.fillAnswers.map(String) : [];
  if (fillParts.length !== 6 || fillAnswers.length !== 5 || fillAnswers.some(word => !word.trim())) {
    throw new HttpsError("failed-precondition", "El ejercicio de completar no tiene cinco respuestas válidas.");
  }
  const used = new Set(fillAnswers.map(w => w.toLowerCase()));
  const pool = (FILL_POOL.get(source.year) || []).filter(w => w && !used.has(w.toLowerCase()));
  const fillDistractor = pool.length ? pool[Math.floor(Math.random() * pool.length)] : "";
  const bank = fillDistractor ? fillAnswers.concat([fillDistractor]) : fillAnswers.slice();
  return { fillParts, fillAnswers, fillDistractor, fillWordBank: shuffled(bank) };
}

function makeVFJustifications(question) {
  const options = Array.isArray(question.justificationOptions) ? question.justificationOptions.map(value => String(value).trim()) : [];
  const correct = String(question.hint || "").trim();
  if (options.length !== 3 || new Set(options).size !== 3 || !options.includes(correct)) {
    throw new HttpsError("failed-precondition", "La consigna de verdadero o falso no tiene tres justificaciones válidas.");
  }
  return shuffled(options);
}

function publicQuestion(question, requestedType, mcPosition, preFill) {
  if (requestedType === "fill") {
    const fill = preFill || makeFillQuestion(question);
    return {
      id: question.id, year: question.year, topic: question.topic, type: "fill",
      prompt: question.prompt || "Completá el texto:", fillParts: fill.fillParts,
      fillWordBank: fill.fillWordBank, fillCount: fill.fillAnswers.length
    };
  }
  const { answer, answerOrder, hint, fillAnswers, fillParts, justificationOptions, ...visible } = question;
  if (requestedType === "vf") {
    visible.options = shuffled(question.options);
    visible.justificationOptions = makeVFJustifications(question);
  } else if (requestedType === "order") {
    visible.items = shuffled(question.items);
    if (visible.items.every((item, index) => item === answerOrder[index]) && visible.items.length > 1) {
      [visible.items[0], visible.items[1]] = [visible.items[1], visible.items[0]];
    }
  } else if (requestedType === "mc") {
    const wrong = shuffled(question.options.filter(option => option !== answer));
    wrong.splice(mcPosition, 0, answer);
    visible.options = wrong;
    visible.displayOptions = wrong;
  }
  return visible;
}


// ------------------------------------------------------------------ utilidades

function argentinaDate() {
  return new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
}

function clean(value, max) {
  return String(value == null ? "" : value).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
}

function requireAuth(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá la conexión para jugar.");
  return request.auth;
}

function studentOf(auth) {
  const t = auth.token || {};
  // Invitado con cuenta: juega con su programa como año; suma XP y medallas, pero sale en el ranking de invitados.
  if (t.outsider === true && t.student === true && typeof t.studentName === "string" && t.studentName && (t.track === "3° Año" || t.track === "4° Año")) {
    return { name: t.studentName, division: String(t.division || "Invitado · " + t.track), year: "Invitado", track: t.track, outsider: true };
  }
  if (t.student === true && typeof t.studentName === "string" && t.studentName && typeof t.division === "string" && t.division) {
    return { name: t.studentName, division: t.division, year: t.division.charAt(0) === "3" ? "3° Año" : t.division.charAt(0) === "4" ? "4° Año" : "" };
  }
  return null;
}

function appIdOf(data) {
  const id = clean(data && data.appId, 60) || "desafio-historico-gnq";
  if (!APP_ID_RE.test(id)) throw new HttpsError("invalid-argument", "Identificador de aplicación inválido.");
  return id;
}

function publicRef(appId, collection, id) {
  return db.collection("artifacts").doc(appId).collection("public").doc("data").collection(collection).doc(id);
}

async function loadSession(request) {
  const auth = requireAuth(request);
  const sid = clean(request.data && request.data.sessionToken, 80);
  if (!sid) throw new HttpsError("invalid-argument", "Falta la sesión de la partida.");
  const ref = db.collection("quizSessions").doc(sid);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("permission-denied", "La sesión de preguntas venció o no es válida. Iniciá una partida nueva.");
  const s = snap.data();
  if (s.uid !== auth.uid || s.expiresAt < Date.now()) throw new HttpsError("permission-denied", "La sesión de preguntas venció o no es válida. Iniciá una partida nueva.");
  return { ref, s, auth };
}

async function livesEnabled(appId) {
  try {
    const snap = await publicRef(appId, "settings", "global").get();
    const options = snap.exists && snap.data().gameAvailability && snap.data().gameAvailability.options;
    return Boolean(options && options.lives === true);
  } catch (e) { return false; }
}

// Modos que el docente habilitó o deshabilitó (Configuración → Modos). Solo "false" bloquea.
async function modeEnabled(appId, modeKey) {
  try {
    const snap = await publicRef(appId, "settings", "global").get();
    const modes = snap.exists && snap.data().gameAvailability && snap.data().gameAvailability.modes;
    return !(modes && modes[modeKey] === false);
  } catch (e) { return true; }
}

async function dailyUsed(uid, key) {
  const snap = await db.collection("quizDaily").doc(uid).get();
  const d = snap.exists ? snap.data() : {};
  return d.date === argentinaDate() ? Number(d[key]) || 0 : 0;
}

// ------------------------------------------------------------------ quizStart

exports.quizStart = onCall(OPTS, async request => {
  const auth = requireAuth(request);
  const data = request.data || {};
  const specs = data.questions;
  const maxSpecs = data.mode === "blitz" || data.mode === "racha" ? 25 : data.mode === "review" ? 10 : 15;
  if (!Array.isArray(specs) || specs.length < 1 || specs.length > maxSpecs) throw new HttpsError("invalid-argument", "La partida debe tener entre 1 y " + maxSpecs + " consignas.");
  await assertNotBlocked(auth.uid);
  // Los duelos siempre son de Desafío, sin importar el modo que haya quedado seleccionado.
  const mode = clean(data.duelCode, 40) ? "challenge" : (MODES[data.mode] ? data.mode : "challenge");
  const meta = MODES[mode];
  if ((mode === "blitz" || mode === "racha") && specs.some(spec => spec && spec.type === "order")) throw new HttpsError("invalid-argument", "En esta modalidad no hay preguntas de ordenar.");
  const appId = appIdOf(data);
  const practice = data.practice === true;
  const duelCode = clean(data.duelCode, 40);
  // Invitado: juega las modalidades normales y entra al ranking aparte ("Invitado"), sin XP ni medallas.
  const guestName = !practice && !duelCode && data.room !== true ? clean(data.guestName, 60) : "";
  const guestTrack = data.guestTrack === "4° Año" ? "4° Año" : "3° Año";
  let student = guestName
    ? { name: guestName + " (Invitado)", division: "Invitado · " + guestTrack, year: "Invitado", track: guestTrack, guest: true }
    : studentOf(auth);
  // Invitado con cuenta: puede jugar con preguntas de 3° o de 4° Año (el que elija en la partida).
  if (student && student.outsider && (data.track === "3° Año" || data.track === "4° Año")) {
    student = Object.assign({}, student, { track: data.track, division: "Invitado · " + data.track });
  }
  const ids = specs.map(spec => (spec && typeof spec.id === "string" ? spec.id : ""));
  if (new Set(ids).size !== ids.length) throw new HttpsError("invalid-argument", "Hay consignas repetidas.");

  // Si el docente deshabilitó el modo, el servidor también lo rechaza (no alcanza con ocultarlo en la pantalla).
  // Las salas en vivo las arma el docente, así que no se revisan acá.
  if (!practice && data.room !== true) {
    const availKey = duelCode ? "duel" : mode;
    if (!(await modeEnabled(appId, availKey))) throw new HttpsError("failed-precondition", "Ese modo fue inhabilitado por el docente.");
  }

  // Qué sesión cuenta para el ranking: solo alumnos con sesión, y no la práctica de errores.
  let ranked = Boolean(student) && !practice;
  let dailyKey = "";
  let isRoom = false;
  let roomGroup = false;
  let roomCode = "";
  if (ranked) {
    if (duelCode) {
      // El duelo trae sus consignas fijas: se comprueba contra el duelo.
      const duelSnap = await publicRef(appId, "duels", duelCode).get();
      const duel = duelSnap.exists ? duelSnap.data() : null;
      const duelIds = duel && Array.isArray(duel.specs) ? duel.specs.map(spec => spec && spec.id) : [];
      const isPlayer = duel && (Array.isArray(duel.players) ? duel.players.includes(auth.uid)
        : (duel.host && duel.host.uid === auth.uid) || (duel.guest && duel.guest.uid === auth.uid));
      if (!isPlayer || duelIds.length !== ids.length || duelIds.some((id, i) => id !== ids[i])) {
        throw new HttpsError("failed-precondition", "Las consignas no coinciden con las del duelo.");
      }
      dailyKey = "duel";
    } else if (data.room === true) {
      // Sala en vivo: partida extra definida por el docente (modo y cantidad). No cuenta para el límite diario.
      const settings = await publicRef(appId, "settings", "global").get();
      const cfg = settings.exists ? settings.data() : {};
      const roomCfg = cfg.activeRoomCode && cfg.roomConfig ? cfg.roomConfig : null;
      if (!roomCfg) throw new HttpsError("failed-precondition", "No hay una sala en vivo abierta.");
      if (roomCfg.division && student.division !== roomCfg.division) throw new HttpsError("failed-precondition", "Esta sala es para " + roomCfg.division + ".");
      if (roomCfg.year && student.year && roomCfg.year !== student.year) throw new HttpsError("failed-precondition", "Esta sala es para " + roomCfg.year + ".");
      if (roomCfg.mode !== mode || Number(roomCfg.count) !== ids.length) throw new HttpsError("failed-precondition", "La partida no coincide con la que configuró el docente.");
      dailyKey = "";
      isRoom = true;
      roomGroup = Boolean(roomCfg.group);
      roomCode = String(cfg.activeRoomCode);
    } else {
      if (meta.ranked && ids.length !== meta.ranked) throw new HttpsError("invalid-argument", "Esta modalidad lleva " + meta.ranked + " consignas.");
      dailyKey = mode;
    }
    // En un duelo el año lo elige quien reta y el servidor ya comprobó las consignas contra el duelo: no se vuelve a exigir el año de la cuenta.
    if (student.year && !duelCode) {
      const prefix = (student.track || student.year).charAt(0) + "-";
      if (ids.some(id => !id.startsWith(prefix))) throw new HttpsError("invalid-argument", "Hay consignas que no son de tu año.");
    }
    if (dailyKey && DAILY_LIMITS[dailyKey] && await dailyUsed(auth.uid, dailyKey) >= DAILY_LIMITS[dailyKey]) {
      const limitMsg = dailyKey === "review"
        ? "Llegaste al límite de " + DAILY_LIMITS.review + " repasos por hoy. ¡Volvé mañana!"
        : "Ya llegaste al límite diario de este modo (" + DAILY_LIMITS[dailyKey] + "). ¡Volvé mañana!";
      throw new HttpsError("resource-exhausted", limitMsg);
    }
  }

  const mcCount = specs.filter(spec => spec && spec.type === "mc").length;
  const mcPositions = [];
  while (mcPositions.length < mcCount) mcPositions.push(...shuffled([0, 1, 2, 3]));
  let mcIndex = 0;
  const answerKeys = [];
  const questions = specs.map(spec => {
    if (!spec || typeof spec.id !== "string" || !ALLOWED_TYPES.has(spec.type)) throw new HttpsError("invalid-argument", "Tipo de consigna inválido.");
    const question = BY_ID.get(spec.id);
    if (!question) throw new HttpsError("not-found", "No se encontró una de las consignas.");
    if (question.type !== spec.type) throw new HttpsError("invalid-argument", "La consigna no corresponde al tipo solicitado.");
    const key = { id: question.id, type: spec.type, answer: question.answer || null, hint: String(question.hint || "").trim(), explanation: String(question.explanation || "").trim(), answerOrder: question.answerOrder || null, options: question.options || [], justificationOptions: null, fillAnswers: null };
    answerKeys.push(key);
    if (spec.type === "fill") {
      const fill = makeFillQuestion(question);
      key.fillAnswers = fill.fillAnswers;
      key.fillDistractor = fill.fillDistractor;
      key.fillSwap = Array.isArray(question.fillSwap) ? question.fillSwap : [];
      return publicQuestion(question, "fill", 0, fill);
    }
    if (spec.type === "vf") key.justificationOptions = makeVFJustifications(question);
    const result = publicQuestion(question, spec.type, mcPositions[mcIndex++ % Math.max(1, mcPositions.length)] || 0);
    if (spec.type === "vf") result.justificationOptions = key.justificationOptions;
    return result;
  });

  const lives = meta.hasLives && await livesEnabled(appId);
  const sid = db.collection("quizSessions").doc().id;
  const now = Date.now();
  await db.collection("quizSessions").doc(sid).set({
    uid: auth.uid, appId, mode, practice, ranked, dailyKey, duelCode, room: isRoom, roomGroup, roomCode,
    guest: Boolean(student && student.guest), outsider: Boolean(student && student.outsider), studentName: student ? student.name : "", division: student ? student.division : "", year: student ? student.year : "",
    answerKeys, total: answerKeys.length, answered: 0, results: [], score: 0, correct: 0,
    // Contrarreloj: el reloj de 90 s empieza al crear la partida (el servidor no depende del navegador para medirlo).
    totalStart: meta.totalSeconds ? now : 0,
    livesOn: lives, lives: 3, usedHint: false, usedFifty: false,
    startedAt: {}, createdAt: now, lastAt: now, expiresAt: now + SESSION_MS, finished: false
  });
  // Limpieza de paso: sesiones viejas de este mismo usuario.
  try {
    const old = await db.collection("quizSessions").where("uid", "==", auth.uid).get();
    const batch = db.batch();
    let n = 0;
    old.forEach(doc => { if (doc.id !== sid && Number(doc.data().expiresAt) < now) { batch.delete(doc.ref); n++; } });
    if (n) await batch.commit();
  } catch (e) { /* no es crítico */ }
  return { sessionToken: sid, questions, lives: 3, livesOn: lives };
});

// ------------------------------------------------------------------ quizBeginQuestion

exports.quizBeginQuestion = onCall(OPTS, async request => {
  const { ref, s } = await loadSession(request);
  const index = Number(request.data && request.data.index);
  if (!Number.isInteger(index) || index !== s.answered || index >= s.total) return { ok: false };
  if (s.startedAt && s.startedAt[index]) return { ok: true };   // la primera marca manda: no se puede "reiniciar" el reloj
  const startNow = Date.now();
  const updates = { ["startedAt." + index]: startNow };
  // Contrarreloj: el reloj de 90 s arranca con la primera consigna.
  if (MODES[s.mode] && MODES[s.mode].totalSeconds && !s.totalStart) updates.totalStart = startNow;
  await ref.update(updates);
  return { ok: true };
});

// ------------------------------------------------------------------ quizAnswer

function gradeAnswer(key, answer, noJustify) {
  let isCorrect = false, correctUnits = 0, totalUnits = 1;
  if (key.type === "mc") {
    isCorrect = answer.option === key.answer;
    correctUnits = isCorrect ? 1 : 0;
  } else if (key.type === "vf" && noJustify) {
    // Contrarreloj y Racha: alcanza con elegir Verdadero o Falso.
    isCorrect = answer.answer === key.answer;
    correctUnits = isCorrect ? 1 : 0;
    totalUnits = 1;
  } else if (key.type === "vf") {
    const answerCorrect = answer.answer === key.answer;
    const justificationCorrect = String(answer.justification || "").trim().normalize("NFC") === String(key.hint || "").trim().normalize("NFC");
    isCorrect = answerCorrect && justificationCorrect;
    correctUnits = answerCorrect ? (justificationCorrect ? 2 : 1) : 0;
    totalUnits = 2;
  } else if (key.type === "order") {
    totalUnits = key.answerOrder.length;
    correctUnits = Array.isArray(answer.order) ? answer.order.reduce((c, item, i) => c + (item === key.answerOrder[i] ? 1 : 0), 0) : 0;
    isCorrect = correctUnits === totalUnits;
  } else if (key.type === "fill") {
    // Espacios intercambiables (fillSwap): dentro de cada grupo vale cualquier orden de esas palabras.
    totalUnits = key.fillAnswers.length;
    const norm = x => String(x == null ? "" : x).toLocaleLowerCase("es");
    const words = Array.isArray(answer.words) ? answer.words.map(norm) : [];
    const keys = key.fillAnswers.map(norm);
    const groups = Array.isArray(key.fillSwap) ? key.fillSwap : [];
    const grouped = new Set();
    groups.forEach(g => g.forEach(i => grouped.add(i)));
    correctUnits = 0;
    keys.forEach((k, i) => { if (!grouped.has(i) && words[i] === k) correctUnits += 1; });
    groups.forEach(g => {
      const want = g.map(i => keys[i]).sort();
      const got = g.map(i => words[i]).sort();
      if (JSON.stringify(want) === JSON.stringify(got)) correctUnits += g.length;
    });
    isCorrect = correctUnits === totalUnits;
  }
  return { isCorrect, correctUnits, totalUnits };
}

exports.quizAnswer = onCall(OPTS, async request => {
  const { ref } = await loadSession(request);
  const index = Number(request.data && request.data.index);
  const answer = (request.data && request.data.answer) || {};
  return db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const s = snap.data();
    if (!Number.isInteger(index) || index < 0 || index >= s.total) throw new HttpsError("invalid-argument", "Índice de consigna inválido.");
    // Reintento tras un corte de red: si la última consigna ya quedó registrada (la respuesta se perdió en el camino),
    // se devuelve el mismo resultado sin volver a corregir ni a sumar nada. Solo vale para la última consigna.
    if (index === s.answered - 1 && s.results && s.results[index] && s.results[index].index === index) {
      const r = s.results[index];
      const k = s.answerKeys[index];
      const units = k.type === "vf" ? (MODES[s.mode] && MODES[s.mode].noJustify ? 1 : 2) : k.type === "order" ? k.answerOrder.length : k.type === "fill" ? k.fillAnswers.length : 1;
      const ctext = k.type === "order" ? k.answerOrder.join(" → ") : k.type === "fill" ? k.fillAnswers.join(" · ") : k.type === "vf" ? k.answer + " — " + k.hint : k.answer;
      return {
        isCorrect: r.isCorrect, correctUnits: r.timedOut ? 0 : Math.round(r.scoreRatio * units), totalUnits: units, scoreRatio: r.scoreRatio,
        gained: r.gained, score: s.score, lives: s.lives, correctCount: s.correct, timedOut: r.timedOut, awayPenalty: r.awayPenalty,
        correctAnswer: k.answer, correctOption: k.answer, correctOrder: k.answerOrder,
        correctJustification: String(k.hint || "").trim(), correctFillAnswers: k.fillAnswers,
        explanation: k.explanation || "", correctText: ctext, replay: true
      };
    }
    if (index !== s.answered) throw new HttpsError("failed-precondition", "Esa consigna ya fue respondida o todavía no corresponde.");
    if (s.livesOn && s.lives <= 0) throw new HttpsError("failed-precondition", "No te quedan vidas.");
    const key = s.answerKeys[index];
    const meta = MODES[s.mode];
    if (meta.totalSeconds && s.totalStart && Date.now() - s.totalStart > meta.totalSeconds * 1000 + GRACE_MS) {
      throw new HttpsError("failed-precondition", "Se terminó el tiempo de la contrarreloj.");
    }

    // Verdadero/falso en dos pasos: si el V/F está bien, se pide la justificación. Si está mal, la consigna termina.
    if (!answer.timedOut && key.type === "vf" && !meta.noJustify && answer.step === "answer" && answer.answer === key.answer) {
      return { pending: true, answerCorrect: true };
    }

    const now = Date.now();
    const stamp = s.startedAt && s.startedAt[index];
    const base = stamp || s.lastAt || s.createdAt;
    const elapsedMs = Math.max(MIN_ELAPSED_MS, now - base);
    const limit = key.type === "fill" && meta.duration ? (meta.fillDuration || FILL_DURATION) : meta.duration;
    let timedOut = answer.timedOut === true;
    if (limit && elapsedMs > limit * 1000 + GRACE_MS) timedOut = true;

    const zeroUnits = key.type === "vf" ? (meta.noJustify ? 1 : 2) : key.type === "order" ? key.answerOrder.length : key.type === "fill" ? key.fillAnswers.length : 1;
    let graded = timedOut ? { isCorrect: false, correctUnits: 0, totalUnits: zeroUnits } : gradeAnswer(key, answer, Boolean(meta.noJustify));
    const timeRatio = limit ? Math.max(0, Math.min(1, (limit * 1000 - elapsedMs) / (limit * 1000))) : 0;
    const bonus = meta.maxBonus ? Math.round(timeRatio * meta.maxBonus) : 0;
    const awayMs = Math.max(0, Math.min(600000, Math.round(Number(request.data && request.data.awayMs) || 0)));
    const awayCount = Math.max(0, Math.min(50, Math.round(Number(request.data && request.data.awayCount) || 0)));
    const awayPenalty = Boolean(meta.duration || meta.totalSeconds || meta.endOnWrong) && awayMs >= AWAY_PENALTY_MS;
    // Racha: salir de la pestaña para buscar la respuesta cuenta como error y corta la racha.
    if (meta.endOnWrong && awayPenalty) graded = { isCorrect: false, correctUnits: 0, totalUnits: graded.totalUnits };
    const scoreRatio = graded.totalUnits > 0 ? graded.correctUnits / graded.totalUnits : 0;
    // Contrarreloj: acierto = 100 puntos fijos; error = se resta la mitad (y el puntaje no baja de 0).
    let gained;
    if (meta.totalSeconds) gained = awayPenalty ? 0 : Math.round(100 * scoreRatio - 50 * (1 - scoreRatio));
    else if (meta.endOnWrong) gained = !awayPenalty && graded.isCorrect ? 100 : 0;
    else gained = scoreRatio > 0 && !awayPenalty ? Math.round((100 + bonus) * scoreRatio) : 0;
    const lives = s.livesOn && !graded.isCorrect ? s.lives - 1 : s.lives;
    const score = meta.totalSeconds ? Math.max(0, s.score + gained) : s.score + gained;
    const correct = s.correct + (graded.isCorrect ? 1 : 0);

    // Racha: el primer error termina la partida (las consignas que quedan no se usan).
    const endNow = Boolean(meta.endOnWrong) && !graded.isCorrect;
    tx.update(ref, {
      answered: s.answered + 1, score, correct, lives, lastAt: now, ...(endNow ? { total: index + 1 } : {}),
      results: s.results.concat([{ index, isCorrect: graded.isCorrect, scoreRatio, gained, timedOut, elapsedMs, awayMs, awayCount, awayPenalty }])
    });

    const correctText = key.type === "order" ? key.answerOrder.join(" → ") : key.type === "fill" ? key.fillAnswers.join(" · ") : key.type === "vf" ? key.answer + " — " + key.hint : key.answer;
    return {
      isCorrect: graded.isCorrect, correctUnits: graded.correctUnits, totalUnits: graded.totalUnits, scoreRatio,
      gained, score, lives, correctCount: correct, timedOut, awayPenalty,
      correctAnswer: key.answer, correctOption: key.answer, correctOrder: key.answerOrder,
      correctJustification: String(key.hint || "").trim(), correctFillAnswers: key.fillAnswers,
      explanation: key.explanation || "", correctText
    };
  });
});

// ------------------------------------------------------------------ comodines

// Pistas según el tipo de consigna:
//  - Verdadero/Falso: la justificación correcta (campo "hint" del banco).
//  - Completar: dice qué palabra va en uno de los espacios.
//  - Ordenar: dice en qué posición va uno de los hechos.
//  - Opción correcta: no tiene pista (para eso está el 50/50).
function buildHint(key) {
  // La pista descarta una opción incorrecta; nunca revela la respuesta.
  if (key.type === "vf") {
    const correct = String(key.hint || "").trim();
    const wrong = (key.justificationOptions || []).map(x => String(x || "").trim()).filter(x => x && x !== correct);
    if (!wrong.length) return "";
    const pick = wrong[Math.floor(Math.random() * wrong.length)];
    return "Esta justificación no es correcta: «" + pick + "».";
  }
  if (key.type === "fill") {
    // Descarta una palabra que no va en ningún espacio; no dice dónde va ninguna.
    if (!key.fillDistractor) return "";
    return "«" + key.fillDistractor + "» no va en ningún espacio.";
  }
  if (key.type === "order") {
    // Revelar: dice el lugar correcto de un solo hecho.
    const order = (key.answerOrder || []).map(x => String(x || "").trim());
    if (order.length < 2) return "";
    const i = Math.floor(Math.random() * order.length);
    return "«" + order[i] + "» va en el lugar " + (i + 1) + " de " + order.length + ".";
  }
  return "";
}

exports.quizHint = onCall(OPTS, async request => {
  const { ref, s } = await loadSession(request);
  const index = Number(request.data && request.data.index);
  const key = s.answerKeys[index];
  if (!key || index !== s.answered) throw new HttpsError("invalid-argument", "Índice de consigna inválido.");
  if (!MODES[s.mode].lifelines) throw new HttpsError("failed-precondition", "Este modo no tiene comodines.");
  if (s.usedHint) throw new HttpsError("failed-precondition", "Ya usaste la pista en esta partida.");
  if (key.type === "mc") throw new HttpsError("failed-precondition", "En opción correcta no hay pista: usá el 50/50.");
  const hint = buildHint(key);
  if (!hint) throw new HttpsError("failed-precondition", "Esta consigna no tiene pista.");
  await ref.update({ usedHint: true });
  return { hint };
});

exports.quizFifty = onCall(OPTS, async request => {
  const { ref, s } = await loadSession(request);
  const index = Number(request.data && request.data.index);
  const key = s.answerKeys[index];
  if (!key || key.type !== "mc" || index !== s.answered) throw new HttpsError("invalid-argument", "El comodín no está disponible en esta consigna.");
  if (!MODES[s.mode].lifelines) throw new HttpsError("failed-precondition", "Este modo no tiene comodines.");
  if (s.usedFifty) throw new HttpsError("failed-precondition", "Ya usaste el 50/50 en esta partida.");
  await ref.update({ usedFifty: true });
  return { removedOptions: shuffled(key.options.filter(option => option !== key.answer)).slice(0, 2) };
});

// ------------------------------------------------------------------ quizFinish

function cleanResponses(s, clientResponses) {
  const list = Array.isArray(clientResponses) ? clientResponses : [];
  return s.results.slice().sort((a, b) => a.index - b.index).map(result => {
    const key = s.answerKeys[result.index];
    const bank = BY_ID.get(key.id) || {};
    const given = list.find(r => r && r.questionId === key.id) || {};
    const out = {
      questionId: key.id, prompt: String(bank.prompt || "").slice(0, 600), year: bank.year, topic: bank.topic, type: key.type,
      selectedOption: clean(given.selectedOption, 400), isCorrect: result.isCorrect, scoreRatio: result.scoreRatio
    };
    if (result.timedOut) out.timedOut = true;
    if (typeof given.selectedAnswer === "string") out.selectedAnswer = clean(given.selectedAnswer, 40);
    if (typeof given.selectedJustification === "string") out.selectedJustification = clean(given.selectedJustification, 400);
    if (Array.isArray(given.selectedOrder)) out.selectedOrder = given.selectedOrder.slice(0, 12).map(v => clean(v, 300));
    if (Array.isArray(given.selectedWords)) out.selectedWords = given.selectedWords.slice(0, 8).map(v => clean(v, 60));
    if (key.type === "vf") {
      out.answerCorrect = result.scoreRatio > 0;
      out.justificationCorrect = result.scoreRatio === 1;
    }
    return out;
  });
}

// Alumno suspendido por el docente (studentBlocks/{uid}).
async function assertNotBlocked(uid) {
  if (!uid) return;
  const snap = await db.collection("studentBlocks").doc(uid).get();
  if (snap.exists) throw new HttpsError("permission-denied", "Tu cuenta está suspendida por el docente. Hablá con el profe.");
}

// Señales de partida sospechosa para el panel docente (no bloquean nada, solo avisan).
function integrityOf(s) {
  const res = s.results || [];
  const total = res.length;
  const awayQuestions = res.filter(r => (r.awayMs || 0) >= 1500 || (r.awayCount || 0) > 0).length;
  const penalized = res.filter(r => r.awayPenalty).length;
  const awayMs = res.reduce((a, r) => a + (r.awayMs || 0), 0);
  const flags = [];
  if (awayQuestions > 0) flags.push("salio_app");
  let medianMs = 0;
  if (s.mode !== "review" && total >= 8) {
    const t = res.map(r => r.elapsedMs || 0).sort((a, b) => a - b);
    medianMs = t[Math.floor(t.length / 2)];
    const mean = t.reduce((a, b) => a + b, 0) / t.length;
    const sd = Math.sqrt(t.reduce((a, b) => a + (b - mean) * (b - mean), 0) / t.length);
    if (s.correct / total >= 0.9 && medianMs < 3500) flags.push("muy_rapida");
    if (s.correct / total >= 0.9 && mean > 0 && sd / mean < 0.12) flags.push("tiempos_parejos");
    const dur = MODES[s.mode] && MODES[s.mode].duration ? MODES[s.mode].duration * 1000 : 0;
    const goodOnes = res.filter(r => r.isCorrect);
    if (dur && s.correct / total >= 0.8 && goodOnes.length >= 6 && goodOnes.filter(r => (r.elapsedMs || 0) >= dur * 0.8).length / goodOnes.length >= 0.6) flags.push("sobre_el_tiempo");
  }
  return { flags, awayMs, awayQuestions, penalized, medianMs };
}

// Datos de la partida que necesita el cálculo de XP y medallas (todo sale de la sesión del servidor).
function gameFacts(s, data) {
  const topics = new Set(s.answerKeys.map(key => (BY_ID.get(key.id) || {}).topic || ""));
  const clientTopic = clean(data && data.topic, 160);
  const topic = topics.size === 1 && topics.has(clientTopic) ? clientTopic : "Todos los ejes";
  return {
    mode: s.mode, practice: Boolean(s.practice), total: s.total, answered: s.answered, correct: s.correct, score: s.score,
    usedHelp: Boolean(s.usedHint || s.usedFifty),
    lives: s.lives, livesOn: Boolean(s.livesOn), results: s.results || [], types: s.answerKeys.map(key => key.type),
    qTopics: s.answerKeys.map(key => (BY_ID.get(key.id) || {}).topic || ""),
    topic, dailyKey: s.dailyKey || "", room: Boolean(s.room), duelCode: s.duelCode || "", today: argentinaDate()
  };
}

function medalKeyOfAuth(auth) {
  const key = auth && auth.token && auth.token.medalKey;
  return typeof key === "string" ? key.slice(0, 120) : "";
}

// Escribe el perfil (medals) y la ficha pública (profiles). Solo el servidor puede escribir estas colecciones.
function writeProfile(tx, appId, medalKey, profile, who) {
  const sum = progress.summaryFields(profile);
  const nowIso = new Date().toISOString();
  tx.set(publicRef(appId, "medals", medalKey), {
    earned: profile.earned, stats: profile.stats, resetAt: profile.resetAt, revoked: profile.revoked,
    avatar: profile.avatar, avatarAt: profile.avatarAt, xpLog: profile.xpLog || [], info: profile.info || {}, infoXp: Number(profile.infoXp) || 0, memotestXp: Number(profile.memotestXp) || 0, ultimoMemotest: profile.ultimoMemotest || "", memotestBest: profile.memotestBest || null, memotestStart: profile.memotestStart || "", memotestRecord: profile.memotestRecord || null, antesXp: Number(profile.antesXp) || 0, ultimoAntes: profile.ultimoAntes || "", antesStart: profile.antesStart || "", antesRecord: profile.antesRecord || null, memotestGames: Number(profile.memotestGames) || 0, antesGames: Number(profile.antesGames) || 0, count: sum.count, xp: sum.xp, level: sum.level,
    division: who.division, year: who.year, id: medalKey, playerName: who.name, uid: who.uid, updatedAt: nowIso
  });
  tx.set(publicRef(appId, "profiles", medalKey), {
    id: medalKey, playerName: who.name, division: who.division, year: who.year,
    xp: sum.xp, level: sum.level, avatar: profile.avatar, uid: who.uid, updatedAt: nowIso
  });
  return sum;
}

exports.quizFinish = onCall(OPTS, async request => {
  const { ref, s, auth } = await loadSession(request);
  const data = request.data || {};
  await assertNotBlocked(auth.uid);
  const livesOut = s.livesOn && s.lives <= 0;
  // Contrarreloj: si se acabó el tiempo, la partida cierra con las consignas respondidas hasta ahí.
  const finishMeta = MODES[s.mode] || {};
  const timeUp = Boolean(finishMeta.totalSeconds && Date.now() - (s.totalStart || s.createdAt) >= finishMeta.totalSeconds * 1000 - 3000);
  if (s.answered < s.total && !livesOut && !timeUp) throw new HttpsError("failed-precondition", "La partida todavía no terminó.");
  if (timeUp && s.answered < s.total) s.total = s.answered;

  const summary = { score: s.score, correct: s.correct, total: s.total, lives: s.lives };
  if (s.finished) return { ...summary, savedCloud: Boolean(s.saved), record: s.record || null, repeated: true };
  if (!s.ranked) {
    // Práctica de errores de un alumno con sesión: solo suma errores corregidos (y sus medallas).
    const pKey = medalKeyOfAuth(auth);
    if (s.practice && s.studentName && pKey) {
      const medalRef = publicRef(s.appId, "medals", pKey);
      const out = await db.runTransaction(async tx => {
        const [sessionSnap, medalSnap] = await Promise.all([tx.get(ref), tx.get(medalRef)]);
        if (sessionSnap.data().finished) return { repeated: true };
        const profile = progress.normalizeProfile(medalSnap.exists ? medalSnap.data() : {});
        const res = progress.applyGame(profile, gameFacts(s, data));
        writeProfile(tx, s.appId, pKey, profile, { name: s.studentName, division: s.division, year: s.year, uid: auth.uid });
        tx.update(ref, { finished: true, saved: false });
        return { gained: res.gained, xpNote: res.xpNote, items: res.items, profile };
      });
      return { ...summary, savedCloud: false, record: null, progress: out.profile ? { gained: out.gained, xpNote: out.xpNote, items: out.items, profile: out.profile } : null };
    }
    await ref.update({ finished: true, saved: false });
    return { ...summary, savedCloud: false, record: null };
  }

  // Equipo: el alumno tiene que estar entre los integrantes. No compite en el ranking, solo queda en el historial.
  let playerName = s.studentName;
  let isGroup = false;
  if (s.roomGroup && !(Array.isArray(data.groupMembers) && data.groupMembers.length)) throw new HttpsError("invalid-argument", "Esta sala es por equipos.");
  if (Array.isArray(data.groupMembers) && data.groupMembers.length) {
    if (s.duelCode) throw new HttpsError("invalid-argument", "El duelo es 1 contra 1.");
    if (!s.room || !s.roomGroup) throw new HttpsError("invalid-argument", "El modo equipo es solo para una sala en vivo por equipos.");
    const members = data.groupMembers.map(m => clean(m, 80)).filter(Boolean).slice(0, 6);
    if (members.length < 2 || !members.includes(s.studentName)) throw new HttpsError("invalid-argument", "El equipo no es válido.");
    playerName = "Equipo (" + members.join(" · ") + ")";
    isGroup = true;
  }
  const level = Math.max(0, Math.min(20, Math.round(Number(data.level) || 0)));
  const avatar = clean(data.avatar, 16);
  const nowIso = new Date().toISOString();
  const record = {
    avatar, level,
    id: "att_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7),
    playerName, year: s.year, division: s.division, mode: s.mode,
    topic: clean(data.topic, 160), score: s.score, correct: s.correct, total: s.total,
    isOutsider: Boolean(s.guest || s.outsider), registeredGuest: Boolean(s.outsider), isGroup,
    integrity: integrityOf(s),
    questionResponses: cleanResponses(s, data.questionResponses),
    responseTrackingVersion: 2, createdAt: nowIso, uid: auth.uid, serverScored: true
  };
  if (s.room) { record.room = true; record.roomCode = s.roomCode || ""; }
  if (s.duelCode) {
    record.duelCode = s.duelCode;
    record.duelOpponent = clean(data.duelOpponent, 80);
  }

  const appId = s.appId;
  const dailyRef = db.collection("quizDaily").doc(auth.uid);
  const attemptRef = publicRef(appId, "attempts", record.id);
  const safeKey = [playerName, s.year, s.mode].join("_").toLowerCase().replace(/[^a-z0-9_]/g, "_");
  const lbRef = publicRef(appId, "leaderboard", safeKey);
  const medalKey = isGroup || s.guest ? "" : medalKeyOfAuth(auth);
  const medalRef = medalKey ? publicRef(appId, "medals", medalKey) : null;
  const duelResRef = s.duelCode && !isGroup ? db.collection("duelResults").doc(appId + "__" + s.duelCode) : null;

  const outcome = await db.runTransaction(async tx => {
    const [sessionSnap, dailySnap, lbSnap, medalSnap, duelResSnap] = await Promise.all([
      tx.get(ref), tx.get(dailyRef), isGroup ? Promise.resolve(null) : tx.get(lbRef),
      medalRef ? tx.get(medalRef) : Promise.resolve(null), duelResRef ? tx.get(duelResRef) : Promise.resolve(null)
    ]);
    if (sessionSnap.data().finished) return { repeated: true, saved: Boolean(sessionSnap.data().saved), record: sessionSnap.data().record || null };
    const today = argentinaDate();
    const daily = dailySnap.exists && dailySnap.data().date === today ? dailySnap.data() : { date: today };
    const used = Number(daily[s.dailyKey]) || 0;
    if (s.dailyKey && DAILY_LIMITS[s.dailyKey] && used >= DAILY_LIMITS[s.dailyKey]) {
      tx.update(ref, { finished: true, saved: false });
      return { saved: false, limited: true, record: null };
    }
    // XP y medallas: las calcula el servidor con la partida verificada (los equipos y los invitados no suman).
    let progressOut = null;
    let oppSnap = null, oppKey = "", oppInfo = null, duelRes = null, duelOutcome = "";
    if (medalRef) {
      if (duelResRef) {
        duelRes = duelResSnap && duelResSnap.exists ? duelResSnap.data() : { players: {}, applied: false };
        const others = Object.entries(duelRes.players || {}).filter(([uid]) => uid !== auth.uid);
        if (others.length === 1 && !duelRes.applied) {
          oppInfo = others[0][1];
          oppKey = String(oppInfo.medalKey || "");
          if (oppKey) oppSnap = await tx.get(publicRef(appId, "medals", oppKey));
        }
      }
    }
    if (s.dailyKey) tx.set(dailyRef, { ...daily, date: today, [s.dailyKey]: used + 1 });
    if (medalRef) {
      const profile = progress.normalizeProfile(medalSnap && medalSnap.exists ? medalSnap.data() : {});
      const res = progress.applyGame(profile, gameFacts(s, data));
      progressOut = { gained: res.gained, xpNote: res.xpNote, items: res.items };
      if (duelResRef) {
        const players = { ...(duelRes.players || {}), [auth.uid]: { score: s.score, name: s.studentName, medalKey, division: s.division, year: s.year } };
        let applied = Boolean(duelRes.applied);
        if (oppInfo) {
          const mine = s.score, theirs = Number(oppInfo.score) || 0;
          applied = true;
          if (mine !== theirs) {
            duelOutcome = mine > theirs ? "win" : "loss";
            const mineRes = progress.applyDuel(profile, s.duelCode, duelOutcome);
            progressOut.gained = progressOut.gained.concat(mineRes.gained);
            progressOut.items = (progressOut.items || []).concat(mineRes.items || []);
            if (oppKey) {
              const oppProfile = progress.normalizeProfile(oppSnap && oppSnap.exists ? oppSnap.data() : {});
              progress.applyDuel(oppProfile, s.duelCode, duelOutcome === "win" ? "loss" : "win");
              writeProfile(tx, appId, oppKey, oppProfile, { name: oppInfo.name, division: oppInfo.division || "", year: oppInfo.year || "", uid: String(Object.keys(duelRes.players).find(u => u !== auth.uid) || "") });
            }
          }
        }
        tx.set(duelResRef, { players, applied, appId, code: s.duelCode, updatedAt: Date.now() });
      }
      const sum = writeProfile(tx, appId, medalKey, profile, { name: s.studentName, division: s.division, year: s.year, uid: auth.uid });
      record.avatar = profile.avatar || "";
      record.level = sum.level;
      progressOut.profile = profile;
    }
    tx.set(attemptRef, record);
    counters.addCountersTx(tx, appId, record);
    if (!isGroup) {
      const best = lbSnap.exists ? lbSnap.data() : null;
      if (best && s.score < (Number(best.score) || 0)) {
        tx.set(lbRef, { avatar: record.avatar, level: record.level, uid: auth.uid, score: best.score, playerName: best.playerName }, { merge: true });
      } else {
        const { questionResponses, ...lean } = record;
        tx.set(lbRef, { ...lean, id: safeKey, updatedAt: nowIso });
      }
    }
    tx.update(ref, { finished: true, saved: true, record });
    return { saved: true, record, progress: progressOut };
  });
  return { ...summary, savedCloud: outcome.saved, limited: Boolean(outcome.limited), record: outcome.record, progress: outcome.progress || null };
});

// ------------------------------------------------------------------ avatar

// El alumno elige su avatar (lo único del perfil que puede cambiar por su cuenta).
exports.profileSetAvatar = onCall(OPTS, async request => {
  const auth = requireAuth(request);
  const student = studentOf(auth);
  const medalKey = medalKeyOfAuth(auth);
  if (!student || !medalKey) throw new HttpsError("permission-denied", "Solo los alumnos con sesión pueden cambiar su avatar.");
  const avatar = clean(request.data && request.data.avatar, 16);
  if (!avatar) throw new HttpsError("invalid-argument", "Avatar inválido.");
  const appId = appIdOf(request.data);
  const medalRef = publicRef(appId, "medals", medalKey);
  const at = new Date().toISOString();
  await db.runTransaction(async tx => {
    const snap = await tx.get(medalRef);
    const profile = progress.normalizeProfile(snap.exists ? snap.data() : {});
    profile.avatar = avatar;
    profile.avatarAt = at;
    writeProfile(tx, appId, medalKey, profile, { name: student.name, division: student.division, year: student.year, uid: auth.uid });
  });
  return { ok: true, avatar, avatarAt: at };
});

// ------------------------------------------------------------------ datos curiosos (2 XP por acierto, -2 por error)
// Una pregunta por dato, una sola vez. La respuesta correcta vive solo en el servidor (info-quiz.private.json).
const INFO_QUIZ = require("./info-quiz.private.json");
const INFO_XP = 3;
const INFO_BONUS = 10;        // por completar un eje con todas las respuestas bien
const INFO_CORRECT_GOAL = 50; // datos curiosos bien respondidos para la medalla "Lector curioso"

function infoQuizCtx(request) {
  const auth = requireAuth(request);
  const data = request.data || {};
  const student = studentOf(auth);
  const pKey = medalKeyOfAuth(auth);
  if (!student || !pKey) throw new HttpsError("failed-precondition", "Iniciá sesión como alumno para sumar XP con los datos curiosos.");
  const key = clean(data.key, 80);
  const id = Number(data.id);
  const q = INFO_QUIZ[key + "|" + id];
  if (!q || !Number.isInteger(id)) throw new HttpsError("not-found", "Este dato no tiene pregunta.");
  return { auth, student, pKey, appId: appIdOf(data), eje: key, k: key + "|" + id, q };
}

exports.infoQuestion = onCall(OPTS, async request => {
  const ctx = infoQuizCtx(request);
  await assertNotBlocked(ctx.auth.uid);
  const medalRef = publicRef(ctx.appId, "medals", ctx.pKey);
  return db.runTransaction(async tx => {
    const snap = await tx.get(medalRef);
    const profile = progress.normalizeProfile(snap.exists ? snap.data() : {});
    const entry = profile.info[ctx.k];
    if (entry && entry.status === "done") return { done: true, correct: entry.correct, delta: entry.delta };
    if (!entry) {
      profile.info[ctx.k] = { status: "pending", at: Date.now() };
      writeProfile(tx, ctx.appId, ctx.pKey, profile, { name: ctx.student.name, division: ctx.student.division, year: ctx.student.year, uid: ctx.auth.uid });
    }
    return { done: false, statement: ctx.q.enunciado };
  });
});

exports.infoAnswer = onCall(OPTS, async request => {
  const ctx = infoQuizCtx(request);
  await assertNotBlocked(ctx.auth.uid);
  const answer = request.data && request.data.answer;
  if (typeof answer !== "boolean") throw new HttpsError("invalid-argument", "Elegí verdadero o falso.");
  const medalRef = publicRef(ctx.appId, "medals", ctx.pKey);
  return db.runTransaction(async tx => {
    const snap = await tx.get(medalRef);
    const profile = progress.normalizeProfile(snap.exists ? snap.data() : {});
    const xpBefore = progress.profileXp(profile);
    const entry = profile.info[ctx.k];
    if (!entry) throw new HttpsError("failed-precondition", "Primero marcá el dato como leído.");
    if (entry.status === "done") return { done: true, correct: entry.correct, delta: entry.delta, correctAnswer: ctx.q.respuesta, infoXp: profile.infoXp };
    const correct = answer === ctx.q.respuesta;
    const delta = correct ? INFO_XP : -INFO_XP;
    profile.infoXp = (Number(profile.infoXp) || 0) + delta;
    profile.info[ctx.k] = { status: "done", correct, delta, at: Date.now() };

    // Bono: al responder bien todos los datos de un eje, +10 XP (una vez por eje).
    // Medalla "Lector de un eje" al primer eje completo; "Lector curioso" al llegar a 50 datos bien respondidos.
    const now = new Date().toISOString();
    const total = Object.keys(INFO_QUIZ).filter(k => k.startsWith(ctx.eje + "|")).length;
    const doneKeys = Object.keys(profile.info).filter(k => k.startsWith(ctx.eje + "|") && profile.info[k].status === "done");
    const allOk = doneKeys.length === total && doneKeys.every(k => profile.info[k].correct === true);
    let bonus = 0;
    const medals = [];
    if (total && allOk && !profile.info[ctx.eje + "|*"]) {
      profile.info[ctx.eje + "|*"] = { status: "bonus", at: Date.now() };
      profile.infoXp = (Number(profile.infoXp) || 0) + INFO_BONUS;
      bonus = INFO_BONUS;
      if (!profile.earned.infoEje) { profile.earned.infoEje = now; medals.push("infoEje"); }
    }
    // Medalla "Lector curioso": 50 datos curiosos respondidos bien (de cualquier eje, cuenta todo lo acumulado).
    const datosBien = Object.keys(profile.info).filter(k => !k.endsWith("|*") && profile.info[k].status === "done" && profile.info[k].correct === true).length;
    if (datosBien >= INFO_CORRECT_GOAL && !profile.earned.infoSiete) { profile.earned.infoSiete = now; medals.push("infoSiete"); }
    progress.logSideXp(profile, "Dato curioso", xpBefore, medals);
    writeProfile(tx, ctx.appId, ctx.pKey, profile, { name: ctx.student.name, division: ctx.student.division, year: ctx.student.year, uid: ctx.auth.uid });
    return { done: true, correct, delta, correctAnswer: ctx.q.respuesta, infoXp: profile.infoXp, bonus, medals };
  });
});

// ------------------------------------------------------------------ Memoria de Banderas (desafío diario)
// XP según intentos (1 intento = dar vuelta 2 cartas). Lo calcula solo el servidor.
function memoReward(attempts) {
  if (attempts <= 22) return { xp: 15, rank: "Memoria Fotográfica" };
  if (attempts <= 30) return { xp: 11, rank: "Excelente" };
  if (attempts <= 40) return { xp: 7, rank: "Muy bien" };
  if (attempts <= 55) return { xp: 5, rank: "Completado" };
  return { xp: 2, rank: "Perseverante" };
}

function memoCtx(request) {
  const auth = requireAuth(request);
  const student = studentOf(auth);
  const pKey = medalKeyOfAuth(auth);
  if (!student || !pKey) throw new HttpsError("failed-precondition", "Iniciá sesión como alumno para jugar el desafío diario.");
  return { auth, student, pKey, appId: appIdOf(request.data || {}) };
}

// Estado del día para el alumno: si ya jugó hoy y con qué resultado (la fuente de verdad es el servidor).
exports.memotestStatus = onCall(OPTS, async request => {
  const ctx = memoCtx(request);
  await assertNotBlocked(ctx.auth.uid);
  const snap = await publicRef(ctx.appId, "medals", ctx.pKey).get();
  const profile = progress.normalizeProfile(snap.exists ? snap.data() : {});
  const today = argentinaDate();
  const played = profile.ultimoMemotest === today && profile.memotestRecord;
  const started = !played && profile.memotestStart === today;
  let resume = null;
  if (started) {
    const stateSnap = await publicRef(ctx.appId, "memotest", ctx.pKey).get();
    const st = stateSnap.exists ? stateSnap.data() : null;
    if (st && st.date === today) resume = { matched: st.matched || [], attempts: st.attempts || 0, seconds: st.seconds || 0 };
  }
  return { today, played: Boolean(played), started, record: played ? profile.memotestRecord : null, best: profile.memotestBest || null, resume };
});

// Marca el inicio del desafío de hoy. Una vez iniciado no se puede volver a empezar aunque se salga.
exports.memotestStart = onCall(OPTS, async request => {
  const ctx = memoCtx(request);
  await assertNotBlocked(ctx.auth.uid);
  const today = argentinaDate();
  const medalRef = publicRef(ctx.appId, "medals", ctx.pKey);
  return db.runTransaction(async tx => {
    const snap = await tx.get(medalRef);
    const profile = progress.normalizeProfile(snap.exists ? snap.data() : {});
    if (profile.ultimoMemotest === today && profile.memotestRecord) return { ok: false, played: true, record: profile.memotestRecord, best: profile.memotestBest || null };
    if (profile.memotestStart === today) return { ok: false, started: true };
    profile.memotestStart = today;
    writeProfile(tx, ctx.appId, ctx.pKey, profile, { name: ctx.student.name, division: ctx.student.division, year: ctx.student.year, uid: ctx.auth.uid });
    return { ok: true };
  });
});

// Guarda el avance del tablero de hoy (parejas encontradas, intentos y tiempo) para seguir más tarde.
exports.memotestSave = onCall(OPTS, async request => {
  const ctx = memoCtx(request);
  await assertNotBlocked(ctx.auth.uid);
  const data = request.data || {};
  const attempts = Number(data.attempts);
  const seconds = Math.min(Math.max(0, Math.floor(Number(data.seconds) || 0)), 24 * 3600);
  const matched = Array.isArray(data.matched) ? data.matched.map(c => String(c).toUpperCase()) : null;
  if (!Number.isInteger(attempts) || attempts < 0 || attempts > 500) throw new HttpsError("invalid-argument", "Cantidad de intentos inválida.");
  if (!matched || matched.length > 15 || !matched.every(c => /^[A-Z]{2}$/.test(c)) || new Set(matched).size !== matched.length) {
    throw new HttpsError("invalid-argument", "Progreso del tablero inválido.");
  }
  const today = argentinaDate();
  const medalSnap = await publicRef(ctx.appId, "medals", ctx.pKey).get();
  const profile = progress.normalizeProfile(medalSnap.exists ? medalSnap.data() : {});
  if (profile.ultimoMemotest === today && profile.memotestRecord) return { ok: false, played: true };
  if (profile.memotestStart !== today) throw new HttpsError("failed-precondition", "Primero empezá el desafío de hoy.");
  await publicRef(ctx.appId, "memotest", ctx.pKey).set({ date: today, matched, attempts, seconds, updatedAt: new Date().toISOString() });
  return { ok: true };
});

// Docente: reinicia el desafío diario de un alumno (quita el resultado de hoy y su XP, y libera el desafío).
function requireTeacherToken(request) {
  const tk = request.auth && request.auth.token;
  if (!tk || tk.teacher !== true || !(Number(tk.teacherUntil) > Date.now())) throw new HttpsError("permission-denied", "Ingresá primero como docente.");
}
exports.teacherMemotestReset = onCall(OPTS, async request => {
  requireTeacherToken(request);
  const data = request.data || {};
  const appId = appIdOf(data);
  const medalKey = clean(data.medalKey, 120);
  if (!medalKey) throw new HttpsError("invalid-argument", "Falta el alumno.");
  const medalRef = publicRef(appId, "medals", medalKey);
  return db.runTransaction(async tx => {
    const snap = await tx.get(medalRef);
    if (!snap.exists) return { ok: false, reason: "unknown" };
    const raw = snap.data();
    const profile = progress.normalizeProfile(raw);
    const hadRecord = Boolean(profile.memotestRecord);
    const hadStart = Boolean(profile.memotestStart);
    if (!hadRecord && !hadStart) return { ok: true, reset: false };
    if (hadRecord) {
      profile.memotestXp = Math.max(0, (Number(profile.memotestXp) || 0) - (Number(profile.memotestRecord.xp) || 0));
    }
    if (profile.memotestBest && profile.memotestBest.date === profile.ultimoMemotest) profile.memotestBest = null;
    profile.ultimoMemotest = "";
    profile.memotestRecord = null;
    profile.memotestStart = "";
    const who = { name: raw.playerName || "", division: raw.division || "", year: raw.year || "", uid: raw.uid || "" };
    writeProfile(tx, appId, medalKey, profile, who);
    tx.delete(publicRef(appId, "memotest", medalKey));
    return { ok: true, reset: true };
  });
});

// Libera el desafío de hoy si el alumno salió sin dar vuelta ninguna carta (no vio nada del tablero).
exports.memotestCancel = onCall(OPTS, async request => {
  const ctx = memoCtx(request);
  await assertNotBlocked(ctx.auth.uid);
  const today = argentinaDate();
  const medalRef = publicRef(ctx.appId, "medals", ctx.pKey);
  return db.runTransaction(async tx => {
    const snap = await tx.get(medalRef);
    const profile = progress.normalizeProfile(snap.exists ? snap.data() : {});
    if (profile.ultimoMemotest === today && profile.memotestRecord) return { ok: false, played: true };
    if (profile.memotestStart !== today) return { ok: true };
    profile.memotestStart = "";
    writeProfile(tx, ctx.appId, ctx.pKey, profile, { name: ctx.student.name, division: ctx.student.division, year: ctx.student.year, uid: ctx.auth.uid });
    tx.delete(publicRef(ctx.appId, "memotest", ctx.pKey));
    return { ok: true };
  });
});

// Registra el resultado del desafío de hoy: una sola vez por día y alumno.
exports.memotestFinish = onCall(OPTS, async request => {
  const ctx = memoCtx(request);
  await assertNotBlocked(ctx.auth.uid);
  const data = request.data || {};
  const attempts = Number(data.attempts);
  const pairs = Number(data.pairs);
  const seconds = Math.min(Math.max(0, Math.floor(Number(data.seconds) || 0)), 24 * 3600);
  if (!Number.isInteger(attempts) || attempts < 15 || attempts > 500) throw new HttpsError("invalid-argument", "Cantidad de intentos inválida.");
  if (pairs !== 15) throw new HttpsError("failed-precondition", "El desafío todavía no terminó.");
  const today = argentinaDate();
  const reward = memoReward(attempts);
  const medalRef = publicRef(ctx.appId, "medals", ctx.pKey);
  return db.runTransaction(async tx => {
    const snap = await tx.get(medalRef);
    const profile = progress.normalizeProfile(snap.exists ? snap.data() : {});
    const xpBefore = progress.profileXp(profile);
    if (profile.ultimoMemotest === today && profile.memotestRecord) {
      return { repeated: true, ...profile.memotestRecord };
    }
    if (profile.memotestStart !== today) throw new HttpsError("failed-precondition", "Primero empezá el desafío de hoy.");
    const record = { date: today, attempts, seconds, xp: reward.xp, rank: reward.rank };
    profile.ultimoMemotest = today;
    profile.memotestRecord = record;
    const prevBest = profile.memotestBest;
    if (!prevBest || attempts < prevBest.attempts || (attempts === prevBest.attempts && seconds < prevBest.seconds)) {
      profile.memotestBest = { date: today, attempts, seconds };
    }
    profile.memotestXp = (Number(profile.memotestXp) || 0) + reward.xp;
    profile.memotestGames = (Number(profile.memotestGames) || 0) + 1;
    const medals = [];
    const grant = progress.grantFn(profile, medals);
    if (attempts < MEMO_FAST_ATTEMPTS) grant("memoFast");
    if (profile.memotestGames >= 10) grant("memoGames10");
    progress.grantGrandMaster(profile, medals);
    progress.logSideXp(profile, "Desafío diario: Banderas", xpBefore, medals);
    writeProfile(tx, ctx.appId, ctx.pKey, profile, { name: ctx.student.name, division: ctx.student.division, year: ctx.student.year, uid: ctx.auth.uid });
    return { repeated: false, ...record, medals };
  });
});

// ------------------------------------------------------------------ ¿Qué ocurrió antes? (desafío diario)
// Los años solo los conoce el servidor (hechos.private.js). El tiempo y el XP también los controla solo el servidor.
const ANTES_FACTS = require("./hechos.private.js");
const ANTES_ROUNDS = 10;
const ANTES_TIME_MS = 9000;      // segundos para responder cada consigna
const ANTES_GRACE_MS = 2000;     // margen por demora de red
const ANTES_FEEDBACK_MS = 1500;  // pausa entre consignas (la muestra el cliente)
const ANTES_MAX_XP = 10;         // 1 XP por cada respuesta correcta

// Dificultad: las primeras 6 consignas son libres; las últimas 4 suben (diferencia de años entre los dos hechos).
function antesRange(n) {
  if (n === 6) return [100, 200];
  if (n === 7) return [75, 150];
  if (n === 8) return [50, 100];
  if (n === 9) return [1, 49];
  return [1, Infinity];
}

function antesGameRef(appId, medalKey) {
  return db.collection("antesGames").doc(appId + "__" + medalKey);
}
function antesLabel(anio) {
  return anio < 0 ? Math.abs(anio) + " a.C." : String(anio);
}
function antesCorrectSide(game, n) {
  const r = game.rounds[n];
  return ANTES_FACTS[r.top].anio < ANTES_FACTS[r.bottom].anio ? "top" : "bottom";
}
function antesReveal(game, n) {
  const r = game.rounds[n];
  return { top: { label: antesLabel(ANTES_FACTS[r.top].anio) }, bottom: { label: antesLabel(ANTES_FACTS[r.bottom].anio) } };
}
// Lo que ve el alumno: texto y emoji, sin año.
function antesRoundsView(game) {
  return game.rounds.map((r, n) => ({
    n,
    top: { texto: ANTES_FACTS[r.top].texto, emoji: ANTES_FACTS[r.top].emoji },
    bottom: { texto: ANTES_FACTS[r.bottom].texto, emoji: ANTES_FACTS[r.bottom].emoji }
  }));
}
// Arma 10 parejas con 20 hechos distintos, respetando la dificultad de cada consigna.
function antesNewGame(today) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const used = new Set();
    const rounds = [];
    let ok = true;
    for (let n = 0; n < ANTES_ROUNDS && ok; n++) {
      const [lo, hi] = antesRange(n);
      let found = null;
      for (let t = 0; t < 3000 && !found; t++) {
        const a = Math.floor(Math.random() * ANTES_FACTS.length);
        const b = Math.floor(Math.random() * ANTES_FACTS.length);
        if (a === b || used.has(a) || used.has(b)) continue;
        const d = Math.abs(ANTES_FACTS[a].anio - ANTES_FACTS[b].anio);
        if (d < lo || d > hi || d === 0) continue;
        found = [a, b];
      }
      if (!found) { ok = false; break; }
      used.add(found[0]); used.add(found[1]);
      rounds.push(Math.random() < 0.5 ? { top: found[0], bottom: found[1] } : { top: found[1], bottom: found[0] });
    }
    if (ok) return { date: today, rounds, answers: [], score: 0, roundStart: Date.now() };
  }
  throw new HttpsError("internal", "No se pudo armar el juego de hoy. Probá de nuevo.");
}
function antesWho(ctx) {
  return { name: ctx.student.name, division: ctx.student.division, year: ctx.student.year, uid: ctx.auth.uid };
}

exports.antesStatus = onCall(OPTS, async request => {
  const ctx = memoCtx(request);
  await assertNotBlocked(ctx.auth.uid);
  const today = argentinaDate();
  const snap = await publicRef(ctx.appId, "medals", ctx.pKey).get();
  const profile = progress.normalizeProfile(snap.exists ? snap.data() : {});
  if (profile.ultimoAntes === today && profile.antesRecord) {
    return { today, played: true, record: profile.antesRecord, started: false, answered: ANTES_ROUNDS };
  }
  const gSnap = await antesGameRef(ctx.appId, ctx.pKey).get();
  const g = gSnap.exists ? gSnap.data() : null;
  const started = Boolean(g && g.date === today);
  return { today, played: false, record: null, started, answered: started ? g.answers.length : 0 };
});

// Empieza el juego de hoy (o devuelve el que ya estaba en curso, para seguir donde quedó).
exports.antesStart = onCall(OPTS, async request => {
  const ctx = memoCtx(request);
  await assertNotBlocked(ctx.auth.uid);
  const today = argentinaDate();
  const medalRef = publicRef(ctx.appId, "medals", ctx.pKey);
  const gameRef = antesGameRef(ctx.appId, ctx.pKey);
  return db.runTransaction(async tx => {
    const snap = await tx.get(medalRef);
    const gSnap = await tx.get(gameRef);
    const profile = progress.normalizeProfile(snap.exists ? snap.data() : {});
    if (profile.ultimoAntes === today && profile.antesRecord) return { ok: false, played: true, record: profile.antesRecord };
    let game = gSnap.exists ? gSnap.data() : null;
    if (!game || game.date !== today) {
      game = antesNewGame(today);
      profile.antesStart = today;
      writeProfile(tx, ctx.appId, ctx.pKey, profile, antesWho(ctx));
      tx.set(gameRef, game);
    }
    const now = Date.now();
    const remainingMs = game.answers.length < ANTES_ROUNDS
      ? Math.max(0, Math.min(ANTES_TIME_MS, (game.roundStart || now) + ANTES_TIME_MS - now))
      : 0;
    return {
      ok: true,
      rounds: antesRoundsView(game),
      answered: game.answers.length,
      score: game.score,
      remainingMs,
      revealed: game.answers.map((ans, n) => ({ n, pick: ans.pick, correct: ans.correct, correctSide: antesCorrectSide(game, n), years: antesReveal(game, n) }))
    };
  });
});

// Registra la respuesta de una consigna (o el vencimiento del tiempo). Al responder la última, guarda el XP (una vez por día).
exports.antesAnswer = onCall(OPTS, async request => {
  const ctx = memoCtx(request);
  await assertNotBlocked(ctx.auth.uid);
  const data = request.data || {};
  const n = Number(data.round);
  const pickRaw = data.pick;
  const pick = pickRaw === "top" || pickRaw === "bottom" || pickRaw === "timeout" ? pickRaw : "";
  if (!Number.isInteger(n) || n < 0 || n >= ANTES_ROUNDS || !pick) throw new HttpsError("invalid-argument", "Respuesta inválida.");
  const today = argentinaDate();
  const medalRef = publicRef(ctx.appId, "medals", ctx.pKey);
  const gameRef = antesGameRef(ctx.appId, ctx.pKey);
  return db.runTransaction(async tx => {
    const snap = await tx.get(medalRef);
    const gSnap = await tx.get(gameRef);
    const profile = progress.normalizeProfile(snap.exists ? snap.data() : {});
    const xpBefore = progress.profileXp(profile);
    if (profile.ultimoAntes === today && profile.antesRecord) return { ok: false, played: true, record: profile.antesRecord };
    const game = gSnap.exists ? gSnap.data() : null;
    if (!game || game.date !== today) throw new HttpsError("failed-precondition", "Primero empezá el juego de hoy.");
    if (n !== game.answers.length) throw new HttpsError("failed-precondition", "Esa consigna ya fue respondida o no es la que toca.");
    const now = Date.now();
    const timedOut = pick === "timeout" || now > (game.roundStart || now) + ANTES_TIME_MS + ANTES_GRACE_MS;
    const correctSide = antesCorrectSide(game, n);
    const correct = !timedOut && pick === correctSide;
    game.answers.push({ pick: timedOut ? "timeout" : pick, correct });
    if (correct) game.score += 1;
    const done = game.answers.length === ANTES_ROUNDS;
    const out = { ok: true, round: n, correct, timedOut, pick: timedOut ? "timeout" : pick, correctSide, years: antesReveal(game, n), answered: game.answers.length, score: game.score, done };
    if (!done) {
      game.roundStart = now + ANTES_FEEDBACK_MS;
      tx.set(gameRef, game);
      return out;
    }
    const xp = Math.min(game.score, ANTES_MAX_XP);
    const record = { date: today, score: game.score, xp, perfect: game.score === ANTES_ROUNDS };
    profile.ultimoAntes = today;
    profile.antesRecord = record;
    profile.antesXp = (Number(profile.antesXp) || 0) + xp;
    profile.antesGames = (Number(profile.antesGames) || 0) + 1;
    const medals = [];
    const grant = progress.grantFn(profile, medals);
    if (record.perfect) grant("antesPerfect");
    if (profile.antesGames >= 10) grant("antesGames10");
    progress.grantGrandMaster(profile, medals);
    progress.logSideXp(profile, "Desafío diario: ¿Qué ocurrió antes?", xpBefore, medals);
    writeProfile(tx, ctx.appId, ctx.pKey, profile, antesWho(ctx));
    tx.set(gameRef, game);
    return { ...out, record, medals };
  });
});

// Docente: reinicia el juego de hoy de un alumno (quita su resultado y su XP, y libera el juego).
exports.teacherAntesReset = onCall(OPTS, async request => {
  requireTeacherToken(request);
  const data = request.data || {};
  const appId = appIdOf(data);
  const medalKey = clean(data.medalKey, 120);
  if (!medalKey) throw new HttpsError("invalid-argument", "Falta el alumno.");
  const medalRef = publicRef(appId, "medals", medalKey);
  return db.runTransaction(async tx => {
    const snap = await tx.get(medalRef);
    if (!snap.exists) return { ok: false, reason: "unknown" };
    const raw = snap.data();
    const profile = progress.normalizeProfile(raw);
    if (!profile.antesRecord && !profile.antesStart) return { ok: true, reset: false };
    if (profile.antesRecord) profile.antesXp = Math.max(0, (Number(profile.antesXp) || 0) - (Number(profile.antesRecord.xp) || 0));
    profile.ultimoAntes = "";
    profile.antesRecord = null;
    profile.antesStart = "";
    const who = { name: raw.playerName || "", division: raw.division || "", year: raw.year || "", uid: raw.uid || "" };
    writeProfile(tx, appId, medalKey, profile, who);
    tx.delete(antesGameRef(appId, medalKey));
    return { ok: true, reset: true };
  });
});

// Contadores del curso (resumen anual del panel docente).
const counters = require("./counters");

exports.teacherCounters = onCall(OPTS, async request => {
  requireTeacherToken(request);
  const appId = appIdOf(request.data || {});
  const prefix = appId + "__";
  const fieldId = admin.firestore.FieldPath.documentId();
  const snap = await db.collection("quizCounters").where(fieldId, ">=", prefix).where(fieldId, "<", prefix + "\uf8ff").get();
  return { docs: snap.docs.map(d => ({ group: d.id.slice(prefix.length), ...d.data() })) };
});

// Recalcula los contadores leyendo todo el historial (se usa una vez para cargar el año anterior, o para corregir).
exports.teacherRebuildCounters = onCall({ ...OPTS, timeoutSeconds: 540, memory: "512MiB" }, async request => {
  requireTeacherToken(request);
  const appId = appIdOf(request.data || {});
  const col = db.collection("artifacts").doc(appId).collection("public").doc("data").collection("attempts");
  const acc = {};
  let last = null, total = 0;
  for (;;) {
    let q = col.orderBy(admin.firestore.FieldPath.documentId()).limit(500);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    if (snap.empty) break;
    snap.docs.forEach(d => {
      const rec = d.data();
      total += 1;
      counters.groupsFor(rec).forEach(({ group, player }) => {
        acc[group] = counters.sumInto(acc[group] || {}, counters.plainPatch(rec, player));
      });
    });
    last = snap.docs[snap.docs.length - 1];
    if (snap.size < 500) break;
  }
  for (const group of Object.keys(acc)) await counters.countersRef(appId, group).set(acc[group]);
  return { ok: true, attempts: total, groups: Object.keys(acc) };
});
