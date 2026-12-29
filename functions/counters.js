// Contadores del curso: se van sumando al cerrar cada partida, así el resumen del año no necesita leer todo el historial.
// Un documento por grupo: "ALL" (todo), cada curso (p. ej. "3° Humanidades") y "GUESTS" (invitados con cuenta).
const crypto = require("crypto");
const admin = require("firebase-admin");
const db = admin.firestore();

function countersRef(appId, group) {
  return db.collection("quizCounters").doc(appId + "__" + group);
}

// Clave segura para un mapa de Firestore: sin puntos ni barras; las claves largas se resumen con un hash.
function keyOf(text) {
  const s = String(text || "");
  const readable = s.replace(/[.\/\[\]*`~]/g, "·").slice(0, 60);
  const hash = crypto.createHash("sha1").update(s).digest("hex").slice(0, 12);
  return readable + " #" + hash;
}

// Grupos a los que suma una partida (mismas reglas que el resumen del panel).
function groupsFor(record) {
  const player = name => (name ? keyOf(name) : "");
  const out = [{ group: "ALL", player: !record.isOutsider && !record.isGroup ? player(record.playerName) : "" }];
  if (!record.isOutsider && record.division) out.push({ group: record.division, player: !record.isGroup ? player(record.playerName) : "" });
  if (record.registeredGuest) out.push({ group: "GUESTS", player: !record.isGroup ? player(record.playerName) : "" });
  return out;
}

// Suma de una partida en números planos (sin tokens de Firestore), para poder acumular varias consignas.
function plainPatch(record, player) {
  const p = { games: 1, correct: Number(record.correct) || 0, total: Number(record.total) || 0, topics: {}, questions: {}, picks: {}, justifications: {}, players: {} };
  if (player) p.players[player] = 1;
  (Array.isArray(record.questionResponses) ? record.questionResponses : []).forEach(r => {
    if (!r) return;
    const topicLabel = (r.year || record.year || "") + " · " + (r.topic || record.topic || "Eje sin identificar");
    const topicKey = keyOf(topicLabel);
    const t = p.topics[topicKey] || (p.topics[topicKey] = { label: topicLabel, correct: 0, total: 0 });
    t.total += 1; if (r.isCorrect) t.correct += 1;
    if (!r.questionId) return;
    const qk = keyOf(r.questionId);
    const prompt = String(r.prompt || r.questionId).slice(0, 600);
    const q = p.questions[qk] || (p.questions[qk] = { prompt, topic: topicLabel, correct: 0, total: 0, wrong: 0 });
    q.total += 1; if (r.isCorrect) q.correct += 1; else q.wrong += 1;
    if (!r.isCorrect && r.selectedOption && !r.timedOut && ["mc", "vf"].includes(r.type)) {
      const pk = keyOf(r.questionId + " ¦ " + r.selectedOption);
      const e = p.picks[pk] || (p.picks[pk] = { prompt, option: String(r.selectedOption).slice(0, 400), year: r.year || record.year || "", topic: r.topic || record.topic || "", n: 0 });
      e.n += 1;
    }
    if (r.type === "vf" && r.selectedJustification && r.justificationCorrect === false) {
      const jk = keyOf(r.questionId + " ¦ " + r.selectedJustification);
      const e = p.justifications[jk] || (p.justifications[jk] = { prompt, text: String(r.selectedJustification).slice(0, 400), topic: topicLabel, count: 0 });
      e.count += 1;
    }
  });
  return p;
}

// Suma recursiva: números se suman, textos se reemplazan.
function sumInto(target, patch) {
  Object.keys(patch).forEach(k => {
    const v = patch[k];
    if (typeof v === "number") target[k] = (Number(target[k]) || 0) + v;
    else if (v && typeof v === "object" && !Array.isArray(v)) { target[k] = target[k] && typeof target[k] === "object" ? target[k] : {}; sumInto(target[k], v); }
    else target[k] = v;
  });
  return target;
}

// Convierte los números en incrementos de Firestore (para sumar al cerrar la partida, sin leer el documento).
function toIncrements(obj) {
  const out = {};
  Object.keys(obj).forEach(k => {
    const v = obj[k];
    if (typeof v === "number") out[k] = admin.firestore.FieldValue.increment(v);
    else if (v && typeof v === "object" && !Array.isArray(v)) out[k] = toIncrements(v);
    else out[k] = v;
  });
  return out;
}

// Dentro de la transacción que guarda la partida.
function addCountersTx(tx, appId, record) {
  groupsFor(record).forEach(({ group, player }) => {
    tx.set(countersRef(appId, group), toIncrements(plainPatch(record, player)), { merge: true });
  });
}

module.exports = { countersRef, groupsFor, plainPatch, sumInto, addCountersTx };
