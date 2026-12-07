#!/usr/bin/env node
/**
 * Decide START sau PAUSE dupa data/ora Europe/Bucharest.
 *
 * === REGULI (editeaza aici) ===
 *
 * Decizia e pe orice minut din Europe/Bucharest, nu doar la minutele din cron.
 * Aceeasi fereastra intoarce mereu aceeasi actiune, deci o rulare intarziata
 * sau repetata este idempotenta: nu inverseaza starea.
 *
 * Din 2026-12-03 (inclusiv), in fiecare zi:
 *   START in [11:00, 14:00) si [18:00, 01:00); PAUSE in rest.
 * 2026-11-27..2026-12-02: START doar in [18:30, 01:00).
 *   01:00 opreste. 00:00–00:59 raman pornite (fereastra de seara).
 *
 * 2026-11-26 (doar ziua aceea): START in [11:00, 14:00) si [18:30, 01:00).
 * 2026-11-16..25 raman pornite toata ziua (programul de atunci).
 *
 * Sarbatori, AUTO mereu PAUSE (fara START):
 *   [2026-12-21 01:00, 2026-12-27 18:00)
 *   [2027-01-01 01:00, 2027-01-05 18:00)
 *   27–31 dec seara e normal. 31 dec 18:00 porneste si 1 ian 01:00 opreste.
 *   Programul normal revine la 18:00 pe 5 ian 2027.
 *
 * Hold de buget (PAUSE_UNTIL_EVENING): daca holdDate este ziua curenta din
 * Bucuresti si ora este inainte de 18:00, rezultatul este PAUSE chiar daca
 * programul ar fi START. La 18:00 hold-ul expira si programul reia (START
 * pana la 01:00). Hold-ul nu trece de miezul noptii: data de ieri nu blocheaza
 * ziua noua. Exceptia Black Friday are prioritate fata de hold.
 *
 * Un cron (event schedule) aplica programul: START in ferestre, PAUSE in afara.
 * Exceptie, doar 2026-11-30, [00:00, 18:30): cron-ul AUTO are skip=true si nu
 * comuta nimic (anunturile pornite manual raman pornite). La 18:30 exceptia
 * expira.
 * 1 si 2 dec 2026 anunturile raman pornite toata ziua. Orice AUTO care ar
 * face PAUSE in [2026-12-01 00:00, 2026-12-03 00:59] are skip=true.
 * Prima pauza dupa aceea este 2026-12-03 01:00. START in interval ramane.
 * Inainte de 18:00, un hold activ tine PAUSE, deci cron-ul nu porneste
 * anunturile. La 18:00 hold-ul expirat e sters si se porneste.
 *
 * Inainte de 2026-11-16 (neschimbat):
 *   Fereastra larga 2026-11-02..05 si 2026-11-07..15:
 *     START in [11:00, 14:00) si [19:00, 01:00); PAUSE in rest.
 *   Black Friday [2026-11-05 18:30, 2026-11-07 01:00): mereu START.
 *   In rest: START in [18:30, 01:00); PAUSE in rest.
 *
 * Weekend: pentru alta ora de start, decomenteaza WEEKEND_START de mai jos.
 * Fus: Europe/Bucharest prin Intl (noiembrie = UTC+2, vara = UTC+3). Nu se
 * foloseste un offset fix.
 */

'use strict';

// --- configurare usoara ---
const DEFAULT_START_MIN = 18 * 60 + 30; // 18:30 inclusiv: inainte de 16 nov, seara de 26 nov, 27 nov–2 dec
const EVENING_RESUME_MIN = 18 * 60; // 18:00 inclusiv: hold-ul expira aici; din 3 dec 2026 fereastra de seara
// Fereastra larga (doar pana la 15 nov 2026): [11:00, 14:00) si [19:00, 01:00)
const WIDE_AM_START_MIN = 11 * 60;
const WIDE_AM_END_MIN = 14 * 60;
const WIDE_PM_START_MIN = 19 * 60;
// Doar 26 nov 2026: [11:00, 14:00) si [18:30, 01:00)
const SPLIT_AM_START_MIN = 11 * 60;
const SPLIT_AM_END_MIN = 14 * 60;
const PAUSE_AT_MIN = 1 * 60;            // [00:00, 01:00) inca pornit; 01:00 opreste

const WIDE_RANGES = [
  { y: 2026, m: 11, from: 2, to: 5 },
  { y: 2026, m: 11, from: 7, to: 15 },
];

const BF_START = stamp(2026, 11, 5, 18, 30);
const BF_END = stamp(2026, 11, 7, 1, 0);
// 1–2 dec 2026 pornite toata ziua: nu opri pana la 3 dec 00:59 inclusiv.
const DEC_ON_SKIP_FROM = stamp(2026, 12, 1, 0, 0);
const DEC_ON_SKIP_TO = stamp(2026, 12, 3, 0, 59);
// Sarbatori: mereu PAUSE. Capetele de seara (18:00) sunt exclusive.
const HOLIDAY_PAUSES = [
  [stamp(2026, 12, 21, 1, 0), stamp(2026, 12, 27, 18, 0)],
  [stamp(2027, 1, 1, 1, 0), stamp(2027, 1, 5, 18, 0)],
];

// Pentru alta ora in weekend, decomenteaza:
// const WEEKEND_START_MIN = 17 * 60; // 17:00 sambata/duminica
const WEEKEND_START_MIN = null;

const MODES = ['AUTO', 'START', 'PAUSE', 'PAUSE_UNTIL_EVENING'];
// --- sfarsit configurare ---

function stamp(y, m, d, H, M) {
  return ((((y * 100 + m) * 100 + d) * 100 + H) * 100 + M);
}

function isoDate(p) {
  const pad = n => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

function minutesOf(p) {
  return p.hour * 60 + p.minute;
}

function isWideDay(y, m, d) {
  return WIDE_RANGES.some(r => r.y === y && r.m === m && d >= r.from && d <= r.to);
}

/** 16–25 nov 2026: pornite toata ziua (in afara de hold). */
function isAllDayScheduleDay(y, m, d) {
  return y === 2026 && m === 11 && d >= 16 && d <= 25;
}

/** Doar 26 nov 2026: 11:00–14:00 si 18:30–01:00. */
function isSplitWindowDay(y, m, d) {
  return y === 2026 && m === 11 && d === 26;
}

/** Din 3 dec 2026: 11:00–14:00 si 18:00–01:00. Sarbatorile raman PAUSE. */
function isTwoWindowDay(y, m, d) {
  if (y > 2026) return true;
  if (y < 2026) return false;
  if (m > 12) return true;
  if (m < 12) return false;
  return d >= 3;
}

function isBlackFriday(p) {
  return stamp(p.year, p.month, p.day, p.hour, p.minute) >= BF_START
    && stamp(p.year, p.month, p.day, p.hour, p.minute) < BF_END;
}

function isHolidayPause(p) {
  const ts = stamp(p.year, p.month, p.day, p.hour, p.minute);
  return HOLIDAY_PAUSES.some(([from, to]) => ts >= from && ts < to);
}

/** AUTO care ar opri in 1 dec 00:00 .. 3 dec 00:59 nu se executa. */
function isDecOnPauseSkip(p) {
  const ts = stamp(p.year, p.month, p.day, p.hour, p.minute);
  return ts >= DEC_ON_SKIP_FROM && ts <= DEC_ON_SKIP_TO;
}

/**
 * Actiunea din program, fara hold.
 * @returns {'START'|'PAUSE'}
 */
function scheduleAction(p) {
  const { year: y, month: m, day: d, weekday: D } = p;
  const NOW = minutesOf(p);

  if (isBlackFriday(p)) return 'START';
  if (isHolidayPause(p)) return 'PAUSE';

  const weekendOverride = WEEKEND_START_MIN != null && D >= 6;

  if (isWideDay(y, m, d) && !weekendOverride) {
    const inMorning = NOW >= WIDE_AM_START_MIN && NOW < WIDE_AM_END_MIN;
    const inEvening = NOW >= WIDE_PM_START_MIN || NOW < PAUSE_AT_MIN;
    if (inMorning || inEvening) return 'START';
    return 'PAUSE';
  }

  if (isAllDayScheduleDay(y, m, d) && !weekendOverride) {
    return 'START';
  }

  if (isSplitWindowDay(y, m, d) && !weekendOverride) {
    const inMorning = NOW >= SPLIT_AM_START_MIN && NOW < SPLIT_AM_END_MIN;
    const inEvening = NOW >= DEFAULT_START_MIN || NOW < PAUSE_AT_MIN;
    if (inMorning || inEvening) return 'START';
    return 'PAUSE';
  }

  if (isTwoWindowDay(y, m, d) && !weekendOverride) {
    const inMorning = NOW >= SPLIT_AM_START_MIN && NOW < SPLIT_AM_END_MIN;
    const inEvening = NOW >= EVENING_RESUME_MIN || NOW < PAUSE_AT_MIN;
    if (inMorning || inEvening) return 'START';
    return 'PAUSE';
  }

  const startMin = weekendOverride ? WEEKEND_START_MIN : DEFAULT_START_MIN;
  if (NOW >= startMin || NOW < PAUSE_AT_MIN) return 'START';
  return 'PAUSE';
}

/**
 * Hold-ul de buget forteaza PAUSE inainte de 18:00 in ziua lui.
 * Dupa 18:00, sau in alta zi, nu schimba actiunea.
 */
function applyHold(action, p, holdDate) {
  if (!holdDate) return action;
  if (holdDate !== isoDate(p)) return action;
  if (minutesOf(p) < EVENING_RESUME_MIN) return 'PAUSE';
  return action;
}

/**
 * @param {{ year:number, month:number, day:number, hour:number, minute:number, weekday:number }} p
 * @param {string|null} [holdDate] YYYY-MM-DD, sau null
 * @returns {'START'|'PAUSE'}
 */
function decide(p, holdDate) {
  const action = scheduleAction(p);
  if (isBlackFriday(p)) return action;
  return applyHold(action, p, holdDate || null);
}

/**
 * Ce face o rulare (cron sau workflow_dispatch) cu hold-ul existent.
 *
 * persist=true inseamna ca trebuie scris un artifact nou:
 *   storedHoldDate = 'YYYY-MM-DD'  → hold pana la 18:00 in ziua aceea
 *   storedHoldDate = null           → hold sters
 * persistRequired=true: daca scrierea esueaza, NU se comuta anunturile
 *   (START trebuie sa stearga hold-ul, PAUSE_UNTIL_EVENING trebuie sa-l puna).
 * La 18:00 stergerea din AUTO e best-effort: anunturile pornesc oricum.
 *
 * @returns {{
 *   action: 'START'|'PAUSE',
 *   persist: boolean,
 *   persistRequired: boolean,
 *   storedHoldDate: string|null,
 *   note: string|null,
 *   skip: boolean
 * }}
 */
function resolveDispatch(mode, parts, holdDate, eventName) {
  if (!MODES.includes(mode)) throw new Error('Mod invalid: ' + mode);

  const today = isoDate(parts);
  const beforeEvening = minutesOf(parts) < EVENING_RESUME_MIN;
  const current = holdDate || null;

  if (mode === 'START') {
    return {
      action: 'START',
      persist: current !== null,
      persistRequired: current !== null,
      storedHoldDate: null,
      note: current
        ? 'START manual: sterg hold-ul, ca reluarea de la 18:00 sa nu mai tina pauza.'
        : null,
      skip: false,
    };
  }

  if (mode === 'PAUSE') {
    return {
      action: 'PAUSE',
      persist: false,
      persistRequired: false,
      storedHoldDate: current,
      note: null,
      skip: false,
    };
  }

  if (mode === 'PAUSE_UNTIL_EVENING') {
    if (!beforeEvening) {
      return {
        action: 'PAUSE',
        persist: false,
        persistRequired: false,
        storedHoldDate: current,
        note: 'Dupa 18:00, PAUSE_UNTIL_EVENING este o oprire punctuala: hold-ul de azi nu se seteaza, iar urmatorul cron din fereastra pornita poate reporni.',
        skip: false,
      };
    }
    const already = current === today;
    return {
      action: 'PAUSE',
      persist: !already,
      persistRequired: !already,
      storedHoldDate: today,
      note: already
        ? 'Hold-ul pentru azi este deja setat. Opresc (idempotent).'
        : 'Hold pana la 18:00 Europe/Bucharest in ' + today + '. Cron-urile de dinainte de 18:00 nu pornesc.',
      skip: false,
    };
  }

  const action = decide(parts, current);
  const stale = !!(current && (current < today || (current === today && !beforeEvening)));
  // 30 nov 2026, doar cron, inainte de 18:30: nu porni si nu opri.
  // Expira la 18:30 (DEFAULT_START_MIN), nu la 18:00. 1 decembrie nu intra aici.
  if (eventName === 'schedule' && today === '2026-11-30' && minutesOf(parts) < DEFAULT_START_MIN) {
    return {
      action,
      persist: false,
      persistRequired: false,
      storedHoldDate: current,
      note: '30 nov 2026, inainte de 18:30: cron-ul nu porneste si nu opreste.',
      skip: true,
    };
  }
  if (action === 'PAUSE' && isDecOnPauseSkip(parts)) {
    return {
      action,
      persist: false,
      persistRequired: false,
      storedHoldDate: current,
      note: '1-2 dec 2026: anunturile raman pornite. Aceasta oprire nu se executa.',
      skip: true,
    };
  }
  return {
    action,
    persist: stale,
    persistRequired: false,
    storedHoldDate: null,
    note: stale ? 'Hold-ul a expirat. Il sterg si aplic programul.' : null,
    skip: false,
  };
}

/**
 * Citeste un document de hold. holdDate null inseamna "sters".
 * @param {string|object} value
 * @returns {string|null}
 */
function parseHoldDocument(value) {
  const obj = typeof value === 'string' ? JSON.parse(value) : value;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('hold json invalid');
  }
  if (!Object.prototype.hasOwnProperty.call(obj, 'holdDate')) {
    throw new Error('hold json fara holdDate');
  }
  if (obj.holdDate == null || obj.holdDate === '') return null;
  if (typeof obj.holdDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(obj.holdDate)) {
    throw new Error('holdDate invalid: ' + obj.holdDate);
  }
  return obj.holdDate;
}

/** Parts for "now" in Europe/Bucharest, or for a wall-clock "YYYY-MM-DD HH:mm" as Bucuresti. */
function bucharestParts(when) {
  if (typeof when === 'string') {
    const m = when.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/);
    if (!m) throw new Error('Format asteptat: YYYY-MM-DD HH:mm, primit: ' + when);
    const year = +m[1], month = +m[2], day = +m[3], hour = +m[4], minute = +m[5];
    const wdSun0 = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    const weekday = wdSun0 === 0 ? 7 : wdSun0;
    return { year, month, day, hour, minute, weekday };
  }

  const date = when instanceof Date ? when : new Date();
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Bucharest',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    weekday: 'short',
  }).formatToParts(date);

  const get = t => parts.find(p => p.type === t).value;
  const wdMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  let hour = parseInt(get('hour'), 10);
  if (hour === 24) hour = 0;

  return {
    year: parseInt(get('year'), 10),
    month: parseInt(get('month'), 10),
    day: parseInt(get('day'), 10),
    hour,
    minute: parseInt(get('minute'), 10),
    weekday: wdMap[get('weekday')],
  };
}

function decideFor(when, holdDate) {
  return decide(bucharestParts(when), holdDate || null);
}

module.exports = {
  decide,
  decideFor,
  bucharestParts,
  resolveDispatch,
  parseHoldDocument,
  scheduleAction,
  applyHold,
  isoDate,
  EVENING_RESUME_MIN,
  MODES,
};

if (require.main === module) {
  const arg = process.argv[2];
  const action = arg ? decideFor(arg) : decideFor(new Date());
  process.stdout.write(action + '\n');
}
