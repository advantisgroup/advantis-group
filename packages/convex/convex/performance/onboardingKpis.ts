/**
 * Onboarding tab of the Performance dashboard: for a dashboard linked to
 * the Onboarding-Cockpit (`companies.onboardingCockpit`), each team
 * member's contacts, reachability, milestones and closed cases from the
 * cockpit log, next to their Genesys call figures — month to date with VM
 * and VJ to the same workday, plus the last months' trend.
 *
 * The link ("Schnittstelle") works through the intranet account: a cockpit
 * entry's `byUserId` is the `userId` of the person's row on the dashboard.
 */
import { ConvexError, v } from "convex/values";

import { internal } from "../_generated/api";

import { type Doc, type Id } from "../_generated/dataModel";
import { type MutationCtx } from "../_generated/server";
import { internalMutation, userQuery } from "../functions";
import { berlinDate, berlinInstant } from "../time/lib/berlin";
import { loadViewer, requireTeamView, requireViewableEmployee } from "./lib/access";
import { monthBounds, monthCompleted, shiftYm, type Snapshot, sumTeam } from "./lib/kpi";
import { DEFAULT_STATUS_CONFIG, LEGACY_OUTCOME_LABELS, withBuiltins } from "./lib/onboarding";
import { ymOf } from "./lib/onboardingMirror";
import {
  CALL_KEYS,
  COCKPIT_KEYS,
  type CockpitEvent,
  cockpitCounts,
  contactDays,
  isCounted,
  onboardingValues,
  sumCockpit,
} from "./lib/onboardingKpis";
import {
  type Ctx,
  type Cutoff,
  loadRoster,
  monthRows,
  newQueryCache,
  type QueryCache,
  summarizeMonth,
  teamTotals,
} from "./lib/reports";
import { parseISODate, todayBerlin, toISODate, workdaysBetween } from "./lib/workdays";
import { cutoffFor, currentYm } from "./queries";

const YM = /^\d{4}-\d{2}$/;
const TREND_MONTHS = 6;

export async function requireCockpitDashboard(
  ctx: Ctx,
  companyId: Id<"companies">,
): Promise<Doc<"companies">> {
  const company = await ctx.db.get(companyId);
  if (!company?.onboardingCockpit) {
    throw new ConvexError({
      code: "validation",
      message: "Dieses Dashboard ist nicht mit dem Onboarding-Cockpit verknüpft.",
    });
  }
  return company;
}

/** Kind of a situation's top entry by its label (entries logged before the
 * kind was stored carry only the label, "erreicht – alles ok › …"). */
export async function outcomeKindsByLabel(ctx: Ctx): Promise<Map<string, string>> {
  const row = await ctx.db.query("onboardingStatusConfig").first();
  const config = withBuiltins({ outcomes: row?.outcomes ?? DEFAULT_STATUS_CONFIG.outcomes });
  return new Map<string, string>([
    ...Object.entries(LEGACY_OUTCOME_LABELS),
    ...config.outcomes.map((o) => [o.label, o.kind ?? "other"] as const),
  ]);
}

/** Cockpit log entries of the days `from`–`to` (Berlin). */
export async function cockpitEvents(ctx: Ctx, from: string, to: string): Promise<CockpitEvent[]> {
  const kinds = await outcomeKindsByLabel(ctx);
  const rows = await ctx.db
    .query("onboardingContacts")
    .withIndex("by_at", (q) =>
      q.gte("at", berlinInstant(from)).lt("at", berlinInstant(to) + 26 * 3_600_000),
    )
    .collect();
  return rows
    .map((r) => ({
      caseId: r.caseId,
      kind: r.kind,
      fromValue: r.fromValue,
      toValue: r.toValue,
      outcomeKind:
        r.kind === "outcome"
          ? (r.outcomeKind ?? kinds.get((r.toValue ?? "").split(" › ")[0]) ?? "other")
          : undefined,
      byUserId: r.byUserId,
      day: berlinDate(r.at),
    }))
    .filter((e) => e.day >= from && e.day <= to);
}

function nextIso(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Like `cockpitEvents`, but past days come from the stored day summaries
 * (`onboardingEventDays`); only today and days without a summary are read
 * from the log itself. Same events as far as the figures go.
 */
export async function cockpitEventsStored(
  ctx: Ctx,
  from: string,
  to: string,
): Promise<CockpitEvent[]> {
  const today = toISODate(todayBerlin());
  const last = to < today ? to : today;
  if (from > last) return [];
  const docs = await ctx.db
    .query("onboardingEventDays")
    .withIndex("by_day", (q) => q.gte("day", from).lte("day", last))
    .collect();
  const out: CockpitEvent[] = [];
  const built = new Set<string>();
  for (const d of docs) {
    if (d.day >= today) continue;
    built.add(d.day);
    for (const e of d.events) {
      out.push({
        caseId: d.cases[e.c],
        byUserId: d.users[e.u],
        kind: e.k,
        fromValue: e.f,
        toValue: e.t,
        outcomeKind: e.o,
        day: d.day,
      });
    }
  }
  const raw: string[] = [];
  for (let d = from; d <= last; d = nextIso(d)) if (!built.has(d)) raw.push(d);
  if (raw.length) {
    const want = new Set(raw);
    const events = await cockpitEvents(ctx, raw[0], raw[raw.length - 1]);
    for (const e of events) if (want.has(e.day)) out.push(e);
  }
  return out;
}

/** Stores the day summary of one past Berlin day (replaces an older one). */
async function buildDay(ctx: MutationCtx, day: string): Promise<number> {
  const events = (await cockpitEvents(ctx, day, day)).filter(isCounted);
  const users: string[] = [];
  const cases: string[] = [];
  const idx = (list: string[], id: string) => {
    let i = list.indexOf(id);
    if (i < 0) i = list.push(id) - 1;
    return i;
  };
  const row = {
    day,
    builtAt: Date.now(),
    events: events.map((e) => ({
      u: idx(users, e.byUserId),
      c: idx(cases, e.caseId),
      k: e.kind,
      // Outcomes need only the channel when it's e-mail; milestones and
      // closing need their values.
      f: e.kind === "outcome" ? (e.fromValue === "email" ? "email" : undefined) : e.fromValue,
      t: e.kind === "outcome" ? undefined : e.toValue,
      o: e.outcomeKind,
    })),
    users,
    cases,
  };
  const old = await ctx.db
    .query("onboardingEventDays")
    .withIndex("by_day", (q) => q.eq("day", day))
    .collect();
  for (const o of old) await ctx.db.delete(o._id);
  await ctx.db.insert("onboardingEventDays", row);
  return events.length;
}

const BUILD_DAYS_PER_RUN = 5;

/**
 * Builds the day summaries. Without `from`: the last three days before today
 * (nightly cron; also picks up late entries). With `from`: every day from
 * there to yesterday, a few per run (first fill / repair):
 *   npx convex run --prod performance/onboardingKpis:buildEventDays '{\"from\":\"2026-10-01\"}'
 */
export const buildEventDays = internalMutation({
  args: { from: v.optional(v.string()) },
  handler: async (ctx, { from }) => {
    const today = toISODate(todayBerlin());
    let start = from;
    if (!start) {
      const d = parseISODate(today);
      d.setUTCDate(d.getUTCDate() - 3);
      start = toISODate(d);
    }
    let day = start;
    let n = 0;
    while (day < today && n < BUILD_DAYS_PER_RUN) {
      await buildDay(ctx, day);
      day = nextIso(day);
      n++;
    }
    if (day < today) {
      await ctx.scheduler.runAfter(0, internal.performance.onboardingKpis.buildEventDays, {
        from: day,
      });
    }
  },
});

/**
 * Cockpit events loaded once per calendar month and request. A dashboard
 * query asks for the same month several times (current period, chart, trend,
 * VM inside the trend); every read counts toward Convex's per-function limit
 * of 32,000 documents, so each month is read from the database only once and
 * the periods are cut from it in memory.
 */
export function cockpitEventsLoader(ctx: Ctx) {
  const byMonth = new Map<string, Promise<CockpitEvent[]>>();
  const month = (ym: string) => {
    let hit = byMonth.get(ym);
    if (!hit) {
      const { start, end } = monthBounds(ym);
      hit = cockpitEventsStored(ctx, start, end);
      byMonth.set(ym, hit);
    }
    return hit;
  };
  return async (from: string, to: string): Promise<CockpitEvent[]> => {
    const yms: string[] = [];
    for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = shiftYm(m, 1)) yms.push(m);
    const all = await Promise.all(yms.map(month));
    return all.flat().filter((e) => e.day >= from && e.day <= to);
  };
}

/** Data basis: every action of the month, or only those on customers won
 * (Close Won) in that same month. */
export const basisArg = v.optional(v.union(v.literal("all"), v.literal("won")));

/** Close Won month of every case (`null` = no close date). */
export async function closeMonths(ctx: Ctx): Promise<Map<string, string | null>> {
  const cases = await ctx.db.query("onboardingCases").collect();
  return new Map(cases.map((c) => [c._id as string, ymOf(c.closeDate)]));
}

/** Keeps only events on customers won in `ym` when the basis is "won". */
function forBasis(
  events: CockpitEvent[],
  ym: string,
  months: Map<string, string | null> | null,
): CockpitEvent[] {
  return months ? events.filter((e) => months.get(e.caseId) === ym) : events;
}

/** First day with any cockpit entry — earlier periods have no cockpit data
 * (shown as "–", not 0). */
export async function cockpitSince(ctx: Ctx): Promise<string | null> {
  const first = await ctx.db.query("onboardingContacts").withIndex("by_at").first();
  return first ? berlinDate(first.at) : null;
}

interface Period {
  ym: string;
  from: string;
  to: string;
  callsCutoff: Cutoff | undefined;
}

/** The month itself (up to today while it runs) and VM/VJ cut at the same
 * workday — the same rule as the rest of the dashboard. */
async function periods(
  ctx: Ctx,
  companyId: Id<"companies">,
  ym: string,
  cache: QueryCache,
): Promise<{ cur: Period; vm: Period; vj: Period }> {
  const today = toISODate(todayBerlin());
  const { start, end } = monthBounds(ym);
  const cur: Period = { ym, from: start, to: end < today ? end : today, callsCutoff: undefined };
  const team = await teamTotals(ctx, companyId, ym, cache);
  const asOf = { sales: cur.to, calls: team.asOf.calls ?? cur.to };
  const ref = (refYm: string): Period => {
    const bounds = monthBounds(refYm);
    const cutoff = monthCompleted(ym) ? undefined : cutoffFor(ym, refYm, asOf);
    return {
      ym: refYm,
      from: bounds.start,
      to: cutoff?.sales ?? bounds.end,
      callsCutoff: cutoff,
    };
  };
  return { cur, vm: ref(shiftYm(ym, -1)), vj: ref(shiftYm(ym, -12)) };
}

/**
 * A person's Genesys figures for a period. The call report lands in every
 * dashboard whose roster had the agent at upload time, so a person who
 * joined this dashboard later has their calls on another one (e.g. Sales):
 * the same intranet account's row there is used then.
 */
async function personCalls(
  ctx: Ctx,
  companyId: Id<"companies">,
  person: { employeeId: Id<"performanceEmployees">; name: string; userId: string | null },
  period: Period,
  cache: QueryCache,
): Promise<Snapshot | undefined> {
  const rows: { employeeId: Id<"performanceEmployees">; companyId: Id<"companies"> }[] = [
    { employeeId: person.employeeId, companyId },
  ];
  const add = (e: Doc<"performanceEmployees">) => {
    if (e.companyId && !rows.some((r) => r.employeeId === e._id)) {
      rows.push({ employeeId: e._id, companyId: e.companyId });
    }
  };
  if (person.userId) {
    const others = await ctx.db
      .query("performanceEmployees")
      .withIndex("by_userId", (q) => q.eq("userId", person.userId as Id<"users">))
      .collect();
    others.forEach(add);
  }
  // The same name on another dashboard, not (yet) linked to an account.
  for (const c of await ctx.db.query("companies").collect()) {
    if (c._id === companyId) continue;
    const same = await ctx.db
      .query("performanceEmployees")
      .withIndex("by_company_name", (q) => q.eq("companyId", c._id).eq("name", person.name))
      .collect();
    same.filter((e) => !e.userId || e.userId === person.userId).forEach(add);
  }
  // Just this one row of the other dashboard — that dashboard's roster may
  // leave it out (e.g. "team only" without a linked account there).
  for (const r of rows) {
    const monthly = await monthRows(ctx, r.companyId, period.ym, cache);
    const summary = summarizeMonth(monthly, new Map([[r.employeeId, person.name]]), period.ym, {
      cutoff: period.callsCutoff,
    });
    const snap = summary.snaps.find((s) => s.employeeId === r.employeeId);
    if (snap?.callsToday !== undefined) return snap;
  }
  return undefined;
}

/** The dashboard's people with their intranet account. */
async function people(
  ctx: Ctx,
  companyId: Id<"companies">,
  cache: QueryCache,
): Promise<{ employeeId: Id<"performanceEmployees">; name: string; userId: string | null }[]> {
  const roster = await loadRoster(ctx, companyId, cache);
  const out = [];
  for (const [id, name] of roster.names) {
    const e = await ctx.db.get(id);
    out.push({ employeeId: id, name, userId: e?.userId ?? null });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, "de"));
}

export const team = userQuery({
  args: {
    companyId: v.optional(v.id("companies")),
    ym: v.optional(v.string()),
    basis: basisArg,
  },
  handler: async (ctx, { companyId: companyIdArg, ym: ymArg, basis }) => {
    const viewer = await loadViewer(ctx, ctx.caller);
    const companyId = requireTeamView(viewer, companyIdArg);
    await requireCockpitDashboard(ctx, companyId);
    const ym = ymArg && YM.test(ymArg) ? ymArg : currentYm();
    const cache = newQueryCache();
    const eventsIn = cockpitEventsLoader(ctx);
    const p = await periods(ctx, companyId, ym, cache);
    const persons = await people(ctx, companyId, cache);
    const since = await cockpitSince(ctx);
    const months = basis === "won" ? await closeMonths(ctx) : null;

    const valuesFor = async (period: Period) => {
      const events = forBasis(await eventsIn(period.from, period.to), period.ym, months);
      const counts = cockpitCounts(events, period.from, period.to);
      const has = since !== null && since <= period.to;
      const calls = await Promise.all(
        persons.map((pp) => personCalls(ctx, companyId, pp, period, cache)),
      );
      const rows = persons.map((pp, i) => ({
        employeeId: pp.employeeId,
        values: onboardingValues(pp.userId ? counts.get(pp.userId) : undefined, has, calls[i]),
      }));
      const mine = persons.flatMap((pp) =>
        pp.userId && counts.has(pp.userId) ? [counts.get(pp.userId)!] : [],
      );
      const withCalls = calls.filter((c): c is Snapshot => c !== undefined);
      const total = onboardingValues(
        sumCockpit(mine),
        has,
        withCalls.length ? sumTeam(withCalls) : undefined,
      );
      return { rows, total };
    };

    const [cur, vm, vj] = await Promise.all([valuesFor(p.cur), valuesFor(p.vm), valuesFor(p.vj)]);

    // The month day by day (chart) and its workdays (per-day rates, forecast).
    const team = new Set(persons.flatMap((pp) => (pp.userId ? [pp.userId] : [])));
    const bounds = monthBounds(ym);
    const days = contactDays(
      forBasis(await eventsIn(p.cur.from, p.cur.to), ym, months),
      p.cur.from,
      p.cur.to,
      team,
    );
    const workdays = {
      elapsed: workdaysBetween(parseISODate(p.cur.from), parseISODate(p.cur.to)),
      total: workdaysBetween(parseISODate(bounds.start), parseISODate(bounds.end)),
    };

    // Trend: whole months before, the running one to date.
    const trend = [];
    for (let i = TREND_MONTHS - 1; i >= 0; i--) {
      const m = shiftYm(ym, -i);
      const { start, end } = monthBounds(m);
      const today = toISODate(todayBerlin());
      const t = await valuesFor({
        ym: m,
        from: start,
        to: end < today ? end : today,
        callsCutoff: undefined,
      });
      trend.push({ ym: m, values: t.total });
    }

    return {
      ym,
      basis: basis ?? "all",
      monthDone: monthCompleted(ym),
      cockpitSince: since,
      period: { from: p.cur.from, to: p.cur.to, vmTo: p.vm.to, vjTo: p.vj.to },
      cockpitKeys: COCKPIT_KEYS,
      callKeys: CALL_KEYS,
      rows: persons.map((pp, i) => ({
        employeeId: pp.employeeId,
        name: pp.name,
        linked: pp.userId !== null,
        cur: cur.rows[i].values,
        vm: vm.rows[i].values,
        vj: vj.rows[i].values,
      })),
      total: { cur: cur.total, vm: vm.total, vj: vj.total },
      days,
      workdays,
      trend,
    };
  },
});

/** One person's onboarding figures (their own page, or a lead's view). */
export const employee = userQuery({
  args: { employeeId: v.id("performanceEmployees"), ym: v.optional(v.string()), basis: basisArg },
  handler: async (ctx, { employeeId, ym: ymArg, basis }) => {
    const viewer = await loadViewer(ctx, ctx.caller);
    const { employee, companyId } = await requireViewableEmployee(ctx, viewer, employeeId);
    await requireCockpitDashboard(ctx, companyId);
    const ym = ymArg && YM.test(ymArg) ? ymArg : currentYm();
    const cache = newQueryCache();
    const eventsIn = cockpitEventsLoader(ctx);
    const p = await periods(ctx, companyId, ym, cache);
    const since = await cockpitSince(ctx);
    const userId = employee.userId ?? null;
    const months = basis === "won" ? await closeMonths(ctx) : null;

    const valuesFor = async (period: Period) => {
      const events = forBasis(await eventsIn(period.from, period.to), period.ym, months);
      const counts = cockpitCounts(events, period.from, period.to);
      const own = await personCalls(
        ctx,
        companyId,
        { employeeId, name: employee.name, userId },
        period,
        cache,
      );
      return onboardingValues(
        userId ? counts.get(userId) : undefined,
        since !== null && since <= period.to,
        own,
      );
    };
    const [cur, vm, vj] = await Promise.all([valuesFor(p.cur), valuesFor(p.vm), valuesFor(p.vj)]);
    return {
      ym,
      name: employee.name,
      linked: userId !== null,
      cockpitSince: since,
      period: { from: p.cur.from, to: p.cur.to, vmTo: p.vm.to, vjTo: p.vj.to },
      cockpitKeys: COCKPIT_KEYS,
      callKeys: CALL_KEYS,
      cur,
      vm,
      vj,
    };
  },
});
