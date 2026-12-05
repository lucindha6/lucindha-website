// Notices to you. Phase 3 design: the Stage 2 Microsoft app saves each notice as an UNADDRESSED
// draft in a "Stage 2 notices" folder in the mailbox, using the same mailbox-scoped permission it
// uses for reply drafts. (Microsoft has no supported way for an app to put an unread, non-draft
// message in the Inbox without permission to send email.) Nothing from outside can create one, so:
//
//   A genuine Stage 2 notice is never an incoming email. It sits in the "Stage 2 notices" folder,
//   has no recipient, carries the category "Stage 2 notice", and its subject starts with "[Stage 2]".
//   An email that ARRIVES claiming to be a Stage 2 notice is forged and can be deleted.
//
// Your phone and computer are alerted by the Netlify enquiry email you already receive for every
// enquiry; the notice tells you what Stage 2 did with it.
//
// Notices hold the reference, status, services ticked, flag reasons and a summary of
// communication preferences. They never hold names, email addresses, enquiry text or the
// access-needs wording, and never contain links or instructions to click anything.

export const NOTICE_CATEGORY = "Stage 2 notice";

const TITLES = {
  "draft-ready": "Template draft ready to review",
  sensitive: "Sensitive – reply personally (no draft made)",
  manual: "Manual review needed (no draft made)",
  repeat: "Repeat submission – nothing new",
  "follow-up": "Follow-up from the same person – new information",
  reminder: "No reply found after 2 working days",
  advance: "Reply due tomorrow",
  "due-today": "Reply due today (by this evening)",
  overdue: "OVERDUE: the 2-working-day reply time has passed",
  "still-overdue": "STILL OVERDUE: no reply found yet",
  summary: "Weekend summary (information only)",
  "missed-check": "A scheduled check didn't run",
  resolved: "Marked as resolved by you",
  reopened: "Reopened by you",
  failed: "Stage 2 problem – please reply from the original enquiry",
  maintenance: "Stage 2 maintenance needed",
  expiring: "Tracking ends soon: please check",
};

export function noticeText({ ref, status, kind = "", services = [], reasons = [], notes = [], prefsSummary = "", extra = "" }) {
  const subjectLine = (r) => `Your enquiry to Lucindha Lawson (ref ${r})`;
  const next = {
    "draft-ready": `Next: open Drafts and look for "(ref ${ref})". Check it, edit if needed, then send it yourself.`,
    sensitive: `Next: read the full enquiry in the Netlify notification and reply personally. Use the subject "${subjectLine(ref)}" so the daily check can see your reply.`,
    manual: `Next: read the full enquiry in the Netlify notification and reply personally. Use the subject "${subjectLine(ref)}" so the daily check can see your reply.`,
    reminder: `If you've already replied without the reference in the subject, you can ignore this. You won't get another reminder for ${ref}.`,
    advance: `This is an early reminder so you can plan. Reply with the reference in the subject and the next reminders stop. Nothing has been sent to the enquirer.`,
    "due-today": `Information only: no action is needed during working hours. Reply this evening to keep your commitment. Nothing has been sent to the enquirer.`,
    overdue: `Please reply as soon as you can, with the reference in the subject. A short apology for the delay is enough. Nothing has been sent to the enquirer.`,
    "still-overdue": `Still no reply found with this reference. If you've replied another way, you can mark it resolved with an Outlook category. At most 5 of these are sent. Nothing has been sent to the enquirer.`,
    summary: `Information only: you don't need to act on a weekend or bank holiday. This is to help you plan your next working evening. Unanswered enquiries stay on this list until a reply with their reference is found or you mark them resolved. References only; nothing has been sent to anyone.`,
    resolved: `Reminders for this enquiry have stopped. To undo this, add the category "Reopen – still needs a reply" to this notice.`,
    reopened: `Reminders resume from the original deadline. Nothing has been sent to the enquirer.`,
    failed: "Next: reply from the original Netlify notification as usual.",
  }[status];
  const lines = [
    `${TITLES[status] || status} · ${ref}`,
    "",
    kind && kind !== "accounting" ? `Type: ${{ community: "community work", media: "media request" }[kind] || kind}` : null,
    services.length ? `Services: ${services.join(", ")}` : null,
    prefsSummary || null,
    reasons.length ? `Why: ${reasons.join(", ")}` : null,
    notes.length ? `Note: ${notes.join(", ")} (handle securely)` : null,
    extra || null,
    next ? "" : null,
    next || null,
  ].filter((l) => l !== null).filter((l, i, all) => !(l === "" && (all[i - 1] === "" || i === all.length - 1)));
  return { subject: `[Stage 2] ${TITLES[status] || status} · ${ref}`, message: lines.join("\n") };
}

/** Delivers notices by saving them in the "Stage 2 notices" folder (see graph.createNotice). */
export function mailboxNotifier(graph) {
  return async (notice) => graph.createNotice(notice);
}
