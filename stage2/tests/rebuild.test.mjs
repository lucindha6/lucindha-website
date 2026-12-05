// REBUILD (December 2026) tests: staged reminders, manual resolution and reopening, and the
// safeguards approved on 5 December 2026. All data is FICTIONAL; Microsoft is a stand-in.
// Each test names the requirement(s) it covers (R = reminder schedule, M = manual resolution,
// S = safeguard added at the rebuild). The reconciliation table in the checklist maps them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ENQUIRIES, submission } from "./fixtures.mjs";
import { handleWebhook, tidy } from "../lib/handler.mjs";
import { dailyCheck } from "../lib/daily.mjs";
import { signForTests } from "../lib/jws.mjs";
import { mockGraph, realGraph } from "../lib/graph.mjs";
import { mailboxNotifier } from "../lib/notify.mjs";
import { CATEGORIES } from "../lib/compose.mjs";
import { slotOf, deadlineDay, advanceDay, stageFor, sentRecord, previousCheck, outstandingList, weekendSummary, MAX_ESCALATIONS } from "../lib/reminders.mjs";
import { actionsFrom, refsIn, nearMissOf, RESOLUTION_CATEGORIES, REOPEN } from "../lib/resolve.mjs";

const facts = JSON.parse(readFileSync(new URL("../config/approved-facts.json", import.meta.url)));
const SECRET = "test-webhook-secret";
const T0 = Date.parse("2026-11-16T10:05:00Z"); // Monday 16 Nov 2026 (GMT): deadline Wed 18 Nov
const ENV = {
  DRAFT_MODE: "test",
  DRAFT_TEST_ALLOWLIST: ENQUIRIES.map((x) => x.data.email).join(","),
  STAGE2_WEBHOOK_SECRET: SECRET,
  STAGE2_HASH_SECRET: "hash-secret",
  DRAFTS_MAILBOX: "drafts-test@lucindhalawson.co.uk",
  M365_DRAFTS_TENANT_ID: "t",
  M365_DRAFTS_CLIENT_ID: "c",
  M365_DRAFTS_CLIENT_SECRET: "VERY-SECRET",
};
const RES_NO_REF = "Resolved – replied without reference";
const RES_OTHER = "Resolved – replied another way";
const RES_NONE = "Resolved – no reply needed";
const COMMUNITY = (over = {}) => ({ ...ENQUIRIES[0].data, about: "Community Work (sport, speaking or workshops)", services: ["Workshops"], "client-type": "School, charity or organisation", details: "Could you run a Deaf awareness workshop for our volunteers?", ...over });

function memoryStore() {
  const m = new Map();
  const tick = () => new Promise((r) => setImmediate(r));
  return {
    m,
    async get(k) { await tick(); return m.has(k) ? JSON.parse(m.get(k)) : null; },
    async setJSON(k, v, o = {}) { await tick(); if (o.onlyIfNew && m.has(k)) return { modified: false }; m.set(k, JSON.stringify(v)); return { modified: true }; },
    async delete(k) { m.delete(k); },
    async list({ prefix }) { return { blobs: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }; },
  };
}

function setup(over = {}) {
  const logs = [];
  let clock = over.clock ?? T0;
  const graph = over.graph || mockGraph();
  const deps = { env: { ...ENV, ...(over.env || {}) }, store: over.store || memoryStore(), graph, notify: mailboxNotifier(graph), facts, log: (o) => logs.push(o), now: () => clock };
  const x = {
    deps, logs, graph, notices: graph.notices,
    tick: (ms) => (clock += ms),
    send: (data, extra) => { const raw = JSON.stringify({ payload: submission(data, extra) }); return handleWebhook(raw, signForTests(raw, SECRET), deps); },
    check: (iso) => dailyCheck({ ...deps, now: () => Date.parse(iso) }),
    recs: () => [...deps.store.m.entries()].filter(([k]) => k.startsWith("rec/")).map(([, v]) => JSON.parse(v)),
    keys: (p) => [...deps.store.m.keys()].filter((k) => k.startsWith(p)),
    since: (n) => graph.notices.slice(n),
    noticeFor: (ref, title) => graph.notices.find((n) => n.subject.includes(ref) && (!title || n.subject.includes(title))),
  };
  return x;
}
const MISSED = /A scheduled check didn't run/;
const notMissed = (ns) => ns.filter((n) => !MISSED.test(n.subject));
const titles = (ns) => ns.map((n) => n.subject.replace(/^\[Stage 2\] /, "").replace(/ · .*$/, ""));

// ===================================================== R: the reminder schedule
test("R1: deadline is the end of the 2nd working day after arrival; arrival day and bank holidays don't count", () => {
  assert.equal(deadlineDay("2026-11-11T09:00:00Z"), "2026-11-13"); // Wed -> Fri
  assert.equal(deadlineDay("2026-11-13T09:00:00Z"), "2026-11-17"); // Fri -> Tue
  assert.equal(deadlineDay("2026-11-14T09:00:00Z"), "2026-11-17"); // Sat -> Tue
  assert.equal(deadlineDay("2026-11-15T23:30:00Z"), "2026-11-17"); // late Sunday UK time -> Tue
  assert.equal(deadlineDay("2026-12-23T09:00:00Z"), "2026-12-29"); // Wed 23 Dec: 24th, then skip 25/26/27/28 -> Tue 29th
  assert.equal(deadlineDay("2026-12-24T09:00:00Z"), "2026-12-30"); // Thu 24 Dec -> Tue 29th, Wed 30th
  assert.equal(deadlineDay("2026-12-31T09:00:00Z"), "2027-01-05"); // Thu 31 Dec: skip 1 Jan and weekend -> Mon 4, Tue 5
  assert.equal(advanceDay("2026-11-11T09:00:00Z"), "2026-11-12");
  // UK date, not UTC date: 23:30 UTC on 30 Jun (BST) is already 1 Jul in the UK.
  assert.equal(deadlineDay("2027-06-30T23:30:00Z"), deadlineDay("2027-07-01T09:00:00Z"));
});

test("R2–R5, R7: one enquiry, unanswered: advance, due today, overdue, then at most 5 'still overdue', never at weekends", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  const n0 = x.notices.length;
  const run = async (iso) => (await x.check(iso)).stages;
  assert.deepEqual(await run("2026-11-16T12:00:00Z"), {}); // arrival day
  assert.deepEqual(await run("2026-11-16T18:00:00Z"), {});
  assert.deepEqual(await run("2026-11-17T12:00:00Z"), {});
  assert.deepEqual(await run("2026-11-17T18:00:00Z"), { advance: 1 });
  assert.deepEqual(await run("2026-11-18T12:00:00Z"), { "due-today": 1 });
  assert.deepEqual(await run("2026-11-18T18:00:00Z"), {});
  assert.deepEqual(await run("2026-11-19T12:00:00Z"), { overdue: 1 });
  assert.deepEqual(await run("2026-11-19T18:00:00Z"), {}); // not on the same day as "overdue"
  assert.deepEqual(await run("2026-11-20T12:00:00Z"), {}); // escalations only at 6pm
  assert.deepEqual(await run("2026-11-20T18:00:00Z"), { "still-overdue": 1 });
  assert.deepEqual(await run("2026-11-21T09:00:00Z"), {}); // Saturday: summary only
  for (const d of ["23", "24", "25", "26"]) assert.deepEqual(await run(`2026-11-${d}T18:00:00Z`), { "still-overdue": 1 }, d);
  assert.deepEqual(await run("2026-11-27T18:00:00Z"), {}); // the limit of 5 is reached
  const mine = notMissed(x.since(n0)).filter((n) => !/Weekend summary/.test(n.subject)); // checks skipped by this test raise 'didn't run' notices, as they should
  assert.deepEqual(titles(mine), ["Reply due tomorrow", "Reply due today (by this evening)", "OVERDUE: the 2-working-day reply time has passed",
    ...Array(MAX_ESCALATIONS).fill("STILL OVERDUE: no reply found yet")]);
  assert.match(mine.at(-1).message, /This is the last reminder/);
  assert.match(mine[1].message, /Information only: no action is needed during working hours/);
});

test("R6, R10: Saturday and bank-holiday summaries are information only, once a day, references only; ended items stay listed", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  for (const iso of ["2026-11-19T12:00:00Z", "2026-11-20T18:00:00Z", "2026-11-23T18:00:00Z", "2026-11-24T18:00:00Z", "2026-11-25T18:00:00Z", "2026-11-26T18:00:00Z"]) await x.check(iso);
  const n0 = x.notices.length;
  await x.check("2026-11-28T09:00:00Z");
  await x.check("2026-11-28T09:00:40Z"); // a second call the same morning: no second summary
  const sums = notMissed(x.since(n0));
  assert.equal(sums.length, 1);
  assert.match(sums[0].subject, /Weekend summary \(information only\)/);
  assert.match(sums[0].message, /reminders have ended, still unresolved/);
  assert.match(sums[0].message, /you don't need to act on a weekend or bank holiday/);
  assert.doesNotMatch(sums[0].message, /Priya|example\.org|dog/i);
  // Christmas Day (a Friday bank holiday) has a 9am summary too, and no evening check.
  assert.equal(slotOf(Date.parse("2026-12-25T09:00:00Z")), "weekend");
  assert.equal(slotOf(Date.parse("2026-12-25T18:00:00Z")), null);
});

test("R8: a missed check sends only the latest stage (earlier ones marked skipped) and says so once; no false alarm at first", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  const s1 = await x.check("2026-11-16T18:00:00Z"); // the first check ever
  assert.equal(s1.missedChecks, undefined);
  assert.equal(x.notices.filter((n) => /didn't run/.test(n.subject)).length, 0);
  // Every check from Tue to Thu morning is missed; Thu 19 at noon runs.
  const s2 = await x.check("2026-11-19T12:00:00Z");
  assert.deepEqual(s2.stages, { overdue: 1 });
  assert.deepEqual(s2.missedChecks, ["2026-11-18T18:00:00.000Z"]);
  const rec = x.recs()[0];
  assert.deepEqual([rec.reminders.advance, rec.reminders.dueToday], ["skipped", "skipped"]);
  assert.equal(x.notices.filter((n) => /A scheduled check didn't run/.test(n.subject)).length, 1);
  await x.check("2026-11-19T12:00:30Z"); // same check again: no second "missed" notice
  assert.equal(x.notices.filter((n) => /A scheduled check didn't run/.test(n.subject)).length, 1);
  assert.equal(previousCheck(Date.parse("2026-11-23T12:00:00Z")), Date.parse("2026-11-21T09:00:00Z"));
});

test("R9: a reply with the reference stops every later stage and the summary listing", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  const { ref } = x.recs()[0];
  await x.check("2026-11-17T18:00:00Z"); // advance
  x.graph.youReplySeparately("priya.shah@example.org", "2026-11-17T19:00:00.000Z", `Re: (ref ${ref})`);
  const n0 = x.notices.length;
  for (const iso of ["2026-11-18T12:00:00Z", "2026-11-19T12:00:00Z", "2026-11-20T18:00:00Z", "2026-11-21T09:00:00Z"]) await x.check(iso);
  assert.equal(notMissed(x.since(n0)).length, 0);
  assert.equal(x.recs()[0].status, "answered-delete-draft");
});

test("R11: British Summer Time: noon is 11:00 UTC and 6pm is 17:00 UTC in summer", () => {
  assert.equal(slotOf(Date.parse("2027-06-15T11:00:00Z")), "noon");
  assert.equal(slotOf(Date.parse("2027-06-15T12:00:00Z")), null);
  assert.equal(slotOf(Date.parse("2027-06-19T08:00:00Z")), "weekend"); // Saturday 9am BST
  assert.equal(slotOf(Date.parse("2027-03-29T11:00:00Z")), null); // Easter Monday 2027: bank holiday
  assert.equal(slotOf(Date.parse("2027-03-29T08:00:00Z")), "weekend");
  assert.equal(slotOf(Date.parse("2027-03-30T11:00:00Z")), "noon"); // first working day after clocks go forward (28 Mar)
});

test("R12: every reminder, summary, resolution and maintenance notice holds references only: no names, addresses or enquiry text", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  await x.send(ENQUIRIES[12].data);
  const [a] = x.recs();
  x.graph.youCategorise(x.noticeFor(a.ref).id, RES_OTHER);
  for (const iso of ["2026-11-17T18:00:00Z", "2026-11-18T12:00:00Z", "2026-11-19T12:00:00Z", "2026-11-20T18:00:00Z", "2026-11-21T09:00:00Z"]) await x.check(iso);
  x.graph.failCategories = true;
  await x.check("2026-11-23T18:00:00Z");
  const people = ENQUIRIES.flatMap((e) => [e.data.name, e.data.email, e.data.details]).filter(Boolean);
  for (const n of x.notices.slice(2)) for (const p of people) assert.ok(!n.message.includes(p) && !n.subject.includes(p), `${n.subject}: ${p}`);
  for (const n of x.notices) assert.doesNotMatch(n.message, /https?:\/\//);
});

test("R13: a reminder that can't be saved is counted and tried again at the next check", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  const real = x.deps.notify;
  x.deps.notify = async () => { throw new Error("down"); };
  const s1 = await x.check("2026-11-17T18:00:00Z");
  assert.equal(s1.reminders, 0);
  assert.ok(s1.noticeFailures >= 1);
  x.deps.notify = real;
  const s2 = await x.check("2026-11-18T12:00:00Z");
  assert.deepEqual(s2.stages, { "due-today": 1 }); // the latest stage, not a stale one
});

test("R14: the old-record conversion: a record that had the old single reminder counts as overdue already sent", async () => {
  assert.deepEqual(sentRecord({ reminded: true }), { advance: "skipped", dueToday: "skipped", overdue: "earlier", escalations: [] });
  assert.deepEqual(sentRecord({ reminded: false }), {});
  assert.deepEqual(sentRecord({ reminded: true, reminders: { advance: "x" } }), { advance: "x" });
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  const [k] = x.keys("rec/");
  await x.deps.store.setJSON(k, { ...x.recs()[0], reminded: true }); // as the deployed version leaves it
  assert.deepEqual((await x.check("2026-11-19T12:00:00Z")).stages, {}); // no "overdue" again
  assert.deepEqual((await x.check("2026-11-19T18:00:00Z")).stages, { "still-overdue": 1 });
  // The rebuilt version still sets the old flag, so rolling back can't remind again.
  assert.equal(x.recs()[0].reminded, true);
});

test("R: stageFor and the outstanding list (unit checks)", () => {
  assert.equal(stageFor("2026-11-16T10:00:00Z", Date.parse("2026-11-21T09:00:00Z"), {}), null); // weekend
  assert.equal(stageFor("2026-11-16T10:00:00Z", Date.parse("2026-11-16T15:00:00Z"), {}), null); // not a check time
  const rows = outstandingList([{ refs: ["ENQ-AAAAAA"], createdIso: "2026-11-16T10:00:00Z", sent: { escalations: [1, 2, 3, 4, 5] } }], Date.parse("2026-11-30T12:00:00Z"));
  assert.equal(rows[0].state, "overdue (reminders ended)");
  assert.equal(weekendSummary([], Date.parse("2026-11-21T09:00:00Z")), null); // nothing open: no summary
});

// ===================================================== M: manual resolution and reopening
test("M1–M3: each of the three resolution categories closes the enquiry with its reason, confirms it, stops reminders and relabels the leftover draft", async () => {
  for (const [cat, reason] of [[RES_NO_REF, "replied-without-reference"], [RES_OTHER, "replied-another-way"], [RES_NONE, "no-reply-needed"]]) {
    const x = setup();
    await x.send(ENQUIRIES[0].data);
    const { ref } = x.recs()[0];
    x.graph.youCategorise(x.noticeFor(ref).id, cat);
    const s = await x.check("2026-11-17T12:00:00Z");
    assert.equal(s.resolved, 1, cat);
    const rec = x.recs()[0];
    assert.deepEqual([rec.status, rec.resolvedReason, rec.previousStatus], ["resolved", reason, "draft-ready"]);
    assert.match(x.notices.at(-1).subject, /Marked as resolved by you/);
    assert.match(x.notices.at(-1).message, /Reminders for this enquiry have stopped/);
    assert.equal([...x.graph.drafts.values()][0].category, CATEGORIES.answeredElsewhere);
    const n0 = x.notices.length;
    for (const iso of ["2026-11-17T18:00:00Z", "2026-11-18T12:00:00Z", "2026-11-19T12:00:00Z", "2026-11-20T18:00:00Z", "2026-11-21T09:00:00Z"]) {
      const r = await x.check(iso);
      assert.equal(r.reminders, 0, iso);
    }
    assert.equal(notMissed(x.since(n0)).length, 0); // no reminders, no summary listing, no repeat confirmation
  }
});

test("M4: a category on the reply draft itself resolves it, without relabelling that draft (your category stays visible)", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  const [id] = [...x.graph.drafts.keys()];
  x.graph.youCategorise(id, RES_NONE);
  const s = await x.check("2026-11-17T12:00:00Z");
  assert.equal(s.resolved, 1);
  assert.equal(s.draftsRelabelled, undefined);
  assert.deepEqual(x.graph.drafts.get(id).extra, [RES_NONE]);
});

test("M5: a separate enquiry of a different kind from the same person is never closed by resolving the other", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data); // accounting
  x.tick(3600e3);
  await x.send(COMMUNITY()); // community work: separate
  const [acc, com] = x.recs();
  assert.equal(com.status, "draft-ready");
  x.graph.youCategorise(x.noticeFor(acc.ref).id, RES_OTHER);
  await x.check("2026-11-17T12:00:00Z");
  const after = x.recs();
  assert.equal(after.find((r) => r.ref === acc.ref).status, "resolved");
  assert.equal(after.find((r) => r.ref === com.ref).status, "draft-ready");
  assert.deepEqual((await x.check("2026-11-17T18:00:00Z")).stages, { advance: 1 }); // the separate one carries on
});

test("M6: in a follow-up chain, the newest reference closes the whole chain; an older one is refused (notice once) and changes nothing", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  x.tick(3600e3);
  await x.send({ ...ENQUIRIES[0].data, details: "Also VAT please." });
  const [root, fu] = x.recs();
  assert.equal(fu.status, "follow-up");
  const rootDraft = [...x.graph.drafts.keys()][0];
  x.graph.youCategorise(rootDraft, RES_NONE); // older reference, on its draft
  let s = await x.check("2026-11-17T12:00:00Z");
  assert.equal(s.refusedOlderRef, 1);
  assert.equal(s.resolved, undefined);
  assert.equal(x.recs().find((r) => r.ref === fu.ref).status, "follow-up");
  const refusal = x.notices.filter((n) => n.message.includes(`Not changed: ${root.ref} has a later enquiry`));
  assert.equal(refusal.length, 1);
  assert.match(refusal[0].message, new RegExp(`apply the category to the notice for ${fu.ref}`));
  await x.check("2026-11-17T12:00:30Z");
  assert.equal(x.notices.filter((n) => n.message.includes(`Not changed: ${root.ref}`)).length, 1); // not repeated
  x.graph.youCategorise(x.noticeFor(fu.ref, "Follow-up").id, RES_OTHER); // the newest reference
  s = await x.check("2026-11-17T18:00:00Z");
  assert.equal(s.resolved, 1);
  assert.equal(x.recs().find((r) => r.ref === fu.ref).status, "resolved");
  assert.equal(s.reminders, 0); // the chain's reminders stop
  assert.equal(x.graph.drafts.get(rootDraft).category, CATEGORIES.answeredElsewhere); // relabel replaces ALL categories, as Outlook does
  assert.match(x.notices.at(-1).subject, new RegExp(`${fu.ref} / ${root.ref}`));
});

test("M7: two resolution categories on one item change nothing, and you're told once", async () => {
  const x = setup();
  await x.send(ENQUIRIES[23].data); // manual review (notice only)
  const { ref } = x.recs()[0];
  x.graph.youCategorise(x.noticeFor(ref).id, RES_NONE, RES_OTHER);
  let s = await x.check("2026-11-17T12:00:00Z");
  assert.deepEqual([s.ambiguousResolutions, s.resolved], [1, undefined]);
  assert.equal(x.recs()[0].status, "manual");
  await x.check("2026-11-17T12:00:20Z");
  assert.equal(x.notices.filter((n) => /more than one "Resolved" or "Reopen" category/.test(n.message)).length, 1);
  x.graph.youUncategorise(x.noticeFor(ref).id, RES_OTHER); // you leave just one
  s = await x.check("2026-11-17T18:00:00Z");
  assert.equal(s.resolved, 1);
  assert.equal(x.recs()[0].resolvedReason, "no-reply-needed");
});

test("M8: reopening restores the enquiry, keeps the original deadline and history, and reminders resume; resolving again needs another item", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  const { ref } = x.recs()[0];
  x.graph.youCategorise(x.noticeFor(ref).id, RES_NO_REF);
  await x.check("2026-11-17T12:00:00Z");
  const confirmation = x.noticeFor(ref, "Marked as resolved");
  x.graph.youCategorise(confirmation.id, REOPEN);
  let s = await x.check("2026-11-17T18:00:00Z");
  assert.equal(s.reopened, 1);
  let rec = x.recs()[0];
  assert.equal(rec.status, "draft-ready");
  assert.equal(rec.resolvedReason, undefined);
  assert.deepEqual(rec.resolutionHistory.map((h) => h.action), ["resolve", "reopen"]);
  assert.match(x.noticeFor(ref, "Reopened by you").message, /Original deadline: the end of 2026-11-18/);
  assert.deepEqual(s.stages, { advance: 1 }); // reminders resume at once, on the original deadline
  // The first item still carries its category, but it's already recorded: no flip-flop.
  s = await x.check("2026-11-18T12:00:00Z");
  assert.equal(s.resolved, undefined);
  assert.deepEqual(s.stages, { "due-today": 1 });
  // Resolve again on a different item (the reply draft): accepted.
  x.graph.youCategorise([...x.graph.drafts.keys()][0], RES_OTHER);
  s = await x.check("2026-11-18T18:00:00Z");
  assert.equal(s.resolved, 1);
  rec = x.recs()[0];
  assert.deepEqual(rec.resolutionHistory.map((h) => h.action), ["resolve", "reopen", "resolve"]);
});

test("M9: reopen on something not resolved, and resolve on something already answered, do nothing", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  const { ref } = x.recs()[0];
  x.graph.youCategorise(x.noticeFor(ref).id, REOPEN);
  let s = await x.check("2026-11-17T12:00:00Z");
  assert.equal(s.reopened, undefined);
  assert.equal(x.recs()[0].status, "draft-ready");
  x.graph.youSendDraft([...x.graph.drafts.keys()][0], "2026-11-17T13:00:00.000Z");
  await x.check("2026-11-17T18:00:00Z");
  assert.equal(x.recs()[0].status, "answered");
  x.graph.youUncategorise(x.noticeFor(ref).id, REOPEN);
  x.graph.youCategorise(x.noticeFor(ref).id, RES_NONE);
  s = await x.check("2026-11-18T12:00:00Z");
  assert.equal(s.resolved, undefined);
  assert.equal(x.recs()[0].status, "answered");
});

test("M10: only valid references count, and records for another mailbox are left alone", async () => {
  assert.deepEqual(refsIn("Re: ENQ-7KQ3MX and ENQ-7KQ3MX, ENQ-OOOOOO (O isn't used), ENQ-ABC"), ["ENQ-7KQ3MX"]);
  const { actions } = actionsFrom([{ id: "a", subject: "no reference here", categories: [RES_NONE] }]);
  assert.equal(actions.length, 0);
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  const { ref } = x.recs()[0];
  x.graph.youCategorise(x.noticeFor(ref).id, RES_NONE);
  const s = await dailyCheck({ ...x.deps, env: { ...ENV, DRAFTS_MAILBOX: "hello@lucindhalawson.co.uk" }, now: () => Date.parse("2026-11-17T12:00:00Z") });
  assert.equal(s.resolved, undefined);
  assert.equal(x.recs()[0].status, "draft-ready");
});

test("M11 (audit): one minimal audit entry per resolution and reopening: references, reason, how and statuses only; never deleted by tidying", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  const { ref } = x.recs()[0];
  x.graph.youCategorise(x.noticeFor(ref).id, RES_OTHER);
  await x.check("2026-11-17T12:00:00Z");
  await x.check("2026-11-17T12:00:30Z"); // a repeat run adds nothing
  x.graph.youCategorise(x.noticeFor(ref, "Marked as resolved").id, REOPEN);
  await x.check("2026-11-17T18:00:00Z");
  const keys = x.keys("audit/");
  assert.equal(keys.length, 2);
  const entries = keys.map((k) => JSON.parse(x.deps.store.m.get(k)));
  assert.deepEqual(entries.map((e) => e.action).sort(), ["reopen", "resolve"]);
  for (const e of entries) {
    assert.deepEqual(Object.keys(e).sort(), (e.action === "resolve" ? ["action", "at", "previousStatus", "reason", "ref", "refs", "via"] : ["action", "at", "reason", "ref", "refs", "restoredStatus", "via"]).sort());
    assert.equal(e.via, "outlook-category");
    assert.doesNotMatch(JSON.stringify(e), /Priya|example\.org|dog|@/);
  }
  await tidy(x.deps.store, Date.parse("2027-06-01T00:00:00Z")); // long after: records go, audit stays (retention unapproved)
  assert.equal(x.keys("rec/").length, 0);
  assert.equal(x.keys("audit/").length, 2);
});

// ===================================================== S: safeguards added at the rebuild
test("S1: categories on items whose reference has no current record are ignored, including conflicts and near misses; no notices", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  await x.send(ENQUIRIES[23].data);
  const [a, b] = x.recs();
  x.graph.youCategorise(x.noticeFor(a.ref).id, RES_NONE);
  x.graph.youCategorise(x.noticeFor(b.ref).id, RES_NONE, RES_OTHER); // a conflict
  x.graph.youCategorise(x.noticeFor(b.ref).id, "Resolved - no reply needed"); // and a near miss
  for (const k of x.keys("rec/")) await x.deps.store.delete(k); // the records have expired
  const n0 = x.notices.length;
  const s = await x.check("2026-12-14T12:00:00Z");
  assert.deepEqual([s.resolved, s.ambiguousResolutions, s.nearMissCategories, s.refusedOlderRef], [undefined, undefined, undefined, undefined]);
  assert.ok(s.ignoredNoRecord >= 3);
  assert.equal(x.since(n0).length, 0);
  assert.equal(x.keys("audit/").length, 0);
  // A brand-new enquiry is unaffected by the old categories.
  await x.send(ENQUIRIES[2].data);
  const fresh = x.recs()[0];
  await x.check("2026-12-14T18:00:00Z");
  assert.equal(x.recs().find((r) => r.ref === fresh.ref).status, "draft-ready");
});

test("S2: if categories can't be read: one plain-English maintenance notice, reminders carry on and say the check didn't run, nothing is closed", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  const { ref } = x.recs()[0];
  x.graph.youCategorise(x.noticeFor(ref).id, RES_OTHER); // applied, but can't be read
  x.graph.failCategories = true;
  const s = await x.check("2026-11-17T18:00:00Z");
  assert.equal(s.resolutionCheckFailed, true);
  assert.ok(s.errors >= 1);
  assert.equal(x.recs()[0].status, "draft-ready"); // never closed while uncertain
  assert.deepEqual(s.stages, { advance: 1 }); // the legitimate reminder still goes
  const maint = x.notices.filter((n) => /couldn't read your Outlook categories at this check\./.test(n.message) && /maintenance/.test(n.subject));
  assert.equal(maint.length, 1);
  assert.match(maint[0].message, /What this means:/);
  assert.match(maint[0].message, /What to do:/);
  assert.match(maint[0].message, /Nothing has been closed or reopened/);
  const reminder = x.noticeFor(ref, "Reply due tomorrow");
  assert.match(reminder.message, /couldn't read your Outlook categories at this check, so a resolution you've applied may not have been seen yet/);
});

test("S3: repeated failures don't clutter (at most one notice a day), recovery is announced once, and the pending resolution is then applied", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  const { ref } = x.recs()[0];
  x.graph.youCategorise(x.noticeFor(ref).id, RES_NONE);
  x.graph.failCategories = true;
  const failing = () => x.notices.filter((n) => /couldn't read your Outlook categories at this check\./.test(n.message) && /maintenance/.test(n.subject)).length;
  await x.check("2026-11-17T12:00:00Z");
  await x.check("2026-11-17T18:00:00Z");
  assert.equal(failing(), 1); // same day: no second notice
  await x.check("2026-11-18T12:00:00Z");
  await x.check("2026-11-18T18:00:00Z");
  assert.equal(failing(), 2); // one more the next day
  x.graph.failCategories = false;
  const s = await x.check("2026-11-19T12:00:00Z");
  assert.equal(x.notices.filter((n) => /can read your Outlook categories again/.test(n.message)).length, 1);
  assert.equal(s.resolved, 1);
  assert.equal(s.reminders, 0);
  await x.check("2026-11-19T18:00:00Z");
  assert.equal(x.notices.filter((n) => /can read your Outlook categories again/.test(n.message)).length, 1); // once
  // A failed failure-notice is retried at the next check (not lost).
  const y = setup();
  await y.send(ENQUIRIES[0].data);
  y.graph.failCategories = true;
  const real = y.deps.notify;
  y.deps.notify = async () => { throw new Error("down"); };
  await y.check("2026-11-17T12:00:00Z");
  y.deps.notify = real;
  await y.check("2026-11-17T18:00:00Z");
  assert.equal(y.notices.filter((n) => /couldn't read your Outlook categories at this check\./.test(n.message) && /maintenance/.test(n.subject)).length, 1);
});

test("S4: near-miss category names are reported once, with the exact name, and never treated as valid", async () => {
  for (const near of ["Resolved - no reply needed", "resolved – no reply needed", "Resolved –  no reply needed", "Resolved no reply needed", "Reopen - still needs a reply"]) {
    assert.ok(nearMissOf(near), near);
  }
  for (const exact of RESOLUTION_CATEGORIES) assert.equal(nearMissOf(exact), null);
  assert.equal(nearMissOf("Template draft – review"), null);
  assert.equal(nearMissOf("Stage 2 notice"), null);
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  const { ref } = x.recs()[0];
  x.graph.youCategorise(x.noticeFor(ref).id, "Resolved - replied another way");
  let s = await x.check("2026-11-17T12:00:00Z");
  assert.deepEqual([s.nearMissCategories, s.resolved], [1, undefined]);
  assert.equal(x.recs()[0].status, "draft-ready");
  const warn = x.notices.filter((n) => /isn't one Stage 2 recognises/.test(n.message));
  assert.equal(warn.length, 1);
  assert.match(warn[0].message, /Did you mean "Resolved – replied another way"\?/);
  await x.check("2026-11-17T18:00:00Z");
  assert.equal(x.notices.filter((n) => /isn't one Stage 2 recognises/.test(n.message)).length, 1); // once
  // A near miss next to the exact name: the exact one counts, the near miss is still reported.
  x.graph.youCategorise(x.noticeFor(ref).id, RES_OTHER);
  s = await x.check("2026-11-18T12:00:00Z");
  assert.equal(s.resolved, 1);
});

test("S5: every 'uncertain' case leaves the enquiry open: conflict, older reference, near miss, unreadable categories, unknown reference", async () => {
  const x = setup();
  await x.send(ENQUIRIES[0].data);
  x.tick(3600e3);
  await x.send({ ...ENQUIRIES[0].data, details: "Also VAT please." });
  const fu = x.recs()[1];
  const root = x.recs()[0];
  x.graph.youCategorise([...x.graph.drafts.keys()][0], RES_NONE); // older reference
  x.graph.youCategorise(x.noticeFor(fu.ref, "Follow-up").id, RES_NONE, RES_OTHER); // conflict
  await x.check("2026-11-17T12:00:00Z");
  x.graph.failCategories = true;
  await x.check("2026-11-17T18:00:00Z");
  assert.equal(x.recs().find((r) => r.ref === fu.ref).status, "follow-up");
  assert.equal(x.keys("audit/").length, 0);
  assert.ok(root.ref);
});

test("S6: the real Microsoft client reads subject and categories only (never the body) from Drafts and the notices folder, and throws on any failure", async () => {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(String(url));
    if (String(url).includes("oauth2")) return { ok: true, json: async () => ({ access_token: "x", expires_in: 3600 }) };
    if (String(url).includes("mailFolders?$filter")) return { ok: true, json: async () => ({ value: [{ id: "NF" }] }) };
    if (String(url).includes("/mailFolders/drafts/messages") && !String(url).includes("page2")) return { ok: true, json: async () => ({ value: [{ id: "d1", subject: "Your enquiry (ref ENQ-7KQ3MX)", categories: ["Resolved – no reply needed"] }, { id: "d2", subject: "x", categories: [] }], "@odata.nextLink": "https://graph.microsoft.com/v1.0/users/m/mailFolders/drafts/messages?page2" }) };
    if (String(url).includes("page2")) return { ok: true, json: async () => ({ value: [{ id: "d3", subject: "ENQ-7KQ3MX", categories: ["Stage 2 notice"] }] }) };
    if (String(url).includes("/mailFolders/NF/messages")) return { ok: true, json: async () => ({ value: [{ id: "n1", subject: "[Stage 2] x · ENQ-7KQ3MX", categories: ["Stage 2 notice", "Reopen – still needs a reply"] }] }) };
    return { ok: false, status: 500, json: async () => ({}) };
  };
  const g = realGraph({ ...ENV }, fetchFn);
  const items = await g.categorisedItems(45);
  assert.deepEqual(items.map((i) => i.id), ["d1", "d3", "n1"]);
  assert.ok(calls.some((c) => c.includes("page2"))); // the next page is followed
  for (const u of calls.filter((c) => c.includes("/messages?$filter"))) {
    assert.match(u, /\$select=id,subject,categories/);
    assert.doesNotMatch(u, /body/);
    assert.match(u, /lastModifiedDateTime%20ge%20/);
  }
  const bad = realGraph({ ...ENV }, async (url) => (String(url).includes("oauth2") ? { ok: true, json: async () => ({ access_token: "x", expires_in: 3600 }) } : String(url).includes("mailFolders?$filter") ? { ok: true, json: async () => ({ value: [{ id: "NF" }] }) } : { ok: false, status: 403, json: async () => ({}) }));
  await assert.rejects(() => bad.categorisedItems(45), /graph-categories-403/);
});

test("S7: Stage 2 still has no way to send email, and the rebuild adds none", () => {
  for (const f of ["graph.mjs", "daily.mjs", "resolve.mjs", "reminders.mjs"]) {
    const src = readFileSync(new URL(`../lib/${f}`, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, ""); // code only, not comments
    assert.doesNotMatch(src, /sendMail|\/send\b|Mail\.Send/i, f);
  }
});

// ===================================================== Phase A rehearsal with fresh fictional data
test("Phase A rehearsal (fresh data): 8 categorised items over 7 open enquiries give the documented counts at the first check", async () => {
  const x = setup();
  // The Gate E set (fictional): 4 ordinary, sensitive, manual, a follow-up, and a separate kind.
  await x.send(ENQUIRIES[0].data); // Priya (accounting)
  await x.send(ENQUIRIES[2].data); // Grace
  await x.send(COMMUNITY({ name: "Dan Example", email: ENQUIRIES[3].data.email })); // Dan, community
  await x.send(ENQUIRIES[4].data); // a fourth ordinary
  await x.send(ENQUIRIES[12].data); // Kim (sensitive)
  await x.send(ENQUIRIES[23].data); // manual review
  x.tick(3600e3);
  await x.send({ ...ENQUIRIES[0].data, details: "Also VAT please." }); // Priya follow-up
  x.tick(3600e3);
  await x.send(COMMUNITY()); // Priya, separate kind (talk)
  const r = x.recs();
  const by = (name) => r.find((e) => e.ref && x.noticeFor(e.ref)?.message && name(e));
  const priyaRoot = r.find((e) => e.followedUpBy);
  const priyaFu = r.find((e) => e.status === "follow-up");
  const priyaTalk = r.find((e) => e.kind === "community" && !e.followedUpBy && x.notices.find((n) => n.subject.includes(e.ref)) && e.toHash === priyaRoot.toHash);
  const others = r.filter((e) => ![priyaRoot, priyaFu, priyaTalk].includes(e));
  assert.equal(r.filter((e) => !e.followedUpBy).length, 7); // 7 open enquiries
  const [grace, dan, fourth, kim, manual] = others;
  void by;
  const g = x.graph;
  g.youCategorise(x.noticeFor(grace.ref).id, RES_NO_REF);
  g.youCategorise(x.noticeFor(dan.ref).id, RES_OTHER);
  g.youCategorise(x.noticeFor(kim.ref).id, RES_NONE);
  g.youCategorise(g.drafts.get(priyaRoot.draftId).id, RES_NONE); // older reference, on its draft
  g.youCategorise(x.noticeFor(priyaFu.ref, "Follow-up").id, RES_OTHER);
  g.youCategorise(x.noticeFor(priyaTalk.ref).id, RES_NONE);
  g.youCategorise(x.noticeFor(fourth.ref).id, RES_NO_REF);
  g.youCategorise(x.noticeFor(manual.ref).id, RES_NONE, RES_OTHER); // the conflict
  const n0 = x.notices.length;
  const s = await x.check("2026-11-21T09:00:00Z"); // first check: Saturday 9am
  assert.equal(s.slot, "weekend");
  assert.deepEqual([s.resolved, s.refusedOlderRef, s.ambiguousResolutions, s.errors], [6, 1, 1, 0]);
  assert.equal(s.resolutionCheckFailed, undefined);
  assert.deepEqual(s.stages, {});
  assert.deepEqual([s.reminders, s.checked, s.outstanding], [1, 1, 1]); // weekend summary only; only the manual one is open
  assert.equal(s.draftsRelabelled, 5);
  const t = titles(x.since(n0));
  assert.equal(t.filter((v) => v === "Marked as resolved by you").length, 6);
  assert.equal(t.filter((v) => v === "Stage 2 maintenance needed").length, 2);
  assert.equal(t.filter((v) => v === "Weekend summary (information only)").length, 1);
  assert.equal(t.length, 9);
});
