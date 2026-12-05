// 12 noon and 6pm UK on working days, 9am on Saturdays and weekday bank holidays. Netlify schedules
// are in UTC, so it's scheduled at each hour that can be one of those in UK time (summer or
// winter), and only a run that falls on a check time continues (see slotOf).
import { getStore } from "@netlify/blobs";
import { dailyCheck } from "../../lib/daily.mjs";
import { realGraph } from "../../lib/graph.mjs";
import { mailboxNotifier } from "../../lib/notify.mjs";
import { configMissing } from "../../lib/handler.mjs";
import { slotOf } from "../../lib/reminders.mjs";

export default async () => {
  if (!slotOf(Date.now())) return new Response("not a check time in the UK");
  const env = process.env;
  const mode = String(env.DRAFT_MODE || "off").toLowerCase();
  if (mode !== "test" && mode !== "live") return new Response("disabled");
  if (configMissing(env).length) return new Response("not configured");
  try {
    const graph = realGraph(env);
    await dailyCheck({
      env,
      store: getStore({ name: "stage2", consistency: "strong", region: "eu-central-1" }),
      graph,
      notify: mailboxNotifier(graph),
      log: (o) => console.log(JSON.stringify(o)),
    });
  } catch {
    console.log(JSON.stringify({ fn: "stage2-daily", result: "error" }));
  }
  return new Response("ok");
};

export const config = { schedule: "0 8,9,11,12,17,18 * * 1-6" };
