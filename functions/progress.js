/**
 * Progreso del alumno (XP, medallas, nivel) calculado en el servidor — Desafío Histórico
 *
 * Son las MISMAS reglas que antes calculaba el navegador, pero ahora las aplica el servidor al cerrar una
 * partida verificada (quizFinish) o al conocerse el resultado de un duelo. El navegador ya no escribe
 * las colecciones medals ni profiles (las reglas de Firestore lo impiden): solo las lee.
 */

const XP_RULES = { lowPenalty: 10, duelLoss: 10, lowRatio: 0.15, correct: 6, game: 10, day: 25, duelWin: 30, medal: 60, bonus: 50, reviewFactor: 0.5, bonusRatio: 0.85, reviewDailyCap: 40, blitzCorrect: 3, blitzWrong: 3 };

// Racha: 1 XP por el primer acierto, 2 por el segundo, 3 por el tercero…, con tope por partida. Un error resta el número de esa pregunta.
const RACHA_XP_CAP = 100;

const LEVEL_XP = [0, 200, 480, 800, 1150, 1520, 1920, 2330, 2760, 3200, 3650, 4120, 4600, 5090, 5590, 6090, 6610, 7140, 7670, 8210, 8760, 9320, 9880, 10450, 11030, 11610, 12200, 12790, 13390, 14000];

const MEDAL_IDS = [
  "first", "antimedal", "perfect", "streak5", "lightning", "survivor", "chronicler", "historian", "constant3", "constant7", "expert",
  "duelist", "duelwin", "duelwin3", "games10", "games25", "scholar", "constant14", "blitzer", "marathon", "allround",
  "fixer50", "fixer100", "explorer", "review5", "review100", "reviewdays5", "reviewperfect", "reviewstreak5", "streakdays7", "streakdays14", "infoEje", "infoSiete", "memoFast", "memoGames10", "antesPerfect", "antesGames10", "racha5", "racha10", "rachaGames10", "desafio67", "weekendStudy", "sinAyudas", "vueltaClase", "scholar2", "centenario", "blitz10", "napoleon", "alejandro", "sanmartin", "grandmaster"
];

// XP que da cada medalla según su dificultad: fáciles 20, medias 40, el resto 60.
const MEDAL_XP_EASY = ["first", "allround", "duelist", "reviewstreak5", "review5", "racha5", "desafio67", "weekendStudy", "vueltaClase"];
const MEDAL_XP_MID = ["perfect", "streak5", "lightning", "blitzer", "survivor", "expert", "explorer", "duelwin", "reviewperfect", "constant3", "games10", "reviewdays5", "chronicler", "fixer50", "infoEje", "racha10", "rachaGames10", "sinAyudas"];
function medalXp(id) { if (id === "antimedal") return -100; return MEDAL_XP_EASY.includes(id) ? 20 : MEDAL_XP_MID.includes(id) ? 40 : XP_RULES.medal; }
function medalsXp(earned) { return Object.keys(earned || {}).reduce((a, id) => a + medalXp(id), 0); }

const MODE_MAX_BONUS = { challenge: 125, blitz: 0, review: 0 };

// Racha de días de clase seguidos (lunes a viernes). Sábados y domingos no cortan ni suman la racha.
function schoolStreak(days) {
  const ms = d => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
  const week = Array.from(new Set(arr(days).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)))).map(ms)
    .filter(t => { const w = new Date(t).getUTCDay(); return w !== 0 && w !== 6; }).sort((a, b) => a - b);
  let best = 0, run = 0, prev = null;
  for (const t of week) {
    if (prev !== null) {
      let next = prev + 86400000;
      while ([0, 6].includes(new Date(next).getUTCDay())) next += 86400000;
      run = next === t ? run + 1 : 1;
    } else run = 1;
    prev = t;
    best = Math.max(best, run);
  }
  return best;
}

function arr(v) { return Array.isArray(v) ? v : []; }
function num(v) { return Number(v) || 0; }

// Deja el perfil con todos sus campos (igual que getMedalProfile en la app).
function normalizeProfile(raw) {
  const profile = raw && typeof raw === "object" ? raw : {};
  const st = profile.stats && typeof profile.stats === "object" ? profile.stats : (profile.stats = {});
  ["games", "correctTotal", "orderCorrect", "lowGames", "mistakesFixed", "reviewCorrect", "reviewGames", "bestStreak", "duelGames", "duelCorrect"].forEach(k => { st[k] = num(st[k]); });
  ["days", "duelsPlayed", "duelWins", "bonusDays", "duelLosses", "modesPlayed", "topicsPlayed", "reviewDays"].forEach(k => { st[k] = arr(st[k]).slice(); });
  if (!st.topicGood || typeof st.topicGood !== "object") st.topicGood = {};
  ["byMode", "byTopic", "byType"].forEach(k => { if (!st[k] || typeof st[k] !== "object" || Array.isArray(st[k])) st[k] = {}; });
  st.recent = arr(st.recent).slice(-12);
  if (!st.daily || typeof st.daily !== "object") st.daily = { date: "", challenge: 0, blitz: 0, review: 0, duel: 0 };
  if (!profile.earned || typeof profile.earned !== "object") profile.earned = {};
  if (!profile.revoked || typeof profile.revoked !== "object") profile.revoked = {};
  if (typeof profile.resetAt !== "string") profile.resetAt = "";
  profile.xpLog = arr(profile.xpLog).slice(-300);
  if (!profile.info || typeof profile.info !== "object" || Array.isArray(profile.info)) profile.info = {};
  profile.infoXp = num(profile.infoXp);
  profile.memotestXp = num(profile.memotestXp);
  profile.memotestGames = num(profile.memotestGames);
  profile.antesGames = num(profile.antesGames);
  if (typeof profile.ultimoMemotest !== "string") profile.ultimoMemotest = "";
  if (typeof profile.memotestStart !== "string") profile.memotestStart = "";
  profile.antesXp = num(profile.antesXp);
  if (typeof profile.ultimoAntes !== "string") profile.ultimoAntes = "";
  if (typeof profile.antesStart !== "string") profile.antesStart = "";
  if (!profile.antesRecord || typeof profile.antesRecord !== "object") profile.antesRecord = null;
  if (typeof profile.avatar !== "string") profile.avatar = "";
  if (typeof profile.avatarAt !== "string") profile.avatarAt = "";
  return profile;
}

// Historial de XP: cada partida o duelo deja su detalle (de dónde sale cada punto).
function todayAR() { return new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Mendoza" }); }
// Movimientos de XP que no son partidas (Dato curioso, Desafío diario): quedan en el historial del día.
function logSideXp(profile, label, xpBefore, medalIds) {
  const delta = Math.round(profileXp(profile) - xpBefore);
  const medalItems = (medalIds || []).map(id => ({ t: "Medalla", id, xp: medalXp(id) }));
  const rest = delta - medalItems.reduce((a, it) => a + (Number(it.xp) || 0), 0);
  const items = rest !== 0 ? [{ t: label, xp: rest }, ...medalItems] : medalItems;
  if (delta === 0 && items.length === 0) return;
  profile.xpLog = arr(profile.xpLog).concat([{ d: todayAR(), xp: delta, items }]).slice(-300);
}

function logXp(profile, day, items, xpBefore) {
  const delta = Math.round(profileXp(profile) - xpBefore);
  const rest = delta - items.reduce((a, it) => a + (Number(it.xp) || 0), 0);
  if (rest !== 0) items.push({ t: "Otros ajustes", xp: rest });
  if (delta === 0 && items.length === 0) return;
  profile.xpLog = arr(profile.xpLog).concat([{ d: day || todayAR(), xp: delta, items }]).slice(-300);
}

function profileXp(profile) {
  const st = (profile && profile.stats) || {};
  const medalsPts = profile && profile.earned ? medalsXp(profile.earned) : 0;
  const reviewCorrect = Math.min(num(st.reviewCorrect), num(st.correctTotal));
  const reviewGames = Math.min(num(st.reviewGames), num(st.games));
  // El XP de Repaso se acumula con tope diario (st.reviewXp). Perfiles viejos, sin ese dato, usan el cálculo anterior.
  const reviewXp = typeof st.reviewXp === "number" ? st.reviewXp
    : reviewCorrect * XP_RULES.correct * XP_RULES.reviewFactor + reviewGames * XP_RULES.game * XP_RULES.reviewFactor;
  return Math.max(0, (num(st.correctTotal) - reviewCorrect) * XP_RULES.correct
    + (num(st.games) - reviewGames) * XP_RULES.game
    + reviewXp
    // Contrarreloj: se cuenta con su propio XP (ver applyGame), así que se quita lo que le daba la regla general.
    - num(st.blitzCorrect) * (XP_RULES.correct - XP_RULES.blitzCorrect)
    - num(st.blitzGames) * XP_RULES.game
    - num(st.blitzWrong) * XP_RULES.blitzWrong
    // Racha: su XP ya está en st.rachaNet; se quita lo que le daba la regla general (partida y aciertos).
    - num(st.duelGames) * XP_RULES.game - num(st.duelCorrect) * XP_RULES.correct
    + num(st.rachaNet) - num(st.rachaCorrect) * XP_RULES.correct - num(st.rachaGames) * XP_RULES.game
    + arr(st.days).length * XP_RULES.day
    + arr(st.duelWins).length * XP_RULES.duelWin
    + arr(st.bonusDays).length * XP_RULES.bonus
    + medalsPts
    + num(profile.infoXp)
    + num(profile.memotestXp)
    + num(profile.antesXp)
    - num(st.lowGames) * XP_RULES.lowPenalty
    - arr(st.duelLosses).length * XP_RULES.duelLoss);
}

function levelOf(xp) {
  let level = 1;
  LEVEL_XP.forEach((min, i) => { if (xp >= min) level = i + 1; });
  return level;
}

function grantGrandMaster(profile, gained) {
  if (profile.earned.grandmaster) return;
  if (MEDAL_IDS.filter(id => id !== "grandmaster" && id !== "antimedal").every(id => profile.earned[id])) {
    profile.earned.grandmaster = new Date().toISOString();
    gained.push("grandmaster");
  }
}

function grantFn(profile, gained) {
  return id => {
    if (profile.earned[id]) return;
    profile.earned[id] = new Date().toISOString();
    gained.push(id);
  };
}

/**
 * Aplica al perfil una partida terminada.
 * g: { mode, practice, total, answered, correct, score, lives, livesOn, results:[{index,isCorrect,elapsedMs}], types:[tipo por consigna],
 *      topic, dailyKey, room, duelCode, today }
 * Devuelve { gained:[ids], xpNote }.
 */
function applyGame(profileIn, g) {
  const profile = normalizeProfile(profileIn);
  const st = profile.stats;
  const gained = [];
  let xpNote = "";
  const grant = grantFn(profile, gained);
  let reviewAdd = 0, bonusNow = false, lowNow = false;

  if (g.practice) {
    // Práctica de errores: solo suma errores corregidos (no cuenta como partida, ni XP de partida ni límite diario).
    st.mistakesFixed += g.correct;
    [["fixer50", 50], ["fixer100", 100]].forEach(([id, goal]) => { if (st.mistakesFixed >= goal) grant(id); });
    grantGrandMaster(profile, gained);
    return { gained, xpNote, items: [] };
  }

  const total = g.total;
  const competitive = g.mode !== "review";
  const xpBefore = profileXp(profile);
  const firstOfDay = !st.days.includes(g.today);
  const maxPerQ = 100 + (MODE_MAX_BONUS[g.mode] || 0);

  if (!competitive && typeof st.reviewXp !== "number") {
    st.reviewXp = Math.min(num(st.reviewCorrect), num(st.correctTotal)) * XP_RULES.correct * XP_RULES.reviewFactor
      + Math.min(num(st.reviewGames), num(st.games)) * XP_RULES.game * XP_RULES.reviewFactor;
  }
  st.games += 1;
  st.correctTotal += g.correct;
  // Contrarreloj: XP propio (2 por acierto, -1 por error). Sus contadores se restan del cálculo general en profileXp.
  if (g.mode === "racha") {
    const kR = num(g.correct);
    const wrongR = Math.max(0, num(g.answered) - kR);
    st.rachaGames = num(st.rachaGames) + 1;
    st.rachaCorrect = num(st.rachaCorrect) + kR;
    st.rachaNet = num(st.rachaNet) + Math.min(RACHA_XP_CAP, kR * (kR + 1) / 2) - (wrongR ? num(g.answered) : 0);
  }
  if (g.mode === "blitz") {
    st.blitzGames = num(st.blitzGames) + 1;
    st.blitzCorrect = num(st.blitzCorrect) + num(g.correct);
    st.blitzWrong = num(st.blitzWrong) + Math.max(0, num(g.answered) - num(g.correct));
  }
  // Duelos: solo dan XP por ganar (30) o perder (−10); sus aciertos y su partida base no cuentan.
  if (competitive && g.duelCode) { st.duelGames += 1; st.duelCorrect += num(g.correct); }
  if (!competitive) {
    if (!st.reviewDays.includes(g.today)) st.reviewDays.push(g.today);
    st.reviewGames += 1; st.reviewCorrect += g.correct;
    // XP de Repaso sin tope diario (el límite de partidas por día ya controla el avance).
    const add = Math.max(0, (g.correct * XP_RULES.correct + XP_RULES.game) * XP_RULES.reviewFactor);
    st.reviewXp += add;
    reviewAdd = add;
    xpNote = "+" + Math.round(add) + " XP de Repaso";
  }
  if (st.daily.date !== g.today) st.daily = { date: g.today, challenge: 0, blitz: 0, review: 0, duel: 0 };
  if (g.dailyKey && !g.room) st.daily[g.dailyKey] = num(st.daily[g.dailyKey]) + 1;

  if (competitive && !g.duelCode && !["blitz", "racha"].includes(g.mode) && total >= 5 && g.score < XP_RULES.lowRatio * total * maxPerQ) {
    st.lowGames += 1;
    lowNow = true;
    xpNote = "−" + XP_RULES.lowPenalty + " XP: el puntaje fue menor al " + Math.round(XP_RULES.lowRatio * 100) + "% del máximo posible.";
  }
  if (competitive && !g.duelCode && !["blitz", "racha"].includes(g.mode) && total >= 5 && g.score >= XP_RULES.bonusRatio * total * maxPerQ && !st.bonusDays.includes(g.today)) {
    st.bonusDays.push(g.today);
    bonusNow = true;
    xpNote = "⭐ Bonus de puntaje alto: +" + XP_RULES.bonus + " XP";
  }

  const ordered = g.results.slice().sort((a, b) => a.index - b.index);
  recordStats(st, g, ordered);
  st.orderCorrect += ordered.filter(r => g.types[r.index] === "order" && r.isCorrect).length;
  // Vuelta a clase: primera partida del día después de 7 días o más sin jugar.
  let comeback = false;
  if (!st.days.includes(g.today)) {
    const ms = d => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
    const prev = st.days.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d < g.today).sort().pop();
    if (prev && (ms(g.today) - ms(prev)) / 86400000 >= 7) comeback = true;
    st.days.push(g.today);
  }
  const topic = g.topic;
  if (competitive && total > 0 && g.correct / total >= 0.8 && topic && topic !== "Todos los ejes") st.topicGood[topic] = (st.topicGood[topic] || 0) + 1;
  if (g.duelCode && !st.duelsPlayed.includes(g.duelCode)) st.duelsPlayed.push(g.duelCode);
  if (g.mode && !st.modesPlayed.includes(g.mode)) st.modesPlayed.push(g.mode);
  if (topic && topic !== "Todos los ejes" && !st.topicsPlayed.includes(topic)) st.topicsPlayed.push(topic);

  let maxStreak = 0, streak = 0, fast = 0;
  ordered.forEach(r => {
    streak = r.isCorrect ? streak + 1 : 0;
    maxStreak = Math.max(maxStreak, streak);
    if (r.isCorrect && g.mode !== "review" && num(r.elapsedMs) <= 5000) fast += 1;
  });

  grant("first");
  // AntiMedalla: 10 respuestas incorrectas seguidas dentro de una misma partida (cualquier modo). Resta 100 XP, una sola vez.
  let wrongStreak = 0, maxWrongStreak = 0;
  ordered.forEach(r => { wrongStreak = r.isCorrect ? 0 : wrongStreak + 1; maxWrongStreak = Math.max(maxWrongStreak, wrongStreak); });
  if (maxWrongStreak >= 10) grant("antimedal");
  if (competitive && total >= 5 && g.correct === total) grant("perfect");
  if (competitive && maxStreak >= 5) grant("streak5");
  if (competitive && fast >= 3) grant("lightning");
  if (g.mode === "challenge" && g.livesOn && g.lives === 3 && total >= 5 && g.answered === total) grant("survivor");
  if (st.orderCorrect >= 10) grant("chronicler");
  if (st.correctTotal >= 100) grant("historian");
  if (st.days.length >= 3) grant("constant3");
  if (st.days.length >= 7) grant("constant7");
  if (Object.values(st.topicGood).some(count => count >= 3)) grant("expert");
  if (st.duelsPlayed.length >= 1) grant("duelist");
  if (st.games >= 10) grant("games10");
  if (st.games >= 25) grant("games25");
  if (st.correctTotal >= 500) grant("scholar");
  if (st.correctTotal >= 1000) grant("scholar2");
  if (st.games >= 100) grant("centenario");
  if (num(st.blitzGames) >= 10) grant("blitz10");
  if (arr(st.duelWins).length >= 10) grant("napoleon");
  if (num(st.blitzCorrect) >= 100) grant("alejandro");
  if (num(st.reviewGames) >= 30) grant("sanmartin");
  if (st.days.length >= 14) grant("constant14");
  st.bestStreak = Math.max(num(st.bestStreak), schoolStreak(st.days));
  if (st.bestStreak >= 7) grant("streakdays7");
  if (st.bestStreak >= 14) grant("streakdays14");
  if (g.mode === "blitz" && total >= 5 && g.correct / total >= 0.8) grant("blitzer");
  if (st.games >= 50) grant("marathon");
  if (["review", "challenge", "blitz", "racha"].every(m => st.modesPlayed.includes(m))) grant("allround");
  if (st.topicsPlayed.length >= 5) grant("explorer");
  // Medallas de práctica (Repaso)
  if (st.reviewGames >= 5) grant("review5");
  if (st.reviewCorrect >= 100) grant("review100");
  if (st.reviewDays.length >= 5) grant("reviewdays5");
  if (!competitive && total >= 10 && g.correct === total) grant("reviewperfect");
  if (!competitive && maxStreak >= 5) grant("reviewstreak5");
  // Medallas de Racha: la racha termina con el primer error, así que los aciertos de la partida son una sola racha seguida.
  // Fin de semana de estudio: jugó en 3 sábados o domingos distintos.
  const weekendDays = st.days.filter(d => { const w = new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10))).getUTCDay(); return w === 0 || w === 6; });
  if (weekendDays.length >= 3) grant("weekendStudy");
  if (comeback) grant("vueltaClase");
  // Sin ayudas: terminó una partida de Desafío sin pistas ni 50/50.
  if (competitive && g.mode === "challenge" && !g.practice && total >= 5 && g.answered === total && !g.usedHelp) grant("sinAyudas");
  if (g.mode === "racha" && num(g.correct) >= 5) grant("racha5");
  if (g.mode === "racha" && num(g.correct) >= 10) grant("racha10");
  if (num(st.rachaGames) >= 10) grant("rachaGames10");
  // Medalla "67": 67 respuestas correctas en Desafío (modo challenge, no Repaso ni Contrarreloj).
  if (st.byMode && st.byMode.challenge && num(st.byMode.challenge.c) >= 67) grant("desafio67");
  grantGrandMaster(profile, gained);
  const items = [];
  if (!competitive) { if (reviewAdd > 0) items.push({ t: "Partida de Repaso", xp: Math.round(reviewAdd) }); }
  else {
    if (g.mode === "racha") {
      const kR = num(g.correct);
      const wrongR = Math.max(0, num(g.answered) - kR);
      items.push({ t: "Partida de Racha: " + kR + " aciertos (tope " + RACHA_XP_CAP + " XP)", xp: Math.min(RACHA_XP_CAP, kR * (kR + 1) / 2) });
      if (wrongR > 0) items.push({ t: "Racha: error en la pregunta " + num(g.answered), xp: -num(g.answered) });
    } else if (g.mode === "blitz") {
      if (g.correct > 0) items.push({ t: "Partida de Contrarreloj: aciertos " + g.correct, xp: g.correct * XP_RULES.blitzCorrect });
      const wrongN = Math.max(0, num(g.answered) - num(g.correct));
      if (wrongN > 0) items.push({ t: "Contrarreloj: errores " + wrongN, xp: -wrongN * XP_RULES.blitzWrong });
    } else if (!g.duelCode) {
      items.push({ t: "Partida de Desafío", xp: XP_RULES.game });
      if (g.correct > 0) items.push({ t: "Respuestas correctas: " + g.correct, xp: g.correct * XP_RULES.correct });
    }
  }
  if (firstOfDay) items.push({ t: "Primera partida del día", xp: XP_RULES.day });
  if (bonusNow) items.push({ t: "Bonus por puntaje alto", xp: XP_RULES.bonus });
  if (lowNow) items.push({ t: "Puntaje bajo", xp: -XP_RULES.lowPenalty });
  gained.forEach(id => items.push({ t: "Medalla", id, xp: medalXp(id) }));
  logXp(profile, g.today, items, xpBefore);
  return { gained, xpNote, items };
}

// Estadísticas del alumno (aciertos por modo, eje y tipo de consigna, y últimas partidas) para su pantalla "Mis estadísticas".
function bump(map, key, ok) {
  if (!key) return;
  const e = map[key] || (map[key] = { c: 0, t: 0 });
  e.t += 1;
  if (ok) e.c += 1;
}
function recordStats(st, g, ordered) {
  ordered.forEach(r => {
    bump(st.byMode, g.mode, r.isCorrect);
    bump(st.byType, g.types[r.index], r.isCorrect);
    const topic = arr(g.qTopics)[r.index];
    if (topic) bump(st.byTopic, topic, r.isCorrect);
  });
  if (g.total > 0) st.recent = st.recent.concat([{ d: g.today, m: g.mode, c: g.correct, t: g.total }]).slice(-12);
}

/** Resultado de un duelo para un jugador: "win" | "loss". Se aplica una sola vez por duelo. */
function applyDuel(profileIn, code, outcome) {
  const profile = normalizeProfile(profileIn);
  const st = profile.stats;
  const gained = [];
  const xpBefore = profileXp(profile);
  if (outcome === "loss") {
    const lossItems = [{ t: "Duelo perdido", xp: -XP_RULES.duelLoss }];
    if (!st.duelLosses.includes(code)) {
      st.duelLosses.push(code);
      logXp(profile, todayAR(), lossItems, xpBefore);
    }
    return { gained, items: lossItems };
  }
  if (outcome !== "win" || st.duelWins.includes(code)) return { gained, items: [] };
  st.duelWins.push(code);
  const grant = grantFn(profile, gained);
  grant("duelwin");
  if (st.duelWins.length >= 3) grant("duelwin3");
  grantGrandMaster(profile, gained);
  const items = [{ t: "Duelo ganado", xp: XP_RULES.duelWin }];
  gained.forEach(id => items.push({ t: "Medalla", id, xp: medalXp(id) }));
  logXp(profile, todayAR(), items, xpBefore);
  return { gained, items };
}

// Campos del documento que ve el docente y la ficha pública del ranking de niveles.
function summaryFields(profile) {
  const xp = Math.round(profileXp(profile));
  return { xp, level: levelOf(xp), count: Object.keys(profile.earned).length };
}

module.exports = { medalXp, schoolStreak, XP_RULES, MEDAL_IDS, grantFn, grantGrandMaster, normalizeProfile, profileXp, levelOf, applyGame, applyDuel, summaryFields, logSideXp };
