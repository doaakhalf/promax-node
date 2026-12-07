// MCP server over stdio: one tool per step of the cycle, against the isolated demo only.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as flow from "./flow.mjs";
import * as stack from "./stack.mjs";

console.log = console.error; // stdout belongs to the MCP protocol

const server = new McpServer({ name: "promax-demo", version: "1.0.0" });
const athlete = z.enum(["A", "B", "C", "D", "E"]).describe("Demo athlete");
const week = z.number().int().min(1).max(48);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const tool = (name, description, shape, handler) =>
  server.registerTool(name, { description, inputSchema: shape }, async (args) => {
    try {
      const result = await handler(args);
      const payload = { demoDate: new Date().toISOString().slice(0, 10), result };
      return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error.message }] };
    }
  });

tool("demo_reset", "Wipe the ISOLATED demo and start fresh on 2027-01-01 with 1 admin, 1 coach and athletes A-E. Never touches real data.", {}, async () => {
  const status = await stack.reset();
  const { coach, athletes } = flow.state();
  return { ...status, coach, athletes };
});
tool("demo_status", "Is the demo running, and what is the current demo date.", {}, () => stack.status());
tool("demo_start", "Start the demo again, keeping its data.", {}, () => stack.start());
tool("demo_stop", "Stop the demo database and API.", {}, () => stack.stop());
tool("advance_time", "Move the demo clock forward N days and run the daily subscription-expiry cron once.", { days: z.number().int().min(1).max(400) }, ({ days }) => stack.advanceDays(days));

tool("athlete_subscribe", "Athlete subscribes to the demo coach.", { athlete, plan: z.enum(["weekly", "monthly", "quarterly", "semiannual", "annual"]).default("monthly") }, (a) => flow.subscribe(a.athlete, a.plan));
tool("admin_confirm_payment", "Admin approves or rejects the athlete's subscription payment.", { athlete, status: z.enum(["active", "rejected"]).default("active") }, (a) => flow.confirmPayment(a.athlete, a.status));

tool("coach_create_workout", "Coach creates a workout; later assignments use it.", { name: z.string().default("Demo leg day") }, (a) => flow.createWorkout(a.name));
tool("coach_view_calendar", "Athlete calendar: weeks, which are open, and each training day's state.", { athlete }, (a) => flow.calendarSummary(a.athlete));
tool("coach_assign_workout", "Assign the workout to a week (all its days unless `days` is given). Only open weeks accept it.", { athlete, week, days: z.array(z.number().int().min(1).max(7)).optional() }, (a) => flow.assign(a.athlete, a.week, a.days));
tool("athlete_complete_workout", "Athlete marks an assigned day as completed.", { athlete, week, day: z.number().int().min(1).max(7) }, (a) => flow.completeWorkout(a.athlete, a.week, a.day));
tool("coach_follow_up", "Coach sends a chat message on the current demo date (counts as one follow-up day).", { athlete, text: z.string().optional() }, (a) => flow.followUp(a.athlete, a.text));

tool("coach_earnings", "What the coach sees: earnings dashboard and next payout details.", {}, () => flow.coachEarnings());
tool("admin_upcoming_payouts", "Live preview of the next transfer.", {}, () => flow.upcomingPayouts());
tool("admin_generate_payouts", "Generate payout drafts for a transfer date (must be a 1st or 16th). Defaults to the next one.", { scheduledDate: date.optional() }, (a) => flow.generatePayouts(a.scheduledDate));
tool("admin_list_payouts", "List generated payouts.", {}, () => flow.listPayouts());
tool("admin_payout_details", "Per-week breakdown of one payout.", { payoutId: z.string() }, async (a) => {
  const payout = await flow.payoutDetails(a.payoutId);
  return { status: payout.status, amount: payout.amount, weeks: flow.lineItemRows(payout.lineItems) };
});
tool("admin_mark_paid", "Mark a payout as paid.", { payoutId: z.string(), paymentReference: z.string().default("DEMO-REF") }, async (a) => {
  const payout = await flow.markPaid(a.payoutId, a.paymentReference);
  return { payoutId: payout._id, status: payout.status, amount: payout.amount, paidAt: payout.paidAt };
});
tool("admin_withheld", "Money not paid to the coach for finished weeks, with the reason.", {}, () => flow.withheld());

await server.connect(new StdioServerTransport());
