// Daily check (12 noon and 6pm on working days, 9am on Saturdays and weekday bank holidays, UK
// time). It keeps each open enquiry's status up to date, records your manual resolutions, and saves
// internal reminder notices on the schedule in reminders.mjs. It never deletes or sends mail, and
// nothing it does is ever seen by an enquirer.
//
// A reply only counts if it was sent to the enquirer AND its subject carries one of the
// enquiry's references. (A sent template draft carries its reference, so it counts the same way,
// whatever ID Outlook gives it once sent.) An unrelated email to the same person, or the Stage 1
// acknowledgement, never counts. Deleting a draft does NOT close an enquiry: only a reply, or a
// resolution category you apply yourself, does.
//
// REBUILT December 2026 (the November version was lost before it was pushed). Safeguards added at
// the rebuild, with your approval of 5 December 2026:
//   - categories on items whose reference has no current record (expired or never existed) are
//     ignored, including conflicting categories;
//   - if categories can't be read, one accessible maintenance notice is saved (then at most one a
//     day while the problem lasts, and one when it's working again), reminders carry on, and each
//     reminder says the resolution check didn't run;
//   - near-miss category names are reported once, never treated as valid;
//   - nothing is ever closed when its resolution status is uncertain.
// Changes after the independent review (5 December 2026): one decision per Outlook item (a chain
// notice naming several references no longer gives a contradictory "Not changed" notice); a
// category that had no effect is used up, so it can't undo a later resolution; resolve and reopen
// for the same enquiry at one check count as uncertain; draft relabelling and confirmation notices
// are retried if they fail; reopening puts the draft's label back; at most one failure and one
// recovery notice a day; a notice before an open enquiry reaches the 30-day record limit; records
// are re-read just before each write; audit entries are written before the change they record.
import { createHash } from "node:crypto";
import { holidaysOutOfDate } from "./workdays.mjs";
import { noticeText } from "./notify.mjs";
import { tidy, RETAIN_DAYS } from "./handler.mjs";
import { CATEGORIES } from "./compose.mjs";
import { keyedHash } from "./util.mjs";
import { subjectHasRef } from "./graph.mjs";
import { stageFor, sentRecord, slotOf, weekendSummary, previousCheck, deadlineDay, ukDate, MAX_ESCALATIONS } from "./reminders.mjs";
import { actionsFrom, REASON_LABEL } from "./resolve.mjs";

export const OPEN = new Set(["draft-ready", "sensitive", "manual", "follow-up", "failed"]);
const STUCK_MS = 10 * 60 * 1000;
const CATEGORY_LOOKBACK_DAYS = 45;
const EXPIRY_WARNING_DAYS = 3; // notice this many days before an open enquiry's record is deleted
const hourOf = (t) => Math.floor(t / 3600e3) * 3600e3;
const short = (s) => createHash("sha256").update(String(s)).digest("base64url").slice(0, 16);
const chainOf = (rec) => rec.refs || [rec.ref];
// The label a reply draft had before Stage 2 marked it "Answered – delete draft".
const draftLabel = (rec) => (rec.draftId ? CATEGORIES.template : rec.chainSensitive ? CATEGORIES.sensitiveFollowUp : CATEGORIES.followUp);
const ukTime = (t) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t));

export async function dailyCheck({ store, graph, notify, log, env = {}, now = () => Date.now() }) {
  const t = now();
  const today = ukDate(new Date(t));
  const slotNow = slotOf(t);
  const summary = { slot: slotNow, checked: 0, answered: 0, answeredDeleteDraft: 0, reminders: 0, stages: {}, recovered: 0, errors: 0, holidaysOutOfDate: holidaysOutOfDate(t) };
  const { blobs = [] } = (await store.list({ prefix: "rec/" })) || {};
  const recs = new Map();
  for (const b of blobs) recs.set(b.key, await store.get(b.key, { type: "json" }));
  const mine = (rec) => !(env.DRAFTS_MAILBOX && rec.mailbox && rec.mailbox !== env.DRAFTS_MAILBOX);
  const tell = async (n) => { try { await notify(n); return true; } catch { summary.noticeFailures = (summary.noticeFailures || 0) + 1; return false; } };
  // Re-read a record just before writing it, so a change made meanwhile (e.g. a follow-up arriving
  // during the check) is kept. `change` gives the fields to change.
  const save = async (k, change) => {
    const cur = await store.get(k, { type: "json" });
    if (!cur) return null; // deleted meanwhile: never write a partial record
    const next = { ...cur, ...change(cur) };
    await store.setJSON(k, next);
    recs.set(k, next);
    return next;
  };
  const once = async (key) => (await store.setJSON(key, { at: t }, { onlyIfNew: true }))?.modified === true;
  // A notice that should only ever be saved once: the marker is kept only if the notice was saved,
  // so a failed notice is tried again at the next check.
  const tellOnce = async (key, n) => {
    if (!(await once(key))) return false;
    if (await tell(n)) return true;
    await store.delete?.(key);
    return false;
  };

  // 0. Set-up check: is the "Stage 2 notices" folder there? If not, say so clearly (once a day),
  //    in the log and as one warning draft in Drafts, rather than putting notices somewhere else.
  try {
    if (graph.noticeFolderExists && !(await graph.noticeFolderExists())) {
      summary.setupProblem = "stage2-notices-folder-missing";
      if (await once(`setup/${today}`)) {
        await graph.createSetupWarning({
          subject: "[Stage 2] Set-up problem: the \"Stage 2 notices\" folder is missing",
          message: `Stage 2 couldn't find a top-level folder named exactly "Stage 2 notices" in this mailbox, so it can't save its notices.\n\nPlease create it (same level as Inbox and Drafts, exact spelling). Reply drafts are still being created as normal.`,
        });
      }
    }
  } catch { summary.errors++; }

  // 0b. Missed checks: if the scheduled check before this one left no record, say so once. The
  //     very first check after deployment never raises a false alarm.
  if (slotNow) {
    const first = await store.get("run/first", { type: "json" });
    if (!first) {
      await store.setJSON("run/first", { at: t });
    } else {
      const prev = previousCheck(t);
      if (prev && prev > first.at && !(await store.get(`run/${prev}`, { type: "json" }))) {
        summary.missedChecks = [new Date(prev).toISOString()];
        await tellOnce(`missed/${prev}`, noticeText({ ref: "-", status: "missed-check", extra: `The check due at ${ukTime(prev)} (UK time) didn't run. Nothing has been lost: this check only sends the latest reminder for each enquiry, never a pile of old ones.` }));
      }
    }
  }

  // 1. Problems the webhook couldn't report.
  for (const [k, rec] of recs) {
    if (!rec) continue;
    if (rec.status === "processing" && t - rec.at > STUCK_MS) {
      // Stopped part-way (e.g. a time-out). The reference isn't stored yet, so the notice can't name it.
      if (await tell(noticeText({ ref: "unknown", status: "failed", extra: "An enquiry stopped part-way through Stage 2. Please check today's Netlify enquiry notifications and reply to any you haven't answered." }))) {
        await store.setJSON(k, { ...rec, status: "stuck-reported" });
        recs.set(k, { ...rec, status: "stuck-reported" });
        summary.recovered++;
      }
      continue;
    }
    if (!mine(rec)) continue;
    if (rec.noticeFailed && OPEN.has(rec.status)) {
      if (await tell(noticeText({ ref: rec.ref, status: "failed", extra: `The notice for ${rec.ref} couldn't be delivered when it arrived. Please read its Netlify notification and decide how to reply.` }))) {
        rec.noticeFailed = false;
        await store.setJSON(k, rec);
        summary.recovered++;
      }
    }
    const relabelId = rec.relabelDraftId || rec.chainDraftId;
    if (rec.relabelPending && relabelId) {
      try {
        const m = await graph.getMessage(relabelId);
        if (m && m.isDraft && !m.deleted) await graph.setCategory(relabelId, rec.relabelPending);
        await save(k, () => ({ relabelPending: null, relabelDraftId: undefined }));
        summary.recovered++;
      } catch { summary.errors++; }
    }
    // A "resolved" or "reopened" confirmation that couldn't be saved at the time.
    if (rec.confirmPending) {
      if (await tell(noticeText({ ref: chainOf(rec).join(" / "), ...rec.confirmPending }))) {
        await save(k, () => ({ confirmPending: undefined }));
        summary.recovered++;
      }
    }
  }

  // 1b. Manual resolution: Outlook categories you applied yourself.
  if (graph.categorisedItems) await resolutions({ store, graph, recs, mine, tell, tellOnce, save, summary, t, today });

  // 2. Open enquiries: one scan of Sent Items for all of them.
  const open = [...recs].filter(([, r]) => r && OPEN.has(r.status) && mine(r) && !r.followedUpBy);
  const unanswered = [];
  const expiringSoon = [];
  let sent = [];
  if (open.length) {
    const since = open.map(([, r]) => r.createdIso).sort()[0];
    try {
      sent = await graph.sentSince(since);
    } catch {
      summary.errors += open.length;
      summary.sentItemsFailed = true;
      // Say so, at most once a day: without Sent Items no reminders go out, which you'd otherwise not notice.
      await tellOnce(`sentfail/${today}`, noticeText({ ref: "-", status: "maintenance", extra: [
        "Stage 2 couldn't check your Sent Items at this check, so it can't tell which enquiries have been answered.",
        "What this means: no reminders were sent this time (that's safer than reminding you about something you've answered). Nothing has been closed.",
        "This can also happen if more than 1,000 emails have been sent since the oldest open enquiry arrived.",
        "What to do: nothing straight away. Stage 2 tries again at every check. If this notice comes back tomorrow, please ask for the Microsoft connection to be checked, and keep an eye on open enquiries yourself.",
      ].join("\n") }));
      await finish(store, summary, slotNow, t, log, tellOnce, today, "sent-items");
      return summary; // without Sent Items, no reminders: better than false ones
    }
  }
  for (const [k, rec] of open) {
    summary.checked++;
    try {
      const refs = rec.refs || [rec.ref];
      const replied = sent.some((m) => m.at >= rec.createdIso && subjectHasRef(m.subject, refs)
        && m.recipients.some((a) => keyedHash(a, env.STAGE2_HASH_SECRET) === rec.toHash));
      const draftId = rec.draftId || rec.chainDraftId;
      if (replied) {
        // If an unsent draft is still waiting (you replied another way), flag it so it isn't sent twice.
        let leftover = false;
        if (draftId) {
          const m = await graph.getMessage(draftId);
          if (m && m.isDraft && !m.deleted) {
            await graph.setCategory(draftId, CATEGORIES.answeredElsewhere);
            leftover = true;
          }
        }
        await save(k, () => ({ status: leftover ? "answered-delete-draft" : "answered" }));
        leftover ? summary.answeredDeleteDraft++ : summary.answered++;
        continue;
      }
      unanswered.push({ refs, createdIso: rec.createdIso, sent: sentRecord(rec) });
      // Records are kept for 30 days. Say so before an open enquiry drops out of tracking.
      if (t - rec.at > (RETAIN_DAYS - EXPIRY_WARNING_DAYS) * 864e5) {
        const ends = ukDate(new Date(rec.at + RETAIN_DAYS * 864e5));
        expiringSoon.push(`${refs.join(" / ")} (${ends})`);
        // No per-enquiry notices at weekends or on bank holidays: the summary lists it instead,
        // and the 3-day lead time leaves at least one working day for the notice.
        if (slotNow !== "weekend") await tellOnce(`expiring/${refs[0]}`, noticeText({ ref: refs.join(" / "), status: "expiring", extra: [
          `Stage 2 keeps enquiry records for ${RETAIN_DAYS} days. ${refs.join(" / ")} reaches that limit on ${ends}, and no reply with its reference or resolution has been found.`,
          "After that date it won't appear in reminders or the Saturday summary.",
          "What to do: check it yourself, and reply or mark it resolved before then.",
        ].join("\n") }));
      }
      const plan = stageFor(rec.createdIso, t, sentRecord(rec));
      if (plan) {
        const last = plan.stage === "still-overdue" && plan.record.escalations.length >= MAX_ESCALATIONS;
        const extra = [
          `Reply due by the end of ${plan.deadline} (your 2-working-day commitment).`,
          last ? `This is the last reminder for ${refs.join(" / ")}. It stays on the outstanding list and the Saturday summary until a reply with its reference is found or you mark it resolved.` : null,
          summary.resolutionCheckFailed ? "Note: Stage 2 couldn't read your Outlook categories at this check, so a resolution you've applied may not have been seen yet. Nothing has been closed." : null,
        ].filter(Boolean).join("\n");
        const cur = await store.get(k, { type: "json" });
        if (!cur || cur.followedUpBy || !OPEN.has(cur.status)) continue; // changed during this check
        if (await tell(noticeText({ ref: refs.join(" / "), status: plan.stage, extra }))) {
          await save(k, () => ({ reminders: plan.record, reminded: true }));
          summary.reminders++;
          summary.stages[plan.stage] = (summary.stages[plan.stage] || 0) + 1;
        }
      }
    } catch {
      summary.errors++;
    }
  }

  // 3. Weekend summary: one notice listing references only.
  const w = weekendSummary(unanswered, t);
  if (w) {
    const lines = [
      w.overdue.length ? `Overdue: ${w.overdue.join("; ")}` : null,
      w.dueNext.length ? `Due by the end of ${w.next}: ${w.dueNext.join("; ")}` : null,
      w.dueAfter.length ? `Due by the end of ${w.after}: ${w.dueAfter.join("; ")}` : null,
      w.later.length ? `Later: ${w.later.join("; ")}` : null,
      expiringSoon.length ? `Tracking ends soon (30-day record limit), please check: ${expiringSoon.join("; ")}` : null,
      summary.resolutionCheckFailed ? "Note: Stage 2 couldn't read your Outlook categories at this check, so this list may include something you've already resolved." : null,
    ].filter(Boolean);
    if (await tellOnce(`summary/${w.today}`, noticeText({ ref: w.today, status: "summary", extra: lines.join("\n") }))) summary.reminders++;
  }

  summary.outstanding = unanswered.length;
  await finish(store, summary, slotNow, t, log, tellOnce, today);
  return summary;
}

async function finish(store, summary, slotNow, t, log, tellOnce, today, stage) {
  if (slotNow) await store.setJSON(`run/${hourOf(t)}`, { at: t, errors: summary.errors, noticeFailures: summary.noticeFailures || 0, missed: summary.missedChecks || [] });
  await tidy(store, t);
  // Out-of-date bank holidays: a maintenance notice once a week (Mondays), not every day.
  if (!stage && summary.holidaysOutOfDate && new Date(t).getUTCDay() === 1) {
    await tellOnce(`holidays/${today}`, noticeText({ ref: "-", status: "maintenance", extra: "The bank holiday list in Stage 2 needs updating: it runs out within the next month." }));
  }
  log({ fn: "stage2-daily", ...summary, ...(stage ? { stage } : {}) });
}


/**
 * Records the resolution categories you applied. Updates `recs` (through `save`) so the reminder
 * step sees the result. Never throws: any failure is counted, reported and leaves the enquiry open.
 *
 * Rules, in order:
 * - Categories can't be read: nothing changes; a maintenance notice (at most one a day, and one
 *   when reading works again).
 * - An item whose references have no current record (expired, or never existed) is ignored.
 * - Two different resolution categories on one item, or resolve and reopen for the same enquiry at
 *   one check: nothing changes; you're told once.
 * - An item naming only an OLDER reference in a follow-up chain: refused, told once. An item naming
 *   the chain's newest reference (with or without older ones) applies to the whole chain.
 * - A resolve on something not open, or a reopen on something not resolved, has no effect and is
 *   used up, so it can't act later (e.g. undo a resolution you make afterwards).
 * - Each item's category counts once.
 */
async function resolutions({ store, graph, recs, mine, tell, tellOnce, save, summary, t, today }) {
  const count = (name) => { summary[name] = (summary[name] || 0) + 1; };
  const stateKey = "state/category-check";
  const state = (await store.get(stateKey, { type: "json" })) || {};
  let items;
  try {
    items = await graph.categorisedItems(CATEGORY_LOOKBACK_DAYS);
  } catch {
    summary.errors++;
    summary.resolutionCheckFailed = true;
    const notice = noticeText({ ref: "-", status: "maintenance", extra: [
      "Stage 2 couldn't read your Outlook categories at this check.",
      "What this means: any \"Resolved\" or \"Reopen\" category you've applied hasn't been seen yet. Nothing has been closed or reopened.",
      "Reminders carry on as normal, so you may get a reminder for something you've already dealt with.",
      "What to do: nothing straight away. Stage 2 tries again at every check. If this notice comes back tomorrow, please ask for the Microsoft connection to be checked.",
    ].join("\n") });
    const next = { ...state, failing: true, since: state.failing ? state.since : t };
    if (state.lastFailureNotice !== today && (await tell(notice))) { next.lastFailureNotice = today; next.recoveryOwed = true; }
    await store.setJSON(stateKey, next);
    return;
  }
  if (state.failing) {
    // One "working again" notice, and only if you were told about the failure.
    let owed = !!state.recoveryOwed;
    if (owed && (await tell(noticeText({ ref: "-", status: "maintenance", extra: "Stage 2 can read your Outlook categories again. Any resolution you applied while it couldn't has now been checked." })))) owed = false;
    await store.setJSON(stateKey, { ...state, failing: false, recoveredAt: t, recoveryOwed: owed });
  } else if (state.recoveryOwed) {
    if (await tell(noticeText({ ref: "-", status: "maintenance", extra: "Stage 2 can read your Outlook categories again. Any resolution you applied while it couldn't has now been checked." }))) {
      await store.setJSON(stateKey, { ...state, recoveryOwed: false });
    }
  }

  const { actions, ambiguous, nearMiss } = actionsFrom(items);
  // Current records only. A superseded record (followed up by a newer one) is reached through the
  // newer record, which holds the whole chain's references, newest first.
  const byRef = new Map(); // ref -> [{ k, newest }]
  for (const [k, rec] of recs) {
    if (!rec || rec.followedUpBy || !mine(rec) || !rec.ref) continue;
    const chain = chainOf(rec);
    for (const r of chain) {
      if (!byRef.has(r)) byRef.set(r, []);
      byRef.get(r).push({ k, newest: r === chain[0] });
    }
  }
  const live = (refs) => refs.some((r) => byRef.has(r));

  for (const a of ambiguous) {
    if (!live(a.refs)) { count("ignoredNoRecord"); continue; }
    count("ambiguousResolutions");
    await tellOnce(`ambiguous/${short(a.itemId)}`, noticeText({ ref: a.refs.join(" / "), status: "maintenance", extra: [
      a.withNearMiss
        ? `An item for ${a.refs.join(" / ")} has a "Resolved" or "Reopen" category and another one whose name is nearly right, so it's not clear which you meant. Stage 2 hasn't changed anything.`
        : `An item for ${a.refs.join(" / ")} has more than one "Resolved" or "Reopen" category, so Stage 2 hasn't changed anything.`,
      "What to do: leave just the one category you mean on it. The enquiry stays as it is until then.",
    ].join("\n") }));
  }
  for (const n of nearMiss) {
    if (!live(n.refs)) { count("ignoredNoRecord"); continue; }
    count("nearMissCategories");
    await tellOnce(`nearmiss/${short(n.itemId)}/${short(n.category)}`, noticeText({ ref: n.refs.join(" / "), status: "maintenance", extra: `The category "${n.category}" on an item for ${n.refs.join(" / ")} isn't one Stage 2 recognises, so it hasn't been used.\nDid you mean "${n.meant}"? The name must match exactly, including the long dash (–).\nWhat to do: remove it and apply the category with the exact name.` }));
  }

  // Which enquiry each item applies to.
  const plans = new Map(); // record key -> [action]
  for (const a of actions) {
    const hits = a.refs.flatMap((r) => byRef.get(r) || []);
    if (!hits.length) { count("ignoredNoRecord"); continue; }
    const targets = [...new Set(hits.filter((h) => h.newest).map((h) => h.k))];
    const actionable = (k) => { const st = recs.get(k).status; return OPEN.has(st) || st === "resolved"; };
    const openOlder = hits.filter((h) => !h.newest && actionable(h.k));
    // Refused: the item names only older references in a chain, or it names an enquiry that is
    // already closed (e.g. answered) whose reference is also an older one in an open chain.
    if (!targets.length || (!targets.some(actionable) && openOlder.length)) {
      const chain = chainOf(recs.get((openOlder[0] || hits[0]).k));
      count("refusedOlderRef");
      const older = a.refs.filter((r) => byRef.has(r)).join(" / ");
      await tellOnce(`older-ref/${short(a.itemId)}`, noticeText({ ref: chain.join(" / "), status: "maintenance", extra: `Not changed: ${older} has a later enquiry from the same person (${chain[0]}).\nWhat to do: apply the category to a notice or draft for ${chain[0]}. That covers the whole chain.` }));
      continue;
    }
    for (const k of targets) {
      if (!plans.has(k)) plans.set(k, []);
      plans.get(k).push(a);
    }
  }

  for (const [k, list] of plans) {
    const rec = recs.get(k);
    const chain = chainOf(rec);
    const seen = [...(rec.resolutionHistory || []), ...(rec.ignoredActions || [])];
    const fresh = list.filter((a) => !seen.some((h) => h.itemId === a.itemId && h.action === a.action));
    if (!fresh.length) continue; // already recorded
    try {
      if (new Set(fresh.map((a) => a.action)).size > 1) {
        // Resolve and reopen for the same enquiry at one check: uncertain.
        count("ambiguousResolutions");
        await tellOnce(`conflict/${chain[0]}/${short(fresh.map((a) => `${a.itemId}:${a.action}`).sort().join(","))}`, noticeText({ ref: chain.join(" / "), status: "maintenance", extra: `${chain.join(" / ")} has both a "Resolved" and a "Reopen" category on different items, so Stage 2 hasn't changed anything.\nWhat to do: remove the one you don't mean. The enquiry stays as it is until then.` }));
        continue;
      }
      const [a, ...others] = fresh;
      const effective = a.action === "resolve" ? OPEN.has(rec.status) : rec.status === "resolved";
      const usedUp = (as) => [...(rec.ignoredActions || []), ...as.map((x) => ({ itemId: x.itemId, action: x.action, at: t }))];
      if (!effective) { await save(k, () => ({ ignoredActions: usedUp(fresh) })); continue; }
      const history = [...(rec.resolutionHistory || []), a.action === "resolve"
        ? { action: "resolve", itemId: a.itemId, reason: a.reason, at: t }
        : { action: "reopen", itemId: a.itemId, at: t }];
      const draftId = rec.draftId || rec.chainDraftId;

      if (a.action === "resolve") {
        await store.setJSON(`audit/${today}/${chain[0]}/resolve/${t}`, { action: "resolve", ref: chain[0], refs: chain, reason: a.reason, via: "outlook-category", previousStatus: rec.status, at: t });
        // Any earlier pending relabel (e.g. a failed restore at reopen) is superseded by this resolution.
        const change = { status: "resolved", previousStatus: rec.status, resolvedReason: a.reason, resolvedAt: t, resolutionHistory: history, ignoredActions: usedUp(others), relabelPending: null, relabelDraftId: undefined };
        // An unsent reply draft left over is labelled so it isn't sent by mistake (not the item you
        // categorised yourself: your category stays visible).
        if (draftId && draftId !== a.itemId) {
          change.relabelledDraft = { id: draftId, restore: draftLabel(rec) };
          try {
            const m = await graph.getMessage(draftId);
            if (m && m.isDraft && !m.deleted) { await graph.setCategory(draftId, CATEGORIES.answeredElsewhere); count("draftsRelabelled"); }
          } catch {
            summary.errors++;
            Object.assign(change, { relabelPending: CATEGORIES.answeredElsewhere, relabelDraftId: draftId }); // tried again next check
          }
        }
        const confirm = { status: "resolved", extra: `Reason: ${REASON_LABEL[a.reason]}.\nRecorded at ${new Date(t).toISOString().slice(0, 16).replace("T", " ")} (UTC).` };
        await save(k, () => ({ ...change, confirmPending: confirm }));
        count("resolved");
        if (await tell(noticeText({ ref: chain.join(" / "), ...confirm }))) await save(k, () => ({ confirmPending: undefined }));
      } else {
        const restored = OPEN.has(rec.previousStatus) ? rec.previousStatus : "draft-ready";
        await store.setJSON(`audit/${today}/${chain[0]}/reopen/${t}`, { action: "reopen", ref: chain[0], refs: chain, reason: null, via: "outlook-category", restoredStatus: restored, at: t });
        const change = { status: restored, reopenedAt: t, resolvedReason: undefined, resolutionHistory: history, ignoredActions: usedUp(others), relabelledDraft: undefined, relabelPending: null, relabelDraftId: undefined };
        // Put the reply draft's label back, so it isn't deleted as "answered".
        const rd = rec.relabelledDraft;
        if (rd) {
          try {
            const m = await graph.getMessage(rd.id);
            if (m && m.isDraft && !m.deleted) { await graph.setCategory(rd.id, rd.restore); count("draftsRestored"); }
          } catch {
            summary.errors++;
            Object.assign(change, { relabelPending: rd.restore, relabelDraftId: rd.id });
          }
        }
        const confirm = { status: "reopened", extra: `Original deadline: the end of ${deadlineDay(rec.createdIso)}.${rd ? "\nThe reply draft's label has been put back." : ""}` };
        await save(k, () => ({ ...change, confirmPending: confirm }));
        count("reopened");
        if (await tell(noticeText({ ref: chain.join(" / "), ...confirm }))) await save(k, () => ({ confirmPending: undefined }));
      }
    } catch {
      summary.errors++;
    }
  }
}
