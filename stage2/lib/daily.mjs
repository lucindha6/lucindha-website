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
import { holidaysOutOfDate } from "./workdays.mjs";
import { noticeText } from "./notify.mjs";
import { tidy } from "./handler.mjs";
import { CATEGORIES } from "./compose.mjs";
import { keyedHash } from "./util.mjs";
import { subjectHasRef } from "./graph.mjs";
import { stageFor, sentRecord, slotOf, weekendSummary, previousCheck, deadlineDay, ukDate, MAX_ESCALATIONS } from "./reminders.mjs";
import { actionsFrom, REASON_LABEL } from "./resolve.mjs";

export const OPEN = new Set(["draft-ready", "sensitive", "manual", "follow-up", "failed"]);
const STUCK_MS = 10 * 60 * 1000;
const CATEGORY_LOOKBACK_DAYS = 45;
const hourOf = (t) => Math.floor(t / 3600e3) * 3600e3;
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
    if (rec.relabelPending && rec.chainDraftId) {
      try {
        const m = await graph.getMessage(rec.chainDraftId);
        if (m && m.isDraft && !m.deleted) await graph.setCategory(rec.chainDraftId, rec.relabelPending);
        rec.relabelPending = null;
        await store.setJSON(k, rec);
        summary.recovered++;
      } catch { summary.errors++; }
    }
  }

  // 1b. Manual resolution: Outlook categories you applied yourself.
  if (graph.categorisedItems) await resolutions({ store, graph, recs, mine, tell, tellOnce, summary, t, today });

  // 2. Open enquiries: one scan of Sent Items for all of them.
  const open = [...recs].filter(([, r]) => r && OPEN.has(r.status) && mine(r) && !r.followedUpBy);
  const unanswered = [];
  let sent = [];
  if (open.length) {
    const since = open.map(([, r]) => r.createdIso).sort()[0];
    try {
      sent = await graph.sentSince(since);
    } catch {
      summary.errors += open.length;
      await finish(store, summary, slotNow, t, log, tell, "sent-items");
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
        await store.setJSON(k, { ...rec, status: leftover ? "answered-delete-draft" : "answered" });
        leftover ? summary.answeredDeleteDraft++ : summary.answered++;
        continue;
      }
      unanswered.push({ refs, createdIso: rec.createdIso, sent: sentRecord(rec) });
      const plan = stageFor(rec.createdIso, t, sentRecord(rec));
      if (plan) {
        const last = plan.stage === "still-overdue" && plan.record.escalations.length >= MAX_ESCALATIONS;
        const extra = [
          `Reply due by the end of ${plan.deadline} (your 2-working-day commitment).`,
          last ? `This is the last reminder for ${refs.join(" / ")}. It stays on the outstanding list and the Saturday summary until a reply with its reference is found or you mark it resolved.` : null,
          summary.resolutionCheckFailed ? "Note: Stage 2 couldn't read your Outlook categories at this check, so a resolution you've applied may not have been seen yet. Nothing has been closed." : null,
        ].filter(Boolean).join("\n");
        if (await tell(noticeText({ ref: refs.join(" / "), status: plan.stage, extra }))) {
          await store.setJSON(k, { ...rec, reminders: plan.record, reminded: true });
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
      summary.resolutionCheckFailed ? "Note: Stage 2 couldn't read your Outlook categories at this check, so this list may include something you've already resolved." : null,
    ].filter(Boolean);
    if (await tellOnce(`summary/${w.today}`, noticeText({ ref: w.today, status: "summary", extra: lines.join("\n") }))) summary.reminders++;
  }

  summary.outstanding = unanswered.length;
  await finish(store, summary, slotNow, t, log, tell);
  return summary;
}

async function finish(store, summary, slotNow, t, log, tell, stage) {
  if (slotNow) await store.setJSON(`run/${hourOf(t)}`, { at: t, errors: summary.errors, noticeFailures: summary.noticeFailures || 0, missed: summary.missedChecks || [] });
  await tidy(store, t);
  // Out-of-date bank holidays: a maintenance notice once a week (Mondays), not every day.
  if (!stage && summary.holidaysOutOfDate && new Date(t).getUTCDay() === 1) {
    await tell(noticeText({ ref: "-", status: "maintenance", extra: "The bank holiday list in Stage 2 needs updating for this year." }));
  }
  log({ fn: "stage2-daily", ...summary, ...(stage ? { stage } : {}) });
}

/**
 * Records the resolution categories you applied. Changes `recs` in place so the reminder step sees
 * the result. Never throws: any failure is counted, reported and leaves every enquiry open.
 */
async function resolutions({ store, graph, recs, mine, tell, tellOnce, summary, t, today }) {
  const stateKey = "state/category-check";
  const state = (await store.get(stateKey, { type: "json" })) || {};
  let items;
  try {
    items = await graph.categorisedItems(CATEGORY_LOOKBACK_DAYS);
  } catch {
    summary.errors++;
    summary.resolutionCheckFailed = true;
    // First failure: tell you straight away. While it lasts: at most one reminder a day.
    const notice = noticeText({ ref: "-", status: "maintenance", extra: [
      "Stage 2 couldn't read your Outlook categories at this check.",
      "What this means: any \"Resolved\" or \"Reopen\" category you've applied hasn't been seen yet. Nothing has been closed or reopened.",
      "Reminders carry on as normal, so you may get a reminder for something you've already dealt with.",
      "What to do: nothing straight away. Stage 2 tries again at every check. If this notice comes back tomorrow, please ask for the Microsoft connection to be checked.",
    ].join("\n") });
    if (!state.failing) {
      if (await tell(notice)) await store.setJSON(stateKey, { failing: true, since: t, lastNotice: today });
    } else if (state.lastNotice !== today) {
      if (await tell(notice)) await store.setJSON(stateKey, { ...state, lastNotice: today });
    }
    return;
  }
  if (state.failing) {
    const back = noticeText({ ref: "-", status: "maintenance", extra: "Stage 2 can read your Outlook categories again. Any resolution you applied while it couldn't has now been checked." });
    if (await tell(back)) await store.setJSON(stateKey, { failing: false, recoveredAt: t });
  }

  const { actions, ambiguous, nearMiss } = actionsFrom(items);
  // Current records only: a superseded record (followed up by a newer one) is reached through the
  // newer record, which holds the whole chain's references.
  const byRef = new Map();
  for (const [k, rec] of recs) {
    if (!rec || rec.followedUpBy || !mine(rec) || !rec.ref) continue;
    for (const r of rec.refs || [rec.ref]) byRef.set(r, k);
  }
  const live = (refs) => refs.some((r) => byRef.has(r));

  for (const a of ambiguous) {
    if (!live(a.refs)) { summary.ignoredNoRecord = (summary.ignoredNoRecord || 0) + 1; continue; }
    summary.ambiguousResolutions = (summary.ambiguousResolutions || 0) + 1;
    await tellOnce(`ambiguous/${a.itemId}`, noticeText({ ref: a.refs.join(" / "), status: "maintenance", extra: `An item for ${a.refs.join(" / ")} has more than one "Resolved" or "Reopen" category, so Stage 2 hasn't changed anything.\nWhat to do: leave just one of those categories on it. The enquiry stays open until then.` }));
  }
  for (const n of nearMiss) {
    if (!live(n.refs)) { summary.ignoredNoRecord = (summary.ignoredNoRecord || 0) + 1; continue; }
    summary.nearMissCategories = (summary.nearMissCategories || 0) + 1;
    await tellOnce(`nearmiss/${n.itemId}/${Buffer.from(n.category).toString("base64url")}`, noticeText({ ref: n.refs.join(" / "), status: "maintenance", extra: `The category "${n.category}" on an item for ${n.refs.join(" / ")} isn't one Stage 2 recognises, so nothing has changed.\nDid you mean "${n.meant}"? The name must match exactly, including the long dash (–).\nWhat to do: remove it and apply the category with the exact name.` }));
  }

  for (const a of actions) {
    const k = byRef.get(a.ref);
    if (!k) { summary.ignoredNoRecord = (summary.ignoredNoRecord || 0) + 1; continue; }
    const rec = recs.get(k);
    const chain = rec.refs || [rec.ref];
    if (chain.length > 1 && a.ref !== chain[0]) {
      summary.refusedOlderRef = (summary.refusedOlderRef || 0) + 1;
      await tellOnce(`older-ref/${a.itemId}/${a.ref}`, noticeText({ ref: chain.join(" / "), status: "maintenance", extra: `Not changed: ${a.ref} has a later enquiry from the same person (${chain[0]}).\nWhat to do: apply the category to the notice for ${chain[0]}. That covers the whole chain.` }));
      continue;
    }
    const history = rec.resolutionHistory || [];
    if (history.some((h) => h.itemId === a.itemId && h.action === a.action)) continue; // already recorded
    try {
      if (a.action === "resolve") {
        if (!OPEN.has(rec.status)) continue; // answered, already resolved, or not trackable: nothing to do
        const next = { ...rec, status: "resolved", previousStatus: rec.status, resolvedReason: a.reason, resolvedAt: t,
          resolutionHistory: [...history, { action: "resolve", itemId: a.itemId, reason: a.reason, at: t }] };
        await store.setJSON(k, next);
        recs.set(k, next);
        await store.setJSON(`audit/${today}/${chain[0]}/resolve/${t}`, { action: "resolve", ref: chain[0], refs: chain, reason: a.reason, via: "outlook-category", previousStatus: rec.status, at: t });
        summary.resolved = (summary.resolved || 0) + 1;
        // An unsent reply draft left over is labelled so it isn't sent by mistake.
        const draftId = rec.draftId || rec.chainDraftId;
        if (draftId && draftId !== a.itemId) {
          try {
            const m = await graph.getMessage(draftId);
            if (m && m.isDraft && !m.deleted) { await graph.setCategory(draftId, CATEGORIES.answeredElsewhere); summary.draftsRelabelled = (summary.draftsRelabelled || 0) + 1; }
          } catch { summary.errors++; }
        }
        await tell(noticeText({ ref: chain.join(" / "), status: "resolved", extra: `Reason: ${REASON_LABEL[a.reason]}.\nRecorded at ${new Date(t).toISOString().slice(0, 16).replace("T", " ")} (UTC).` }));
      } else {
        if (rec.status !== "resolved") continue; // only a resolution can be undone
        const restored = OPEN.has(rec.previousStatus) ? rec.previousStatus : "draft-ready";
        const next = { ...rec, status: restored, reopenedAt: t, resolutionHistory: [...history, { action: "reopen", itemId: a.itemId, at: t }] };
        delete next.resolvedReason;
        await store.setJSON(k, next);
        recs.set(k, next);
        await store.setJSON(`audit/${today}/${chain[0]}/reopen/${t}`, { action: "reopen", ref: chain[0], refs: chain, reason: null, via: "outlook-category", restoredStatus: restored, at: t });
        summary.reopened = (summary.reopened || 0) + 1;
        await tell(noticeText({ ref: chain.join(" / "), status: "reopened", extra: `Original deadline: the end of ${deadlineDay(rec.createdIso)}.` }));
      }
    } catch {
      summary.errors++;
    }
  }
}
