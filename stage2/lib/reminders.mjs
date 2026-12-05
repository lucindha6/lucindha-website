// Reminder schedule for the 2-working-day response commitment (REBUILT December 2026 from the
// design approved in principle on 11 November 2026; fictional-data development only).
//
// Internal notices only: nothing here sends anything to an enquirer. Each notice is saved as an
// unaddressed draft in "Stage 2 notices", as before.
//
// The deadline: the website promises a reply "within 2 working days". The day an enquiry arrives
// doesn't count, so the deadline is the END of the 2nd working day after the arrival day (UK time).
//   e.g. arrives Wed -> due by end of Fri; arrives Fri or Sat -> due by end of Tue.
//
// Checks run at three UK times, chosen around a full-time weekday job (practice work on weekday
// evenings and Saturdays):
//   - 12 noon on working days: information only, so you can plan your evening. No action expected
//     during working hours.
//   - 6pm on working days: the main time to reply.
//   - 9am on Saturdays (and weekday bank holidays): one weekend summary, no per-enquiry notices.
//
// Per enquiry, at most these, in order (a missed check never produces a stale notice: only the
// latest stage that applies is sent, and the earlier ones are marked as skipped):
//   1. advance       6pm on the working day BEFORE the deadline day ("reply due tomorrow")
//   2. due-today     12 noon on the deadline day ("reply due today: by this evening")
//   3. overdue       12 noon on the first working day after the deadline
//   4. still-overdue 6pm on each later working day, at most MAX_ESCALATIONS times
import { isWorkingDay } from "./workdays.mjs";

export const SLOTS = { noon: 12, evening: 18, weekend: 9 };
export const MAX_ESCALATIONS = 5;

export const ukDate = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(d);
const ukHour = (d) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", hourCycle: "h23" }).format(d));
const noonUtcOf = (date) => { const [y, m, dd] = date.split("-").map(Number); return new Date(Date.UTC(y, m - 1, dd, 12)); };
const nextDay = (date) => { const d = noonUtcOf(date); d.setUTCDate(d.getUTCDate() + 1); return ukDate(d); };
const working = (date) => isWorkingDay(noonUtcOf(date));
export function nextWorkingDay(date) { let d = nextDay(date); while (!working(d)) d = nextDay(d); return d; }

/** Which check this is: "noon" | "evening" | "weekend", or null if it isn't a check time. */
export function slotOf(now) {
  const d = new Date(now);
  const date = ukDate(d);
  const hour = ukHour(d);
  if (working(date)) return hour === SLOTS.noon ? "noon" : hour === SLOTS.evening ? "evening" : null;
  const weekday = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short" }).format(d);
  return hour === SLOTS.weekend && weekday !== "Sun" ? "weekend" : null; // Saturdays and weekday bank holidays
}

/** The deadline day (UK date): the 2nd working day after the day the enquiry arrived. */
export function deadlineDay(createdIso) {
  const arrived = ukDate(new Date(createdIso));
  return nextWorkingDay(nextWorkingDay(arrived));
}

/** The working day before the deadline day (the advance reminder day). */
export function advanceDay(createdIso) {
  const arrived = ukDate(new Date(createdIso));
  return nextWorkingDay(arrived);
}

/**
 * What to send for one unanswered enquiry at this check, given what's already been sent.
 * sent = { advance?, dueToday?, overdue?, escalations?: [dates] } (dates are UK dates).
 * Returns { stage, deadline, record } or null. `record` is the updated `sent`.
 */
export function stageFor(createdIso, now, sent = {}) {
  const slot = slotOf(now);
  if (!slot || slot === "weekend") return null; // weekends: summary only
  const today = ukDate(new Date(now));
  const deadline = deadlineDay(createdIso);
  const before = advanceDay(createdIso);
  const s = { escalations: [], ...sent };
  const skip = (...keys) => Object.fromEntries(keys.filter((k) => !s[k]).map((k) => [k, "skipped"]));
  if (today > deadline) {
    if (!s.overdue) return { stage: "overdue", deadline, record: { ...s, ...skip("advance", "dueToday"), overdue: today } };
    if (slot === "evening" && s.overdue !== today && !s.escalations.includes(today) && s.escalations.length < MAX_ESCALATIONS)
      return { stage: "still-overdue", deadline, record: { ...s, escalations: [...s.escalations, today] } };
    return null;
  }
  if (today === deadline) {
    if (!s.dueToday) return { stage: "due-today", deadline, record: { ...s, ...skip("advance"), dueToday: today } };
    return null;
  }
  if (today === before && slot === "evening" && !s.advance) return { stage: "advance", deadline, record: { ...s, advance: today } };
  return null;
}

/**
 * Outstanding list: EVERY unanswered enquiry, whatever its stage, including those whose reminders
 * have stopped after MAX_ESCALATIONS. Nothing drops off until a reply with its reference is found
 * or you resolve it yourself. items = [{ refs, createdIso, sent }]. Rows sorted by deadline, references only.
 */
export function outstandingList(items, now) {
  const today = ukDate(new Date(now));
  return items.map(({ refs, createdIso, sent = {} }) => {
    const deadline = deadlineDay(createdIso);
    const ended = (sent.escalations || []).length >= MAX_ESCALATIONS;
    return { ref: refs.join(" / "), deadline, state: deadline < today ? (ended ? "overdue (reminders ended)" : "overdue") : deadline === today ? "due today" : "open" };
  }).sort((a, b) => (a.deadline < b.deadline ? -1 : a.deadline > b.deadline ? 1 : a.ref < b.ref ? -1 : 1));
}

/** Saturday (or bank holiday) 9am summary: INFORMATION ONLY, references only, grouped by due date. */
export function weekendSummary(items, now) {
  if (slotOf(now) !== "weekend") return null;
  const today = ukDate(new Date(now));
  const next = nextWorkingDay(today);
  const after = nextWorkingDay(next);
  const overdue = [], dueNext = [], dueAfter = [], later = [];
  for (const row of outstandingList(items, now)) {
    if (row.deadline < today) overdue.push(`${row.ref} (was due ${row.deadline}${row.state.includes("ended") ? "; reminders have ended, still unresolved" : ""})`);
    else if (row.deadline <= next) dueNext.push(row.ref);
    else if (row.deadline === after) dueAfter.push(row.ref);
    else later.push(`${row.ref} (due ${row.deadline})`);
  }
  if (!overdue.length && !dueNext.length && !dueAfter.length && !later.length) return null;
  return { today, next, after, overdue, dueNext, dueAfter, later };
}

/** The most recent check time strictly before `now` (searching back up to 8 days), or null. */
export function previousCheck(now) {
  const h = 3600e3;
  let t = Math.floor(Number(now) / h) * h;
  if (t >= Number(now)) t -= h;
  for (let i = 0; i < 8 * 24; i++, t -= h) if (slotOf(t)) return t;
  return null;
}

/** Old records (before this change) only had `reminded: true`: treat that as overdue already sent. */
export function sentRecord(rec) {
  if (rec.reminders) return rec.reminders;
  return rec.reminded ? { advance: "skipped", dueToday: "skipped", overdue: "earlier", escalations: [] } : {};
}
