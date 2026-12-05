// Manual resolution (REBUILT December 2026 from the design approved in principle on 11 November
// 2026; fictional-data development only).
//
// Some enquiries are dealt with in a way the daily check can't see: you replied without the
// reference in the subject, you answered by phone, video, WhatsApp, letter or in person, or the
// enquiry was withdrawn or needs no reply. To close it, apply ONE Outlook category to any Stage 2
// notice or reply draft whose subject carries the enquiry's reference (ENQ-XXXXXX):
//
//   "Resolved – replied without reference"
//   "Resolved – replied another way"      (phone, video, WhatsApp, letter, in person)
//   "Resolved – no reply needed"          (withdrawn, duplicate, spam, no longer needed)
//   "Reopen – still needs a reply"        (undo a resolution applied by mistake)
//
// Only these exact names count. A name that is nearly right (a short hyphen instead of the long
// dash, different capitals or spacing) is reported back to you and never treated as valid.
// Nothing is ever closed when it's uncertain: two categories on one item, an older reference in a
// chain, a reference with no current record, or a failure to read categories all leave the
// enquiry exactly as it was.
import { REF_PATTERN } from "./ids.mjs";

export const RESOLVE = {
  "Resolved – replied without reference": "replied-without-reference",
  "Resolved – replied another way": "replied-another-way",
  "Resolved – no reply needed": "no-reply-needed",
};
export const REOPEN = "Reopen – still needs a reply";
export const RESOLUTION_CATEGORIES = [...Object.keys(RESOLVE), REOPEN];
export const REASON_LABEL = {
  "replied-without-reference": "you replied without the reference",
  "replied-another-way": "you replied another way (phone, video, WhatsApp, letter or in person)",
  "no-reply-needed": "no reply needed (withdrawn, duplicate or no longer needed)",
};

const REF_IN = /ENQ-[A-HJKMNP-Z2-9]{6}/g;

/** References named in a subject (only valid Stage 2 references). */
export function refsIn(subject) {
  return [...new Set(String(subject || "").match(REF_IN) || [])].filter((r) => REF_PATTERN.test(r));
}

// Letters only, lower case: "Resolved - Replied  another way" and "Resolved – replied another way"
// share this key, so a near miss can be recognised (and reported), but never accepted.
const looseKey = (s) => String(s || "").toLowerCase().replace(/[^a-z]/g, "");
const LOOSE = new Map(RESOLUTION_CATEGORIES.map((c) => [looseKey(c), c]));

/** The exact category a near-miss name was probably meant to be, or null. Exact names return null. */
export function nearMissOf(category) {
  if (RESOLUTION_CATEGORIES.includes(category)) return null;
  return LOOSE.get(looseKey(category)) || null;
}

/**
 * Turns categorised items into actions: ONE action per item, naming every reference on it.
 * items = [{ id, subject, categories: [..] }].
 * - An item carrying more than one resolution category is ambiguous and is reported, not applied.
 *   A nearly-right name counts here when it points to a DIFFERENT category from the exact one
 *   (e.g. "Resolved – no reply needed" with "Reopen - still needs a reply"): that's uncertain.
 * - A near-miss name is always reported (with the exact name it should be), never applied.
 * Items whose subject carries no valid reference are ignored entirely.
 */
export function actionsFrom(items) {
  const actions = [];
  const ambiguous = [];
  const nearMiss = [];
  for (const it of items || []) {
    const refs = refsIn(it.subject);
    if (!refs.length) continue;
    const meantByNearMiss = new Set();
    for (const c of it.categories || []) {
      const meant = nearMissOf(c);
      if (meant) { nearMiss.push({ refs, itemId: it.id, category: c, meant }); meantByNearMiss.add(meant); }
    }
    const cats = [...new Set((it.categories || []).filter((c) => RESOLUTION_CATEGORIES.includes(c)))];
    if (!cats.length) continue;
    const intended = new Set([...cats, ...meantByNearMiss]);
    if (intended.size > 1) { ambiguous.push({ refs, itemId: it.id, withNearMiss: cats.length === 1 }); continue; }
    const c = cats[0];
    actions.push({ refs, itemId: it.id, action: c === REOPEN ? "reopen" : "resolve", reason: RESOLVE[c] || null });
  }
  return { actions, ambiguous, nearMiss };
}
