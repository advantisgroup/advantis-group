/**
 * Onboarding-Cockpit (/onboarding-cockpit, its own sidebar entry next to
 * Performance; data lives beside Performance's): the onboarding team works through
 * UTA new customers from the Salesforce report — prio first, follow-ups,
 * a contact log per customer. Pure helpers in `lib/onboarding.ts`.
 *
 * Access (decisions 10/2026): admins (incl. the team lead Chrisi) see and
 * distribute all cases and import reports; everyone else sees only the
 * cases assigned to them. Until the Convex env `ONBOARDING_MODE` is `live`
 * the cockpit is admins-only.
 *
 * Each case has three onboarding steps (cards ordered, first fuelling,
 * two-month check); its stage follows from how many are done.
 *
 * The intranet owns steps, assignee, prio and follow-up — a re-import
 * refreshes only the report columns, and customers that drop out of the
 * report stay (flagged `inReport: false`) until an admin archives them.
 */
import { ConvexError, type ObjectType, v } from "convex/values";

import { internal } from "../_generated/api";
import { type Doc, type Id } from "../_generated/dataModel";
import { type MutationCtx, type QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery, userMutation, userQuery } from "../functions";
import { type Caller } from "../lib/caller";
import { displayName } from "../lib/users";
import { onboardingOutcomeValidator } from "../tables/performance";
import { syncTeamRoster } from "./lib/roster";
import {
  activeChildren,
  berlinDay,
  deputyActive,
  CLOSING_KINDS,
  customerKey,
  DEFAULT_STATUS_CONFIG,
  isClosedStatus,
  isContactAttempt,
  inPrePool,
  isItPath,
  isQuarterHour,
  MAX_REPORT_FIELDS,
  type Milestone,
  MILESTONES,
  milestonesForStatus,
  milestonesOf,
  streakFromLog,
  pathLabel,
  prePoolRelease,
  phaseFor,
  resolvePath,
  setMilestone,
  type StatusConfig,
  statusFromReport,
  validateStatusConfig,
  withBuiltins,
  LEGACY_OUTCOME_LABELS,
} from "./lib/onboarding";

type Ctx = QueryCtx | MutationCtx;

const forbidden = (message = "Kein Zugriff auf das Onboarding-Cockpit.") =>
  new ConvexError({ code: "forbidden", message });
const notFound = () => new ConvexError({ code: "not_found", message: "Fall nicht gefunden." });
const invalid = (message: string) => new ConvexError({ code: "validation", message });

/** Rollout switch, like `PERFORMANCE_MODE`: set `ONBOARDING_MODE=live` in
 * the Convex dashboard to open the cockpit to the team (no deploy needed). */
export function onboardingIsLive(): boolean {
  return process.env.ONBOARDING_MODE === "live";
}

interface CockpitAccess {
  /** Sees all cases, distributes, imports, archives: admins and the team
   * leads named in the cockpit's team setup. */
  canManage: boolean;
  /** Intranet admin: also team setup and the "view as" preview. */
  isAdmin: boolean;
  userId: Id<"users">;
  name: string;
  /** Holiday cover running today: the people whose cases the caller works
   * next to her own (owner → name). */
  covers: Map<Id<"users">, string>;
}

async function loadSettings(ctx: Ctx): Promise<Doc<"onboardingSettings"> | null> {
  return await ctx.db.query("onboardingSettings").first();
}

/**
 * Who may do what. Admins always; team leads (team setup) manage like an
 * admin, also before the go-live so they can distribute first; everyone
 * else sees their own cases once `ONBOARDING_MODE=live`.
 */
async function cockpitAccess(ctx: Ctx & { caller: Caller }): Promise<CockpitAccess | null> {
  const caller = ctx.caller;
  const base = {
    userId: caller.user._id,
    name: displayName(caller.user),
    covers: await coversOf(ctx, caller.user._id),
  };
  if (caller.isAdmin) return { canManage: true, isAdmin: true, ...base };
  const settings = await loadSettings(ctx);
  if (settings?.leadUserIds.includes(caller.user._id)) {
    return { canManage: true, isAdmin: false, ...base };
  }
  // Released (29.10.2026): only the onboarding team set up under
  // "Verteilung → Team" – everyone else keeps not seeing the cockpit.
  if (onboardingIsLive() && settings?.memberUserIds.includes(caller.user._id)) {
    return { canManage: false, isAdmin: false, ...base };
  }
  return null;
}

// ------------------------------------------------------------ holiday cover

/** Holiday covers running today where `deputyId` stands in (owner → name). */
async function coversOf(ctx: Ctx, deputyId: Id<"users">): Promise<Map<Id<"users">, string>> {
  const today = berlinDay(Date.now());
  const rows = await ctx.db
    .query("onboardingDeputies")
    .withIndex("by_deputy", (q) => q.eq("deputyUserId", deputyId))
    .collect();
  const out = new Map<Id<"users">, string>();
  for (const r of rows) {
    if (deputyActive(r, today))
      out.set(r.ownerUserId, displayName(await ctx.db.get(r.ownerUserId)));
  }
  return out;
}

/** People away today (a cover runs for them) → the running cover. */
async function absentOwners(ctx: Ctx): Promise<Map<Id<"users">, Doc<"onboardingDeputies">>> {
  const today = berlinDay(Date.now());
  const out = new Map<Id<"users">, Doc<"onboardingDeputies">>();
  for (const r of await ctx.db.query("onboardingDeputies").collect()) {
    if (deputyActive(r, today)) out.set(r.ownerUserId, r);
  }
  return out;
}

/** New cases are locked for someone away (Vahan, 30.11.). */
async function assertNotAbsent(ctx: Ctx, ids: (Id<"users"> | null | undefined)[]): Promise<void> {
  const absent = await absentOwners(ctx);
  for (const id of ids) {
    const cover = id ? absent.get(id) : undefined;
    if (!cover) continue;
    const name = displayName(await ctx.db.get(cover.ownerUserId));
    const until = cover.until.split("-").reverse().join(".");
    throw invalid(`${name} ist bis ${until} abwesend (Vertretung) und bekommt keine Fälle.`);
  }
}

async function requireAccess(ctx: Ctx & { caller: Caller }): Promise<CockpitAccess> {
  const access = await cockpitAccess(ctx);
  if (!access) throw forbidden();
  return access;
}

async function requireManage(ctx: Ctx & { caller: Caller }): Promise<CockpitAccess> {
  const access = await requireAccess(ctx);
  if (!access.canManage) throw forbidden("Nur Admins und die Teamleitung können das.");
  return access;
}

/** The case, if the person may see it: managers all, others their own. */
async function loadCase(
  ctx: Ctx,
  access: CockpitAccess,
  caseId: Id<"onboardingCases">,
): Promise<Doc<"onboardingCases">> {
  const row = await ctx.db.get(caseId);
  if (!row) throw notFound();
  const own =
    row.assigneeUserId === access.userId ||
    (!!row.assigneeUserId && access.covers.has(row.assigneeUserId));
  if (!access.canManage && !own) throw notFound();
  // Pre-Pool cases stay hidden from the consultants until released.
  if (!access.canManage && inPrePool(row, Date.now())) throw notFound();
  return row;
}

async function log(
  ctx: MutationCtx,
  access: CockpitAccess,
  caseId: Id<"onboardingCases">,
  entry: {
    kind: string;
    note?: string;
    fromValue?: string;
    toValue?: string;
    outcomeKind?: string;
  },
): Promise<void> {
  // Working a covered colleague's case: "Melina (i. V. Dalia)".
  let byName = access.name;
  if (access.covers.size > 0) {
    const row = await ctx.db.get(caseId);
    const owner = row?.assigneeUserId ? access.covers.get(row.assigneeUserId) : undefined;
    if (owner) byName = `${access.name} (i. V. ${owner})`;
  }
  await ctx.db.insert("onboardingContacts", {
    caseId,
    ...entry,
    at: Date.now(),
    byUserId: access.userId,
    byName,
  });
}

/** Follow-up times on the quarter hour only (Vahan, 28.10.). */
const hhmm = (value: string): string => {
  if (!isQuarterHour(value)) throw invalid("Uhrzeit nur in Viertelstunden (z. B. 15:45).");
  return value;
};

/**
 * Sets (or clears) the follow-up date and time on `patch` and logs a move
 * when an existing follow-up changes. `time` undefined keeps the current
 * time when only the date moves; `null` drops it. A closed case never
 * keeps a follow-up.
 */
async function applyFollowUp(
  ctx: MutationCtx,
  access: CockpitAccess,
  row: Doc<"onboardingCases">,
  patch: Partial<Doc<"onboardingCases">>,
  date: string | null | undefined,
  time: string | null | undefined,
): Promise<void> {
  if (date === undefined && time === undefined) return;
  const nextDate =
    date === undefined
      ? row.nextFollowUp
      : date === null
        ? undefined
        : isoDate(date, "Wiedervorlage");
  const nextTime = !nextDate
    ? undefined
    : time === undefined
      ? row.nextFollowUpTime
      : time === null || time === ""
        ? undefined
        : hhmm(time);
  if (isClosedStatus(patch.status ?? row.status)) {
    patch.nextFollowUp = undefined;
    patch.nextFollowUpTime = undefined;
    return;
  }
  patch.nextFollowUp = nextDate;
  patch.nextFollowUpTime = nextTime;
  const before = row.nextFollowUp ? `${row.nextFollowUp} ${row.nextFollowUpTime ?? ""}`.trim() : "";
  const after = nextDate ? `${nextDate} ${nextTime ?? ""}`.trim() : "";
  if (before !== after) {
    await log(ctx, access, row._id, {
      kind: "followUp",
      fromValue: before || undefined,
      toValue: after || undefined,
    });
  }
}

const isoDate = (value: string, label: string): string => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw invalid(`${label}: Datum im Format JJJJ-MM-TT.`);
  return value;
};

async function loadStatusConfig(ctx: Ctx): Promise<StatusConfig> {
  const row = await ctx.db.query("onboardingStatusConfig").first();
  return withBuiltins({ outcomes: row?.outcomes ?? DEFAULT_STATUS_CONFIG.outcomes });
}

const STATUS_NAMES: Record<string, string> = {
  fresh: "Neu",
  step1: "In Kontakt",
  step2: "Karten bestellt",
  step3: "Getankt",
  done: "Abgeschlossen",
  winback: "Winback",
  refused: "Nicht gesprächsbereit",
  fakeData: "Wrong Data",
  unreachable: "Nicht erreichbar",
  tollOnly: "Nur Mautboxen",
};

/** Clears a pending handover (on closing or any reassignment). */
const CLEAR_TRANSFER = {
  transferToUserId: undefined,
  transferFromUserId: undefined,
  transferNote: undefined,
  transferAt: undefined,
} as const;

/** "In Kontakt" / "Abgeschlossen" … for the log. */
function statusName(status: string): string {
  return STATUS_NAMES[status] ?? status;
}

/** Whether anyone has dealt with the case yet (then it's no longer "Neu"). */
function contacted(row: Doc<"onboardingCases">): boolean {
  return (
    row.status !== "fresh" || (row.contactAttempts ?? 0) > 0 || (row.outcomePath?.length ?? 0) > 0
  );
}

/**
 * Moves a case to `status` on `patch`; a closed case loses its follow-up
 * and gets `closedAt`. Logs the change. No-op when the status stays.
 */
async function setStatus(
  ctx: MutationCtx,
  access: CockpitAccess,
  row: Doc<"onboardingCases">,
  status: string,
  patch: Partial<Doc<"onboardingCases">>,
): Promise<void> {
  const from = patch.status ?? row.status;
  if (status === from) return;
  patch.status = status;
  if (isClosedStatus(status)) {
    patch.closedAt = Date.now();
    patch.nextFollowUp = undefined;
    patch.nextFollowUpTime = undefined;
    Object.assign(patch, CLEAR_TRANSFER);
  } else {
    patch.closedAt = undefined;
  }
  await log(ctx, access, row._id, {
    kind: "status",
    fromValue: statusName(from),
    toValue: statusName(status),
  });
}

/** The fields every case view shares (list rows and the detail). */
function caseFields(r: Doc<"onboardingCases">) {
  return {
    _id: r._id,
    customerNumber: r.customerNumber,
    name: r.name,
    status: r.status,
    prePoolUntil: r.prePoolUntil ?? null,
    outcomePath: r.outcomePath ?? [],
    outcomeText: r.outcomeText ?? null,
    outcomeAt: r.outcomeAt ?? null,
    outcomeByName: r.outcomeByName ?? null,
    milestones: milestonesOf(r),
    closedAt: r.closedAt ?? null,
    note: r.note ?? null,
    accountStatus: r.accountStatus ?? null,
    closeDate: r.closeDate ?? null,
    reportStatus: r.reportStatus ?? null,
    reportOwner: r.reportOwner ?? null,
    reportDate: r.reportDate ?? null,
    assigneeUserId: r.assigneeUserId ?? null,
    prio: r.prio,
    nextFollowUp: r.nextFollowUp ?? null,
    nextFollowUpTime: r.nextFollowUp ? (r.nextFollowUpTime ?? null) : null,
    inReport: r.inReport,
    manual: !!r.manual,
    archived: !!r.archivedAt,
    notReachedStreak: r.notReachedStreak ?? 0,
    itOpenSince: itOpenSince(r),
    flagged: r.flaggedAt !== undefined,
    flagNote: r.flagNote ?? null,
    transferToUserId: r.transferToUserId ?? null,
    transferNote: r.transferNote ?? null,
    transferAt: r.transferAt ?? null,
    transferDeclined: r.transferDeclined ?? null,
  };
}

/**
 * Since when the case waits on the IT: set when "Case eröffnet › IT" is
 * logged. Cases whose last situation was already IT before the marker
 * existed count too (from that contact), until "IT erledigt".
 */
export function itOpenSince(r: Doc<"onboardingCases">): number | null {
  if (r.itOpenSince !== undefined) return r.itOpenSince;
  if (r.itCheckedAt !== undefined || !isItPath(r.outcomePath ?? [])) return null;
  return r.outcomeAt ?? r.updatedAt;
}

/**
 * Sets the milestone ticks to `wanted` (normalized along the ladder: a
 * later tick implies the earlier ones), logs each change and moves the
 * phase – unless the case is closed other than "done".
 */
async function applyMilestones(
  ctx: MutationCtx,
  access: CockpitAccess,
  row: Doc<"onboardingCases">,
  patch: Partial<Doc<"onboardingCases">>,
  wanted: Milestone[],
): Promise<Milestone[]> {
  const current = milestonesOf(row);
  const top = Math.max(-1, ...wanted.map((m) => MILESTONES.indexOf(m)));
  const next = MILESTONES.filter((_, k) => k <= top);
  if (next.join() === current.join()) return current;
  for (const m of MILESTONES) {
    if (current.includes(m) !== next.includes(m)) {
      await log(ctx, access, row._id, {
        kind: "milestone",
        fromValue: m,
        toValue: next.includes(m) ? "1" : "0",
      });
    }
  }
  patch.milestonesDone = next;
  const status = patch.status ?? row.status;
  if (status === "done" || !isClosedStatus(status)) {
    await setStatus(ctx, access, row, phaseFor(next, true), patch);
  }
  return next;
}

const milestoneValidator = v.union(v.literal("cards"), v.literal("fuel"), v.literal("twoMonth"));

// ------------------------------------------------------------------ reads

/** Whether the cockpit shows for the caller (nav link) and what they may do. */
/** "Nicht erreicht" in a row from the case's log (incl. entries logged in
 * this mutation). */
async function logStreak(ctx: Ctx, caseId: Id<"onboardingCases">): Promise<number> {
  const recent = await ctx.db
    .query("onboardingContacts")
    .withIndex("by_case", (q) => q.eq("caseId", caseId))
    .order("desc")
    .take(300);
  return streakFromLog(withOutcomeKinds(await loadStatusConfig(ctx), recent));
}

/** Log entries with the situation kind filled in – entries from before
 * 10.11. only carry the label ("nicht erreicht"), so the kind is looked
 * up by the top-level label. */
function withOutcomeKinds<T extends { kind: string; toValue?: string; outcomeKind?: string }>(
  config: StatusConfig,
  rows: T[],
): T[] {
  const byLabel = new Map<string, string>([
    ...Object.entries(LEGACY_OUTCOME_LABELS),
    ...config.outcomes.map((o) => [o.label, o.kind ?? "other"] as const),
  ]);
  return rows.map((r) =>
    r.kind === "outcome" && !r.outcomeKind
      ? { ...r, outcomeKind: byLabel.get((r.toValue ?? "").split(" › ")[0]) ?? "other" }
      : r,
  );
}

/** Brings the stored "nicht erreicht" count (shown in the list) in line
 * with the log – the card calls it when they differ (older cases). */
export const syncNotReached = userMutation({
  args: { caseId: v.id("onboardingCases") },
  handler: async (ctx, args) => {
    const access = await requireAccess(ctx);
    const row = await loadCase(ctx, access, args.caseId);
    const streak = await logStreak(ctx, row._id);
    if ((row.notReachedStreak ?? 0) !== streak) {
      await ctx.db.patch(row._id, { notReachedStreak: streak });
    }
  },
});

// ----------------------------------------------------------------- tickets

async function openTickets(
  ctx: Ctx,
  caseId: Id<"onboardingCases">,
): Promise<Doc<"onboardingTickets">[]> {
  const rows = await ctx.db
    .query("onboardingTickets")
    .withIndex("by_case", (q) => q.eq("caseId", caseId))
    .collect();
  return rows.filter((r) => r.closedAt === undefined).sort((a, b) => a.openedAt - b.openedAt);
}

const DAY_MS = 24 * 60 * 60 * 1000;

async function closeTicket(
  ctx: MutationCtx,
  access: CockpitAccess,
  tk: Doc<"onboardingTickets">,
  /** When UTA actually closed it (17.11.) – defaults to now. */
  at?: number,
): Promise<void> {
  const now = Date.now();
  const closedAt = Math.min(now, Math.max(tk.openedAt, at ?? now));
  await ctx.db.patch(tk._id, { closedAt, closedByName: access.name });
  const days = Math.max(0, Math.round((closedAt - tk.openedAt) / DAY_MS));
  await log(ctx, access, tk.caseId, {
    kind: "ticket",
    fromValue: tk.label,
    toValue: String(days),
  });
}

export const me = userQuery({
  args: {},
  handler: async (ctx) => {
    const access = await cockpitAccess(ctx);
    return {
      access: !!access,
      canManage: access?.canManage ?? false,
      isAdmin: access?.isAdmin ?? false,
      userId: access?.userId ?? null,
      live: onboardingIsLive(),
      /** Whose cases the caller covers today (holiday cover). */
      covering: [...(access?.covers ?? new Map()).entries()].map(([userId, name]) => ({
        userId,
        name,
      })),
    };
  },
});

/** All cases for managers, the own ones for everyone else (archived ones
 * only with `archived: true`). Small table — a few thousand rows at most. */
export const list = userQuery({
  args: {
    archived: v.optional(v.boolean()),
    /** "Ansicht als": managers see exactly that person's own list. */
    asUserId: v.optional(v.id("users")),
  },
  handler: async (ctx, args) => {
    const access = await requireAccess(ctx);
    if (args.asUserId && !access.canManage) throw forbidden();
    const ownerId = args.asUserId ?? (access.canManage ? null : access.userId);
    // A deputy's list also holds the covered colleagues' cases (marked).
    const covers = !ownerId
      ? new Map<Id<"users">, string>()
      : ownerId === access.userId
        ? access.covers
        : await coversOf(ctx, ownerId);
    const rows = ownerId
      ? (
          await Promise.all(
            [ownerId, ...covers.keys()].map((id) =>
              ctx.db
                .query("onboardingCases")
                .withIndex("by_assignee", (q) => q.eq("assigneeUserId", id))
                .collect(),
            ),
          )
        ).flat()
      : await ctx.db.query("onboardingCases").collect();
    // A person's own list (consultant, or "Ansicht als") leaves out the
    // Pre-Pool – they only see those cases once released into "Neu".
    const now = Date.now();
    const visible = rows.filter(
      (r) => !!r.archivedAt === !!args.archived && !(ownerId && inPrePool(r, now)),
    );

    const names = new Map<Id<"users">, string>();
    for (const id of new Set(visible.map((r) => r.assigneeUserId).filter((x) => !!x))) {
      names.set(id!, displayName(await ctx.db.get(id!)));
    }
    return visible.map((r) => ({
      ...caseFields(r),
      assigneeName: r.assigneeUserId ? (names.get(r.assigneeUserId) ?? null) : null,
      lastContactAt: r.lastContactAt ?? null,
      lastContactKind: r.lastContactKind ?? null,
      contactAttempts: r.contactAttempts ?? 0,
      /** Set when the row is a covered colleague's case: her name. */
      coveredFor:
        ownerId && r.assigneeUserId && r.assigneeUserId !== ownerId
          ? (covers.get(r.assigneeUserId) ?? null)
          : null,
    }));
  },
});

/** One case with its report columns and the contact log, newest first. */
export const get = userQuery({
  args: { caseId: v.id("onboardingCases") },
  handler: async (ctx, args) => {
    const access = await requireAccess(ctx);
    const row = await loadCase(ctx, access, args.caseId);
    const contacts = await ctx.db
      .query("onboardingContacts")
      .withIndex("by_case", (q) => q.eq("caseId", row._id))
      .order("desc")
      .take(200);
    const assignee = row.assigneeUserId ? await ctx.db.get(row.assigneeUserId) : null;
    return {
      ...caseFields(row),
      // From the log, so older "nicht erreicht" count too (16.11.).
      notReachedStreak: streakFromLog(withOutcomeKinds(await loadStatusConfig(ctx), contacts)),
      storedNotReachedStreak: row.notReachedStreak ?? 0,
      reportFields: row.reportFields ?? [],
      assigneeName: assignee ? displayName(assignee) : null,
      mood: row.mood ?? null,
      moodAt: row.moodAt ?? null,
      moodByName: row.moodByName ?? null,
      transferToName: row.transferToUserId
        ? displayName(await ctx.db.get(row.transferToUserId))
        : null,
      canManage: access.canManage,
      openTickets: (await openTickets(ctx, row._id)).map((tk) => ({
        _id: tk._id,
        label: tk.label,
        isIt: tk.isIt,
        openedAt: tk.openedAt,
        openedByName: tk.openedByName,
        checks: tk.checks,
      })),
      contacts: contacts.map((c) => ({
        _id: c._id,
        kind: c.kind,
        note: c.note ?? null,
        fromValue: c.fromValue ?? null,
        toValue: c.toValue ?? null,
        at: c.at,
        byName: c.byName,
      })),
    };
  },
});

/** People a case can be assigned to: active intranet members. */
export const assignees = userQuery({
  args: {},
  handler: async (ctx) => {
    await requireManage(ctx);
    const users = await ctx.db
      .query("users")
      .withIndex("by_status", (q) => q.eq("status", "active"))
      .collect();
    const settings = await loadSettings(ctx);
    const members = new Set(settings?.memberUserIds ?? []);
    const leads = new Set(settings?.leadUserIds ?? []);
    const paused = new Set(settings?.pausedUserIds ?? []);
    const absent = await absentOwners(ctx);
    return users
      .map((u) => ({
        userId: u._id,
        name: displayName(u),
        member: members.has(u._id),
        lead: leads.has(u._id),
        // Away (holiday cover) counts as paused: no new cases.
        paused: paused.has(u._id) || absent.has(u._id),
        absentUntil: absent.get(u._id)?.until ?? null,
      }))
      .sort((a, b) => Number(b.member) - Number(a.member) || a.name.localeCompare(b.name, "de"));
  },
});

/** The cockpit's team setup (members, leads, paused). */
export const settings = userQuery({
  args: {},
  handler: async (ctx) => {
    await requireManage(ctx);
    const row = await loadSettings(ctx);
    return {
      memberUserIds: row?.memberUserIds ?? [],
      leadUserIds: row?.leadUserIds ?? [],
      pausedUserIds: row?.pausedUserIds ?? [],
      updatedAt: row?.updatedAt ?? null,
      updatedByName: row?.updatedByName ?? null,
    };
  },
});

/** Team members and paused people: managers. Team leads: admins only
 * (they grant management rights). */
export const saveSettings = userMutation({
  args: {
    memberUserIds: v.array(v.id("users")),
    pausedUserIds: v.array(v.id("users")),
    leadUserIds: v.optional(v.array(v.id("users"))),
  },
  handler: async (ctx, args) => {
    const access = await requireManage(ctx);
    if (args.leadUserIds !== undefined && !access.isAdmin) {
      throw forbidden("Teamleitungen legen nur Admins fest.");
    }
    const row = await loadSettings(ctx);
    const members = [...new Set(args.memberUserIds)].slice(0, 100);
    const next = {
      memberUserIds: members,
      pausedUserIds: [...new Set(args.pausedUserIds)].filter((id) => members.includes(id)),
      leadUserIds: [...new Set(args.leadUserIds ?? row?.leadUserIds ?? [])].slice(0, 20),
      updatedAt: Date.now(),
      updatedByName: access.name,
    };
    if (row) await ctx.db.patch(row._id, next);
    else await ctx.db.insert("onboardingSettings", next);
    // New team members get their row on the linked Performance dashboard.
    for (const company of await ctx.db.query("companies").collect()) {
      if (!company.onboardingCockpit) continue;
      await syncTeamRoster(ctx, company);
      await ctx.scheduler.runAfter(0, internal.performance.callHistory.adoptInternal, {
        companyId: company._id,
      });
    }
  },
});

/** The last imports, newest first. */
export const imports = userQuery({
  args: {},
  handler: async (ctx) => {
    await requireManage(ctx);
    const rows = await ctx.db.query("onboardingImports").order("desc").take(10);
    return rows.map((r) => ({
      _id: r._id,
      kind: r.kind,
      fileName: r.fileName,
      byName: r.byName,
      startedAt: r.startedAt,
      finished: r.finishedAt !== undefined,
      rows: r.rows,
      created: r.created,
      updated: r.updated,
      missing: r.missing,
      prioHits: r.prioHits,
    }));
  },
});

// ----------------------------------------------------------------- writes

/** Milestone tick (moves the phase), closing/reopening, assignee (managers
 * only), prio, follow-up and note of one case. `null` clears assignee or
 * follow-up. Phase, milestone and assignee changes are written to the
 * contact log. */
export const update = userMutation({
  args: {
    caseId: v.id("onboardingCases"),
    /** "winback" / "done" / "unreachable" close the case, "open" reopens
     * it in its phase. */
    status: v.optional(
      v.union(v.literal("winback"), v.literal("done"), v.literal("unreachable"), v.literal("open")),
    ),
    milestone: v.optional(v.object({ key: milestoneValidator, done: v.boolean() })),
    /** The IT has dealt with the case ("IT erledigt"). */
    itDone: v.optional(v.boolean()),
    /** Own marker with a short reason; `null` removes it. */
    flag: v.optional(v.union(v.object({ note: v.string() }), v.null())),
    /** Customer mood 1–5; `null` clears it. */
    mood: v.optional(v.union(v.number(), v.null())),
    /** Hides the note about a declined handover. */
    dismissDecline: v.optional(v.boolean()),
    assigneeUserId: v.optional(v.union(v.id("users"), v.null())),
    prio: v.optional(v.boolean()),
    nextFollowUp: v.optional(v.union(v.string(), v.null())),
    nextFollowUpTime: v.optional(v.union(v.string(), v.null())),
    subStatus: v.optional(v.string()),
    note: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const access = await requireAccess(ctx);
    const row = await loadCase(ctx, access, args.caseId);
    const patch: Partial<Doc<"onboardingCases">> = {};
    let milestones: Milestone[] = milestonesOf(row);

    if (args.milestone) {
      const { key, done } = args.milestone;
      milestones = await applyMilestones(
        ctx,
        access,
        row,
        patch,
        setMilestone(milestones, key, done),
      );
    }
    if (args.itDone && itOpenSince(row) !== null) {
      patch.itOpenSince = undefined;
      patch.itCheckedAt = Date.now();
      await log(ctx, access, row._id, { kind: "it", toValue: "done" });
      for (const tk of await openTickets(ctx, row._id)) {
        if (tk.isIt) await closeTicket(ctx, access, tk);
      }
    }
    if (args.flag !== undefined) {
      if (args.flag === null) {
        if (row.flaggedAt !== undefined) {
          patch.flaggedAt = undefined;
          patch.flagNote = undefined;
          await log(ctx, access, row._id, { kind: "flag", toValue: "0" });
        }
      } else {
        const note = args.flag.note.trim().slice(0, 500);
        if (!note) throw invalid("Bitte kurz den Grund für die Flagge eintragen.");
        patch.flaggedAt = Date.now();
        patch.flagNote = note;
        await log(ctx, access, row._id, { kind: "flag", toValue: "1", note });
      }
    }
    if (args.mood !== undefined) {
      if (args.mood !== null && ![1, 2, 3, 4, 5].includes(args.mood)) {
        throw invalid("Stimmung von 1 bis 5.");
      }
      patch.mood = args.mood ?? undefined;
      patch.moodAt = args.mood === null ? undefined : Date.now();
      patch.moodByName = args.mood === null ? undefined : access.name;
    }
    if (args.dismissDecline) patch.transferDeclined = undefined;
    if (args.status === "open") {
      if (isClosedStatus(row.status)) {
        const phase = phaseFor(milestones, true);
        await setStatus(ctx, access, row, phase === "done" ? "step3" : phase, patch);
      }
    } else if (args.status !== undefined) {
      await setStatus(ctx, access, row, args.status, patch);
    }
    if (args.subStatus !== undefined)
      patch.subStatus = args.subStatus.trim().slice(0, 20) || undefined;
    if (args.note !== undefined) patch.note = args.note.trim().slice(0, 2000) || undefined;

    if (args.assigneeUserId !== undefined) {
      const next = args.assigneeUserId ?? undefined;
      if (next !== row.assigneeUserId) {
        if (!access.canManage) throw forbidden("Fälle verteilen nur Admins.");
        await assertNotAbsent(ctx, [next]);
        const user = next ? await ctx.db.get(next) : null;
        if (next && (!user || user.status !== "active")) throw invalid("Person nicht gefunden.");
        patch.assigneeUserId = next;
        Object.assign(patch, CLEAR_TRANSFER);
        const before = row.assigneeUserId ? await ctx.db.get(row.assigneeUserId) : null;
        await log(ctx, access, row._id, {
          kind: "assign",
          fromValue: before ? displayName(before) : undefined,
          toValue: user ? displayName(user) : undefined,
        });
      }
    }

    if (args.prio !== undefined) patch.prio = args.prio;
    await applyFollowUp(ctx, access, row, patch, args.nextFollowUp, args.nextFollowUpTime);

    if (Object.keys(patch).length > 0) {
      await ctx.db.patch(row._id, { ...patch, updatedAt: Date.now() });
    }
  },
});

/** Logs a call, mail or note, optionally setting the next follow-up and
 * status in the same step. */
export const addContact = userMutation({
  args: {
    caseId: v.id("onboardingCases"),
    kind: v.union(
      v.literal("reached"),
      v.literal("not_reached"),
      v.literal("email"),
      v.literal("note"),
    ),
    note: v.optional(v.string()),
    nextFollowUp: v.optional(v.union(v.string(), v.null())),
    nextFollowUpTime: v.optional(v.union(v.string(), v.null())),
    /** Closes the case in the same step. */
    status: v.optional(v.union(v.literal("winback"), v.literal("done"), v.literal("tollOnly"))),
    /** Milestone ticks after this contact (the whole set). */
    milestones: v.optional(v.array(milestoneValidator)),
  },
  handler: async (ctx, args) => {
    const access = await requireAccess(ctx);
    const row = await loadCase(ctx, access, args.caseId);
    const note = args.note?.trim().slice(0, 4000) || undefined;
    // A bare note needs text – unless it only ticks milestones.
    if (args.kind === "note" && !note && !args.milestones && !args.status) {
      throw invalid("Bitte eine Notiz eintragen.");
    }

    const now = Date.now();
    if (args.kind !== "note" || note) await log(ctx, access, row._id, { kind: args.kind, note });
    const patch: Partial<Doc<"onboardingCases">> = { updatedAt: now };
    // The latest note shows under the customer number in the lists (11.12.).
    if (note) patch.note = note.slice(0, 2000);
    if (args.milestones) await applyMilestones(ctx, access, row, patch, args.milestones);
    if (isContactAttempt(args.kind)) {
      patch.lastContactAt = now;
      patch.lastContactKind = args.kind;
      patch.contactAttempts = (row.contactAttempts ?? 0) + 1;
      patch.notReachedStreak = await logStreak(ctx, row._id);
      if ((patch.status ?? row.status) === "fresh") {
        await setStatus(ctx, access, row, "step1", patch);
      }
    }
    if (args.status !== undefined) await setStatus(ctx, access, row, args.status, patch);
    await applyFollowUp(ctx, access, row, patch, args.nextFollowUp, args.nextFollowUpTime);
    await ctx.db.patch(row._id, patch);
  },
});

/**
 * Records the situation of a contact ("Lage"): a path through the tree down
 * to an entry without (visible) children, plus free text where it asks for
 * it. Any contact moves a new case to "In Kontakt"; "will cancel" closes
 * it onto the winback list. Reaching or not reaching the customer counts
 * as a contact attempt.
 */
export const setOutcome = userMutation({
  args: {
    caseId: v.id("onboardingCases"),
    path: v.array(v.string()),
    text: v.optional(v.string()),
    /** How the contact happened (default phone). */
    channel: v.optional(v.union(v.literal("phone"), v.literal("email"))),
    nextFollowUp: v.optional(v.union(v.string(), v.null())),
    nextFollowUpTime: v.optional(v.union(v.string(), v.null())),
    /** Milestone ticks after this contact (the whole set). */
    milestones: v.optional(v.array(milestoneValidator)),
    /** Closes the case as a special case ("Nur Mautboxen"). */
    status: v.optional(v.literal("tollOnly")),
    /** The note field of "Kontakt festhalten" on its own (it is also part
     * of `text`): kept on the case as its latest note (11.12.). */
    note: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const access = await requireAccess(ctx);
    const row = await loadCase(ctx, access, args.caseId);
    if (isClosedStatus(row.status)) throw invalid("Der Fall ist geschlossen.");
    const config = await loadStatusConfig(ctx);
    const nodes = resolvePath(config, args.path);
    if (!nodes) throw invalid("Diese Lage gibt es nicht.");
    const last = nodes[nodes.length - 1];
    if (nodes.some((n) => n.archived)) throw invalid("Diese Lage ist ausgeblendet.");
    if (activeChildren(last).length > 0) throw invalid("Bitte den Grund genauer auswählen.");
    const text = args.text?.trim().slice(0, 2000) || undefined;
    if (last.freetext && !text) throw invalid("Bitte den Freitext ausfüllen.");

    const now = Date.now();
    const kind = nodes[0].kind ?? "other";
    await log(ctx, access, row._id, {
      kind: "outcome",
      fromValue: args.channel === "email" ? "email" : "phone",
      toValue: pathLabel(config, args.path) ?? undefined,
      outcomeKind: kind,
      note: text,
    });

    const patch: Partial<Doc<"onboardingCases">> = {
      outcomePath: args.path,
      outcomeText: text,
      outcomeAt: now,
      outcomeByName: access.name,
      updatedAt: now,
    };
    const ownNote = args.note?.trim().slice(0, 2000);
    if (ownNote) patch.note = ownNote;
    if (kind !== "other") {
      patch.lastContactAt = now;
      patch.lastContactKind =
        args.channel === "email" ? "email" : kind === "notReached" ? "not_reached" : "reached";
      patch.contactAttempts = (row.contactAttempts ?? 0) + 1;
    }
    patch.notReachedStreak = await logStreak(ctx, row._id);
    // "Case eröffnet": track it until someone confirms it closed (13.11.).
    if (kind === "case") {
      await ctx.db.insert("onboardingTickets", {
        caseId: row._id,
        path: args.path,
        label: pathLabel(config, args.path) ?? "Case",
        isIt: isItPath(args.path),
        openedAt: now,
        openedByUserId: access.userId,
        openedByName: access.name,
        checks: 0,
      });
    }
    // An IT case stays marked until "IT erledigt", whatever comes next.
    const itSince = itOpenSince(row);
    if (row.itOpenSince === undefined && (itSince !== null || isItPath(args.path))) {
      patch.itOpenSince = itSince ?? now;
    }
    if (args.milestones) await applyMilestones(ctx, access, row, patch, args.milestones);
    const closeTo = CLOSING_KINDS[kind] ?? args.status;
    if (closeTo) await setStatus(ctx, access, row, closeTo, patch);
    else if ((patch.status ?? row.status) === "fresh") {
      await setStatus(ctx, access, row, "step1", patch);
    }
    await applyFollowUp(ctx, access, row, patch, args.nextFollowUp, args.nextFollowUpTime);
    await ctx.db.patch(row._id, patch);
    return { status: patch.status ?? row.status };
  },
});

/**
 * Answer to "Ist der Case mittlerweile geschlossen?" (13.11.): closed ends
 * it (and the IT marker, if it was the last open IT case); still open only
 * counts the check.
 */
/** A picked closing day → noon (Berlin) of that day; today → now. */
function closedOnMs(day: string | undefined): number | undefined {
  if (!day) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) throw invalid("Ungültiges Datum.");
  const noon = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 11);
  return noon > Date.now() ? undefined : noon;
}

export const answerTicket = userMutation({
  args: {
    ticketId: v.id("onboardingTickets"),
    closed: v.boolean(),
    /** Day the case was closed ("YYYY-MM-DD", 17.11.) – picked from the
     * days since it was opened; today or missing = now. */
    closedOn: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const access = await requireAccess(ctx);
    const tk = await ctx.db.get(args.ticketId);
    if (!tk) throw notFound();
    const row = await loadCase(ctx, access, tk.caseId);
    if (tk.closedAt !== undefined) return;
    if (!args.closed) {
      await ctx.db.patch(tk._id, { checks: tk.checks + 1, lastCheckedAt: Date.now() });
      return;
    }
    await closeTicket(ctx, access, tk, closedOnMs(args.closedOn));
    if (tk.isIt) {
      const stillIt = (await openTickets(ctx, row._id)).some((o) => o.isIt);
      if (!stillIt && itOpenSince(row) !== null) {
        await ctx.db.patch(row._id, {
          itOpenSince: undefined,
          itCheckedAt: Date.now(),
          updatedAt: Date.now(),
        });
      }
    }
  },
});

/**
 * Open cases whose last situation is "Case eröffnet" but that have no
 * tracked case yet – from before the tracking existed (13.11.).
 */
async function untrackedCaseRows(ctx: Ctx): Promise<Doc<"onboardingCases">[]> {
  const config = await loadStatusConfig(ctx);
  const out = [];
  for (const r of await ctx.db.query("onboardingCases").collect()) {
    if (r.archivedAt || isClosedStatus(r.status) || !r.outcomePath?.length) continue;
    const nodes = resolvePath(config, r.outcomePath);
    if (nodes?.[0]?.kind !== "case") continue;
    const tracked = await ctx.db
      .query("onboardingTickets")
      .withIndex("by_case", (q) => q.eq("caseId", r._id))
      .first();
    if (!tracked) out.push(r);
  }
  return out;
}

/** How many older cases could still be taken over. */
export const untrackedCaseCount = userQuery({
  args: {},
  handler: async (ctx) => {
    await requireManage(ctx);
    return (await untrackedCaseRows(ctx)).length;
  },
});

/**
 * Takes those older cases over as tracked cases (once; safe to repeat):
 * opened at the contact that set "Case eröffnet", by whoever logged it –
 * so they are asked about on the next visit and show up with their real
 * duration.
 */
export const backfillTickets = userMutation({
  args: {},
  handler: async (ctx) => {
    const access = await requireManage(ctx);
    const config = await loadStatusConfig(ctx);
    let created = 0;
    for (const r of await untrackedCaseRows(ctx)) {
      const recent = await ctx.db
        .query("onboardingContacts")
        .withIndex("by_case", (q) => q.eq("caseId", r._id))
        .order("desc")
        .take(200);
      const entry = recent.find((c) => c.kind === "outcome" && c.outcomeKind === "case");
      await ctx.db.insert("onboardingTickets", {
        caseId: r._id,
        path: r.outcomePath!,
        label: pathLabel(config, r.outcomePath!) ?? entry?.toValue ?? "Case",
        isIt: isItPath(r.outcomePath!),
        openedAt: entry?.at ?? r.outcomeAt ?? r.updatedAt,
        openedByUserId: entry?.byUserId ?? access.userId,
        openedByName: entry?.byName ?? r.outcomeByName ?? access.name,
        checks: 0,
        backfilled: true,
      });
      created++;
    }
    return { created };
  },
});

/** All opened cases with their duration – for the "Cases" overview. */
export const ticketStats = userQuery({
  args: {},
  handler: async (ctx) => {
    await requireManage(ctx);
    const rows = await ctx.db
      .query("onboardingTickets")
      .withIndex("by_openedAt")
      .order("desc")
      .take(3000);
    const cases = new Map<string, Doc<"onboardingCases"> | null>();
    const names = new Map<string, string | null>();
    const out = [];
    for (const tk of rows) {
      if (!cases.has(tk.caseId)) cases.set(tk.caseId, await ctx.db.get(tk.caseId));
      const c = cases.get(tk.caseId);
      const uid = c?.assigneeUserId;
      if (uid && !names.has(uid)) names.set(uid, displayName(await ctx.db.get(uid)));
      out.push({
        _id: tk._id,
        caseId: tk.caseId,
        customerNumber: c?.customerNumber ?? "–",
        assigneeName: uid ? (names.get(uid) ?? null) : null,
        label: tk.label,
        reason: tk.path[tk.path.length - 1] ?? "case",
        isIt: tk.isIt,
        openedAt: tk.openedAt,
        openedByName: tk.openedByName,
        closedAt: tk.closedAt ?? null,
        checks: tk.checks,
      });
    }
    return out;
  },
});

// ---------------------------------------------------------------- handover
//
// Feedback 03.11.2026: a consultant hands a case to a colleague with a short
// note; the colleague accepts or declines (with a reason). Until accepted
// the case stays with the sender. Managers keep reassigning directly.

/** Handovers waiting for the caller (or, for managers, `asUserId`). */
export const transfers = userQuery({
  args: { asUserId: v.optional(v.id("users")) },
  handler: async (ctx, args) => {
    const access = await requireAccess(ctx);
    if (args.asUserId && !access.canManage) throw forbidden();
    const me = args.asUserId ?? access.userId;
    const rows = await ctx.db
      .query("onboardingCases")
      .withIndex("by_transferTo", (q) => q.eq("transferToUserId", me))
      .collect();
    const config = await loadStatusConfig(ctx);
    const out = [];
    for (const r of rows) {
      const from = r.transferFromUserId ? await ctx.db.get(r.transferFromUserId) : null;
      out.push({
        caseId: r._id,
        customerNumber: r.customerNumber,
        status: r.status,
        prio: r.prio,
        situation: r.outcomePath?.length ? pathLabel(config, r.outcomePath) : null,
        fromName: from ? displayName(from) : null,
        note: r.transferNote ?? null,
        at: r.transferAt ?? null,
      });
    }
    return out.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  },
});

/** Colleagues a case can be handed to: the team and its leads. */
export const transferTargets = userQuery({
  args: {},
  handler: async (ctx) => {
    const access = await requireAccess(ctx);
    const settings = await loadSettings(ctx);
    const ids = [
      ...new Set([...(settings?.memberUserIds ?? []), ...(settings?.leadUserIds ?? [])]),
    ];
    const out = [];
    for (const id of ids) {
      if (id === access.userId) continue;
      const user = await ctx.db.get(id);
      if (user && user.status === "active") out.push({ userId: id, name: displayName(user) });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, "de"));
  },
});

/** Asks a colleague to take over a case (replaces a pending request). */
export const requestTransfer = userMutation({
  args: {
    caseId: v.id("onboardingCases"),
    toUserId: v.id("users"),
    note: v.string(),
  },
  handler: async (ctx, args) => {
    const access = await requireAccess(ctx);
    const row = await loadCase(ctx, access, args.caseId);
    if (!row.assigneeUserId) throw invalid("Der Fall ist niemandem zugewiesen.");
    if (args.toUserId === row.assigneeUserId) throw invalid("Der Fall liegt schon dort.");
    const settings = await loadSettings(ctx);
    const allowed = new Set([...(settings?.memberUserIds ?? []), ...(settings?.leadUserIds ?? [])]);
    const user = await ctx.db.get(args.toUserId);
    if (!user || user.status !== "active" || !allowed.has(args.toUserId)) {
      throw invalid("Nur an Kolleginnen aus dem Onboarding-Team.");
    }
    await assertNotAbsent(ctx, [args.toUserId]);
    const note = args.note.trim().slice(0, 1000);
    if (!note) throw invalid("Bitte eine kurze Übergabenotiz schreiben.");
    await ctx.db.patch(row._id, {
      transferToUserId: args.toUserId,
      transferFromUserId: row.assigneeUserId,
      transferNote: note,
      transferAt: Date.now(),
      transferDeclined: undefined,
      updatedAt: Date.now(),
    });
    await log(ctx, access, row._id, {
      kind: "transfer",
      fromValue: "request",
      toValue: displayName(user),
      note,
    });
  },
});

/** The colleague accepts (case moves to her) or declines with a reason
 * (case stays, the sender sees why). */
export const answerTransfer = userMutation({
  args: {
    caseId: v.id("onboardingCases"),
    accept: v.boolean(),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const access = await requireAccess(ctx);
    const row = await ctx.db.get(args.caseId);
    if (!row || !row.transferToUserId) throw notFound();
    if (row.transferToUserId !== access.userId && !access.canManage) throw notFound();
    const to = await ctx.db.get(row.transferToUserId);
    const now = Date.now();
    if (args.accept) {
      await ctx.db.patch(row._id, {
        ...CLEAR_TRANSFER,
        assigneeUserId: row.transferToUserId,
        transferDeclined: undefined,
        updatedAt: now,
      });
      await log(ctx, access, row._id, {
        kind: "transfer",
        fromValue: "accept",
        toValue: to ? displayName(to) : undefined,
      });
      return;
    }
    const reason = args.reason?.trim().slice(0, 500) ?? "";
    if (!reason) throw invalid("Bitte kurz begründen, warum du ablehnst.");
    await ctx.db.patch(row._id, {
      ...CLEAR_TRANSFER,
      transferDeclined: { byName: access.name, reason, at: now },
      updatedAt: now,
    });
    await log(ctx, access, row._id, {
      kind: "transfer",
      fromValue: "decline",
      toValue: to ? displayName(to) : undefined,
      note: reason,
    });
  },
});

/** Takes back a pending handover. */
export const cancelTransfer = userMutation({
  args: { caseId: v.id("onboardingCases") },
  handler: async (ctx, args) => {
    const access = await requireAccess(ctx);
    const row = await loadCase(ctx, access, args.caseId);
    if (!row.transferToUserId) return;
    await ctx.db.patch(row._id, { ...CLEAR_TRANSFER, updatedAt: Date.now() });
    await log(ctx, access, row._id, { kind: "transfer", fromValue: "cancel" });
  },
});

// ------------------------------------------------------------ situations

/** The situation tree ("Lage" with reasons) everyone works with. */
export const statusConfig = userQuery({
  args: {},
  handler: async (ctx) => {
    await requireAccess(ctx);
    const row = await ctx.db.query("onboardingStatusConfig").first();
    return {
      outcomes: withBuiltins({ outcomes: row?.outcomes ?? DEFAULT_STATUS_CONFIG.outcomes })
        .outcomes,
      custom: !!row?.outcomes,
      updatedAt: row?.outcomes ? row.updatedAt : null,
      updatedByName: row?.outcomes ? row.updatedByName : null,
    };
  },
});

/** Saves an edited situation tree: admins and team leads. Entries may be
 * renamed, added and hidden, but not deleted (old cases point at them). */
export const saveStatusConfig = userMutation({
  args: { outcomes: v.array(onboardingOutcomeValidator) },
  handler: async (ctx, args) => {
    const access = await requireManage(ctx);
    const previous = await loadStatusConfig(ctx);
    const errors = validateStatusConfig({ outcomes: args.outcomes }, previous);
    if (errors.length > 0) throw invalid(errors.slice(0, 3).join(" "));
    const row = await ctx.db.query("onboardingStatusConfig").first();
    const next = { outcomes: args.outcomes, updatedAt: Date.now(), updatedByName: access.name };
    if (row) await ctx.db.patch(row._id, next);
    else await ctx.db.insert("onboardingStatusConfig", next);
  },
});

/** A customer entered by hand (not from a report). Managers may assign it;
 * everyone else creates it for themselves. A customer number that already
 * has a case is refused. */
export const create = userMutation({
  args: {
    customerNumber: v.string(),
    name: v.optional(v.string()),
    assigneeUserId: v.optional(v.union(v.id("users"), v.null())),
    accountStatus: v.optional(v.string()),
    closeDate: v.optional(v.string()),
    note: v.optional(v.string()),
    prio: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const access = await requireAccess(ctx);
    const number = args.customerNumber.trim().slice(0, 60);
    const key = customerKey(number);
    if (!key) throw invalid("Bitte eine Kundennummer eintragen.");
    // Customer names aren't kept in the intranet; optional for old callers.
    const name = args.name?.trim().slice(0, 200) ?? "";
    const existing = await ctx.db
      .query("onboardingCases")
      .withIndex("by_key", (q) => q.eq("customerKey", key))
      .first();
    if (existing) {
      throw new ConvexError({ code: "conflict", message: "Diese Kundennummer gibt es schon." });
    }
    let assignee: Id<"users"> | undefined = access.canManage
      ? (args.assigneeUserId ?? undefined)
      : access.userId;
    if (access.canManage) await assertNotAbsent(ctx, [assignee]);
    if (assignee) {
      const user = await ctx.db.get(assignee);
      if (!user || user.status !== "active") assignee = undefined;
    }
    const now = Date.now();
    const id = await ctx.db.insert("onboardingCases", {
      customerKey: key,
      customerNumber: number,
      name,
      status: "fresh",
      accountStatus: args.accountStatus?.trim().slice(0, 120) || undefined,
      closeDate: args.closeDate ? isoDate(args.closeDate, "Close Date") : undefined,
      note: args.note?.trim().slice(0, 2000) || undefined,
      assigneeUserId: assignee,
      prio: !!args.prio,
      inReport: true,
      manual: true,
      createdAt: now,
      updatedAt: now,
    });
    await log(ctx, access, id, { kind: "created" });
    return id;
  },
});

// ------------------------------------------------------------ holiday cover

/** Running and upcoming holiday covers (admins and team leads). */
export const deputies = userQuery({
  args: {},
  handler: async (ctx) => {
    await requireManage(ctx);
    const today = berlinDay(Date.now());
    const rows = (await ctx.db.query("onboardingDeputies").collect()).filter(
      (r) => r.endedAt === undefined && r.until >= today,
    );
    const out = [];
    for (const r of rows) {
      out.push({
        _id: r._id,
        ownerUserId: r.ownerUserId,
        ownerName: displayName(await ctx.db.get(r.ownerUserId)),
        deputyUserId: r.deputyUserId,
        deputyName: displayName(await ctx.db.get(r.deputyUserId)),
        from: r.from,
        until: r.until,
        active: deputyActive(r, today),
        createdByName: r.createdByName,
      });
    }
    return out.sort((a, b) => a.from.localeCompare(b.from));
  },
});

/** Sets up a holiday cover: `deputyUserId` works `ownerUserId`'s cases
 * from `from` to `until` (inclusive). Admins and team leads only. */
export const setDeputy = userMutation({
  args: {
    ownerUserId: v.id("users"),
    deputyUserId: v.id("users"),
    from: v.string(),
    until: v.string(),
  },
  handler: async (ctx, args) => {
    const access = await requireManage(ctx);
    const from = isoDate(args.from, "Von");
    const until = isoDate(args.until, "Bis");
    if (until < from) throw invalid("„Bis“ liegt vor „Von“.");
    if (until < berlinDay(Date.now())) throw invalid("Der Zeitraum liegt in der Vergangenheit.");
    if (args.ownerUserId === args.deputyUserId) throw invalid("Niemand vertritt sich selbst.");
    const settings = await loadSettings(ctx);
    const team = new Set([...(settings?.memberUserIds ?? []), ...(settings?.leadUserIds ?? [])]);
    for (const id of [args.ownerUserId, args.deputyUserId]) {
      const user = await ctx.db.get(id);
      if (!user || user.status !== "active" || !team.has(id)) {
        throw invalid("Nur Kolleginnen aus dem Onboarding-Team.");
      }
    }
    const overlaps = (
      await ctx.db
        .query("onboardingDeputies")
        .withIndex("by_owner", (q) => q.eq("ownerUserId", args.ownerUserId))
        .collect()
    ).some((r) => r.endedAt === undefined && r.from <= until && from <= r.until);
    if (overlaps) throw invalid("Für diesen Zeitraum gibt es schon eine Vertretung.");
    return await ctx.db.insert("onboardingDeputies", {
      ownerUserId: args.ownerUserId,
      deputyUserId: args.deputyUserId,
      from,
      until,
      createdAt: Date.now(),
      createdByName: access.name,
    });
  },
});

/** Ends a holiday cover early (or removes an upcoming one). */
export const endDeputy = userMutation({
  args: { deputyId: v.id("onboardingDeputies") },
  handler: async (ctx, args) => {
    await requireManage(ctx);
    const row = await ctx.db.get(args.deputyId);
    if (!row || row.endedAt !== undefined) throw notFound();
    await ctx.db.patch(row._id, { endedAt: Date.now() });
  },
});

/** Releases Pre-Pool cases into "Neu" right away (all, or the given ones). */
export const releasePrePool = userMutation({
  args: { caseIds: v.optional(v.array(v.id("onboardingCases"))) },
  handler: async (ctx, args) => {
    await requireManage(ctx);
    const now = Date.now();
    const rows = args.caseIds
      ? (await Promise.all(args.caseIds.map((id) => ctx.db.get(id)))).filter((r) => !!r)
      : await ctx.db.query("onboardingCases").collect();
    let released = 0;
    for (const r of rows) {
      if (!inPrePool(r!, now)) continue;
      await ctx.db.patch(r!._id, { prePoolUntil: undefined, updatedAt: now });
      released++;
    }
    return { released };
  },
});

/** Assigns several cases at once (`null` = unassigned). */
export const assignMany = userMutation({
  args: {
    caseIds: v.array(v.id("onboardingCases")),
    assigneeUserId: v.union(v.id("users"), v.null()),
  },
  handler: async (ctx, args) => {
    const access = await requireManage(ctx);
    if (args.caseIds.length > 500) throw invalid("Höchstens 500 Fälle auf einmal.");
    await assertNotAbsent(ctx, [args.assigneeUserId]);
    const user = args.assigneeUserId ? await ctx.db.get(args.assigneeUserId) : null;
    if (args.assigneeUserId && (!user || user.status !== "active")) {
      throw invalid("Person nicht gefunden.");
    }
    const next = args.assigneeUserId ?? undefined;
    let changed = 0;
    for (const id of args.caseIds) {
      const row = await ctx.db.get(id);
      if (!row || row.assigneeUserId === next) continue;
      const before = row.assigneeUserId ? await ctx.db.get(row.assigneeUserId) : null;
      await ctx.db.patch(id, { assigneeUserId: next, ...CLEAR_TRANSFER, updatedAt: Date.now() });
      await log(ctx, access, id, {
        kind: "assign",
        fromValue: before ? displayName(before) : undefined,
        toValue: user ? displayName(user) : undefined,
      });
      changed++;
    }
    return { changed };
  },
});

/** Which open cases a distribution may hand out, best first: prio, then
 * oldest (close date / report date), then number. */
function distributionOrder(a: Doc<"onboardingCases">, b: Doc<"onboardingCases">): number {
  const date = (r: Doc<"onboardingCases">) => r.closeDate ?? r.reportDate ?? "9999";
  return (
    Number(b.prio) - Number(a.prio) ||
    date(a).localeCompare(date(b)) ||
    a.customerNumber.localeCompare(b.customerNumber, "de", { numeric: true })
  );
}

const allocationValidator = v.array(v.object({ userId: v.id("users"), count: v.number() }));

async function checkPeople(ctx: Ctx, ids: Id<"users">[]): Promise<Map<Id<"users">, string>> {
  const names = new Map<Id<"users">, string>();
  for (const id of new Set(ids)) {
    const user = await ctx.db.get(id);
    if (!user || user.status !== "active") throw invalid("Person nicht gefunden.");
    names.set(id, displayName(user));
  }
  return names;
}

/**
 * Hands out unassigned open cases: `count` per person, best cases first
 * and taken in turns so everyone gets a similar mix of prio and old ones.
 * `onlyNew` limits the pool to cases without any step done. Returns how
 * many each person actually got (the pool may be smaller than asked).
 */
export const distribute = userMutation({
  args: { allocations: allocationValidator, onlyNew: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const access = await requireManage(ctx);
    const wanted = args.allocations
      .map((a) => ({ ...a, count: Math.max(0, Math.floor(a.count)) }))
      .filter((a) => a.count > 0);
    const total = wanted.reduce((sum, a) => sum + a.count, 0);
    if (total === 0) return { assigned: 0, perUser: [] };
    if (total > 2000) throw invalid("Höchstens 2000 Fälle auf einmal.");
    await assertNotAbsent(
      ctx,
      wanted.map((a) => a.userId),
    );
    const names = await checkPeople(
      ctx,
      wanted.map((a) => a.userId),
    );

    const pool = (await ctx.db.query("onboardingCases").collect())
      .filter((r) => !r.archivedAt && !r.assigneeUserId && !isClosedStatus(r.status))
      .filter((r) => !args.onlyNew || r.status === "fresh")
      .sort(distributionOrder);

    // Round-robin over whoever still has room, so the best cases spread.
    const left = new Map(wanted.map((a) => [a.userId, a.count]));
    const got = new Map<Id<"users">, number>();
    let i = 0;
    const now = Date.now();
    for (const row of pool) {
      const open = wanted.filter((a) => (left.get(a.userId) ?? 0) > 0);
      if (open.length === 0) break;
      const target = open[i % open.length];
      i++;
      left.set(target.userId, (left.get(target.userId) ?? 0) - 1);
      got.set(target.userId, (got.get(target.userId) ?? 0) + 1);
      await ctx.db.patch(row._id, { assigneeUserId: target.userId, updatedAt: now });
      await log(ctx, access, row._id, {
        kind: "assign",
        toValue: names.get(target.userId),
        note: "Verteilung",
      });
    }
    const perUser = wanted.map((a) => ({ userId: a.userId, count: got.get(a.userId) ?? 0 }));
    return { assigned: perUser.reduce((sum, a) => sum + a.count, 0), perUser };
  },
});

/**
 * Moves cases away from one person (holiday, sick, leaving) and splits
 * them evenly among `toUserIds` — or back to unassigned when the list is
 * empty. `scope`: only cases without any step done ("new"), or all open
 * ones ("open"). `count` caps how many move (default all).
 */
export const reassign = userMutation({
  args: {
    fromUserId: v.id("users"),
    toUserIds: v.array(v.id("users")),
    scope: v.union(v.literal("new"), v.literal("open")),
    count: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const access = await requireManage(ctx);
    const targets = [...new Set(args.toUserIds)].filter((id) => id !== args.fromUserId);
    await assertNotAbsent(ctx, targets);
    const names = await checkPeople(ctx, targets);
    const from = await ctx.db.get(args.fromUserId);
    const rows = (
      await ctx.db
        .query("onboardingCases")
        .withIndex("by_assignee", (q) => q.eq("assigneeUserId", args.fromUserId))
        .collect()
    )
      .filter((r) => !r.archivedAt && !isClosedStatus(r.status))
      .filter((r) => args.scope === "open" || r.status === "fresh")
      .sort(distributionOrder)
      .slice(0, args.count === undefined ? undefined : Math.max(0, Math.floor(args.count)));
    const now = Date.now();
    for (const [k, row] of rows.entries()) {
      const to = targets.length ? targets[k % targets.length] : undefined;
      await ctx.db.patch(row._id, { assigneeUserId: to, ...CLEAR_TRANSFER, updatedAt: now });
      await log(ctx, access, row._id, {
        kind: "assign",
        fromValue: from ? displayName(from) : undefined,
        toValue: to ? names.get(to) : undefined,
        note: "Umverteilung",
      });
    }
    return { moved: rows.length };
  },
});

/** Archives cases (e.g. no longer in the report) or brings them back. */
export const setArchived = userMutation({
  args: { caseIds: v.array(v.id("onboardingCases")), archived: v.boolean() },
  handler: async (ctx, args) => {
    await requireManage(ctx);
    if (args.caseIds.length > 500) throw invalid("Höchstens 500 Fälle auf einmal.");
    const now = Date.now();
    for (const id of args.caseIds) {
      const row = await ctx.db.get(id);
      if (!row) continue;
      await ctx.db.patch(id, { archivedAt: args.archived ? now : undefined, updatedAt: now });
    }
  },
});

// ----------------------------------------------------------------- import
//
// The browser parses the file (xlsx/csv) and sends the rows in chunks:
// `importStart` → `importReportChunk` / `importPrioChunk` … → `importFinish`.

const MAX_CHUNK = 250;

/** Opens an import. A prio list with `resetPrio` first clears every prio
 * mark, so the new list replaces the old one. */
export const importStart = userMutation({
  args: {
    kind: v.union(v.literal("report"), v.literal("prio")),
    fileName: v.string(),
    resetPrio: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const access = await requireManage(ctx);
    return await startImport(ctx, { userId: access.userId, name: access.name }, args);
  },
});

async function startImport(
  ctx: MutationCtx,
  by: { userId?: Id<"users">; name: string },
  args: { kind: "report" | "prio"; fileName: string; resetPrio?: boolean },
): Promise<Id<"onboardingImports">> {
  if (args.kind === "prio" && args.resetPrio) {
    const all = await ctx.db.query("onboardingCases").collect();
    for (const row of all) {
      if (row.prio) await ctx.db.patch(row._id, { prio: false, updatedAt: Date.now() });
    }
  }
  return await ctx.db.insert("onboardingImports", {
    kind: args.kind,
    fileName: args.fileName.slice(0, 200),
    byUserId: by.userId,
    byName: by.name,
    startedAt: Date.now(),
    rows: 0,
    created: 0,
    updated: 0,
    missing: 0,
    prioHits: 0,
    resetPrio: args.resetPrio,
  });
}

async function openImport(
  ctx: MutationCtx,
  importId: Id<"onboardingImports">,
  kind: "report" | "prio",
): Promise<Doc<"onboardingImports">> {
  const imp = await ctx.db.get(importId);
  if (!imp || imp.kind !== kind || imp.finishedAt !== undefined) {
    throw invalid("Import nicht gefunden oder schon abgeschlossen.");
  }
  return imp;
}

const fieldValidator = v.object({ label: v.string(), value: v.string() });

/** Up to 250 report rows: new customers become cases (status guessed from
 * the report), known ones get fresh report columns — status, assignee,
 * prio and follow-up stay as they are. */
const reportChunkArgs = {
  importId: v.id("onboardingImports"),
  rows: v.array(
    v.object({
      customerNumber: v.string(),
      name: v.optional(v.string()),
      reportStatus: v.optional(v.string()),
      reportOwner: v.optional(v.string()),
      reportDate: v.optional(v.string()),
      accountStatus: v.optional(v.string()),
      closeDate: v.optional(v.string()),
      fields: v.optional(v.array(fieldValidator)),
    }),
  ),
};

export const importReportChunk = userMutation({
  args: reportChunkArgs,
  handler: async (ctx, args) => {
    await requireManage(ctx);
    return await applyReportChunk(ctx, args);
  },
});

async function applyReportChunk(
  ctx: MutationCtx,
  args: ObjectType<typeof reportChunkArgs>,
): Promise<{ created: number; updated: number }> {
  if (args.rows.length > MAX_CHUNK) throw invalid(`Höchstens ${MAX_CHUNK} Zeilen je Teil.`);
  const imp = await openImport(ctx, args.importId, "report");
  const now = Date.now();
  let created = 0;
  let updated = 0;
  for (const r of args.rows) {
    const key = customerKey(r.customerNumber);
    if (!key) continue;
    const report = {
      reportStatus: r.reportStatus?.trim() || undefined,
      reportOwner: r.reportOwner?.trim() || undefined,
      reportDate: r.reportDate?.trim() || undefined,
      accountStatus: r.accountStatus?.trim() || undefined,
      closeDate: r.closeDate?.trim() || undefined,
      reportFields: (r.fields ?? []).slice(0, MAX_REPORT_FIELDS),
      inReport: true,
      lastImportId: imp._id,
      updatedAt: now,
    };
    const existing = await ctx.db
      .query("onboardingCases")
      .withIndex("by_key", (q) => q.eq("customerKey", key))
      .first();
    if (existing) {
      await ctx.db.patch(existing._id, {
        ...report,
        customerNumber: r.customerNumber.trim() || existing.customerNumber,
        name: r.name?.trim() || existing.name,
      });
      updated++;
    } else {
      const status = statusFromReport(r.reportStatus);
      await ctx.db.insert("onboardingCases", {
        ...report,
        customerKey: key,
        customerNumber: r.customerNumber.trim(),
        name: r.name?.trim() || "",
        status,
        milestonesDone: milestonesForStatus(status),
        ...(isClosedStatus(status) ? { closedAt: now } : {}),
        // New and not yet worked on: Pre-Pool for three days (13.11.).
        ...(status === "fresh" ? { prePoolUntil: prePoolRelease(imp.startedAt) } : {}),
        prio: false,
        createdAt: now,
      });
      created++;
    }
  }
  await ctx.db.patch(imp._id, {
    rows: imp.rows + args.rows.length,
    created: imp.created + created,
    updated: imp.updated + updated,
  });
  return { created, updated };
}

/** Up to 250 customer numbers from a prio list: matching cases get the
 * prio mark, numbers without a case are counted as missing. */
export const importPrioChunk = userMutation({
  args: { importId: v.id("onboardingImports"), customerNumbers: v.array(v.string()) },
  handler: async (ctx, args) => {
    await requireManage(ctx);
    if (args.customerNumbers.length > MAX_CHUNK) {
      throw invalid(`Höchstens ${MAX_CHUNK} Nummern je Teil.`);
    }
    const imp = await openImport(ctx, args.importId, "prio");
    let hits = 0;
    let missing = 0;
    for (const key of new Set(args.customerNumbers.map(customerKey).filter(Boolean))) {
      const row = await ctx.db
        .query("onboardingCases")
        .withIndex("by_key", (q) => q.eq("customerKey", key))
        .first();
      if (!row) {
        missing++;
        continue;
      }
      if (!row.prio) await ctx.db.patch(row._id, { prio: true, updatedAt: Date.now() });
      hits++;
    }
    await ctx.db.patch(imp._id, {
      rows: imp.rows + args.customerNumbers.length,
      prioHits: imp.prioHits + hits,
      missing: imp.missing + missing,
    });
    return { hits, missing };
  },
});

/** Closes an import. After a report, open cases it didn't list are flagged
 * "nicht mehr im Report" (kept, not deleted). */
export const importFinish = userMutation({
  args: { importId: v.id("onboardingImports") },
  handler: async (ctx, args) => {
    await requireManage(ctx);
    return await finishImport(ctx, args.importId);
  },
});

async function finishImport(ctx: MutationCtx, importId: Id<"onboardingImports">) {
  const imp = await ctx.db.get(importId);
  if (!imp || imp.finishedAt !== undefined) {
    throw invalid("Import nicht gefunden oder schon abgeschlossen.");
  }
  let missing = imp.missing;
  if (imp.kind === "report") {
    if (imp.rows === 0) throw invalid("Der Report enthielt keine Fälle.");
    // 11.12.2026: alle Fälle in einem Durchlauf lesen und ändern lief nach
    // der Störung (04.–11.12.) ins Zeit-/Lese-Limit. „Fehlt im Report“ wird
    // jetzt in Teilen markiert; die Zahl im Import-Log wächst dabei mit.
    missing = 0;
    await ctx.scheduler.runAfter(0, internal.performance.onboarding.markMissingBatch, {
      importId: imp._id,
      cursor: null,
    });
  }
  await ctx.db.patch(imp._id, { finishedAt: Date.now(), missing });
  const fresh = await ctx.db.get(imp._id);
  return {
    kind: imp.kind,
    rows: fresh!.rows,
    created: fresh!.created,
    updated: fresh!.updated,
    missing,
    prioHits: fresh!.prioHits,
  };
}

// The Onboarding report uploaded on the Performance page of the cockpit's
// dashboard (Jörg, 17.11.): the upload action runs it through these – the
// same as the cockpit's own import, with the uploader's name.

/** Whether a Performance dashboard is the one linked to the cockpit. */
export const isCockpitDashboard = internalQuery({
  args: { companyId: v.id("companies") },
  handler: async (ctx, { companyId }) => !!(await ctx.db.get(companyId))?.onboardingCockpit,
});

export const serverImportStart = internalMutation({
  args: { fileName: v.string(), byName: v.string() },
  handler: async (ctx, args) =>
    await startImport(ctx, { name: args.byName }, { kind: "report", fileName: args.fileName }),
});

export const serverImportChunk = internalMutation({
  args: reportChunkArgs,
  handler: async (ctx, args) => await applyReportChunk(ctx, args),
});

export const serverImportFinish = internalMutation({
  args: { importId: v.id("onboardingImports") },
  handler: async (ctx, args) => await finishImport(ctx, args.importId),
});

const MISSING_BATCH = 300;

/** „Nicht mehr im Report“ für einen abgeschlossenen Report-Import, in Teilen. */
export const markMissingBatch = internalMutation({
  args: {
    importId: v.id("onboardingImports"),
    cursor: v.union(v.string(), v.null()),
  },
  handler: async (ctx, { importId, cursor }) => {
    const imp = await ctx.db.get(importId);
    if (!imp) return;
    // A newer report import decides what is missing – stop this one.
    const latest = (await ctx.db.query("onboardingImports").order("desc").take(50)).find(
      (i) => i.kind === "report",
    );
    if (latest && latest._id !== importId) return;
    const page = await ctx.db
      .query("onboardingCases")
      .paginate({ cursor, numItems: MISSING_BATCH });
    let missing = 0;
    for (const row of page.page) {
      if (row.lastImportId === imp._id || row.archivedAt) continue;
      // Entered by hand and never in a report: nothing to miss.
      if (row.manual && !row.lastImportId) continue;
      if (row.inReport) await ctx.db.patch(row._id, { inReport: false, updatedAt: Date.now() });
      missing++;
    }
    await ctx.db.patch(imp._id, { missing: imp.missing + missing });
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.performance.onboarding.markMissingBatch, {
        importId,
        cursor: page.continueCursor,
      });
    }
  },
});

/** Entry kinds whose note someone typed (not system lines like "Verteilung"). */
const NOTE_KINDS = new Set(["note", "email", "reached", "not_reached", "outcome"]);

/**
 * Once (11.12.2026): puts each open case's latest typed note from its log
 * onto the case, so it shows under the customer number again. Cases
 * without a typed note keep what they have. Runs in parts:
 *   npx convex run --prod performance/onboarding:backfillLastNotes '{}'
 */
export const backfillLastNotes = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, { cursor }) => {
    const page = await ctx.db
      .query("onboardingCases")
      .paginate({ cursor: cursor ?? null, numItems: 200 });
    for (const r of page.page) {
      if (r.archivedAt) continue;
      const recent = await ctx.db
        .query("onboardingContacts")
        .withIndex("by_case", (q) => q.eq("caseId", r._id))
        .order("desc")
        .take(100);
      const hit = recent.find((c) => c.note?.trim() && NOTE_KINDS.has(c.kind));
      const note = hit?.note?.trim().slice(0, 2000);
      if (note && note !== r.note) await ctx.db.patch(r._id, { note });
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.performance.onboarding.backfillLastNotes, {
        cursor: page.continueCursor,
      });
    }
  },
});

// ------------------------------------------------------------- cleanup
//
// 04.12.2026: "KI_Opp_Reportall" (34.489 Zeilen, Opportunity-Report) wurde
// auf dem Onboarding-Dashboard hochgeladen und legte ~32.000 Schein-Fälle an.
// Seitdem liest die Admin-Liste > 16 MB (Convex-Limit) → Cockpit stürzt ab,
// und jeder Report-Import bricht im Abschluss ab.
//
// Löscht nur Fälle, die (a) während eines solchen Fehl-Imports angelegt
// wurden, (b) seither in keinem anderen Import vorkamen, (c) niemandem
// zugewiesen sind und (d) weder Kontakt-Verlauf noch Case haben.
// Läuft in Teilen weiter; `dryRun: true` zählt nur.
//   npx convex run --prod performance/onboarding:cleanupWrongImport '{"dryRun":true}'

const WRONG_IMPORT_RE = /opp_report|lead_report/i;
const CLEANUP_BATCH = 400;

export const cleanupWrongImport = internalMutation({
  args: {
    dryRun: v.boolean(),
    cursor: v.optional(v.union(v.string(), v.null())),
    deleted: v.optional(v.number()),
    kept: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ deleted: number; kept: number; done: boolean }> => {
    const bad = (await ctx.db.query("onboardingImports").order("desc").take(200)).filter(
      (i) => i.kind === "report" && WRONG_IMPORT_RE.test(i.fileName),
    );
    if (bad.length === 0) return { deleted: 0, kept: 0, done: true };
    const badIds = new Set<string>(bad.map((i) => i._id));
    const from = Math.min(...bad.map((i) => i.startedAt));
    const until = Math.max(...bad.map((i) => i.startedAt)) + 60 * 60 * 1000;

    const page = await ctx.db
      .query("onboardingCases")
      .withIndex("by_creation_time", (q) => q.gte("_creationTime", from).lt("_creationTime", until))
      .paginate({ cursor: args.cursor ?? null, numItems: CLEANUP_BATCH });

    let deleted = args.deleted ?? 0;
    let kept = args.kept ?? 0;
    for (const r of page.page) {
      if (!r.lastImportId || !badIds.has(r.lastImportId)) continue;
      const touched =
        !!r.assigneeUserId ||
        !!r.archivedAt ||
        !!r.manual ||
        !!(await ctx.db
          .query("onboardingContacts")
          .withIndex("by_case", (q) => q.eq("caseId", r._id))
          .first()) ||
        !!(await ctx.db
          .query("onboardingTickets")
          .withIndex("by_case", (q) => q.eq("caseId", r._id))
          .first());
      if (touched) {
        kept++;
        continue;
      }
      if (!args.dryRun) await ctx.db.delete(r._id);
      deleted++;
    }

    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.performance.onboarding.cleanupWrongImport, {
        dryRun: args.dryRun,
        cursor: page.continueCursor,
        deleted,
        kept,
      });
    } else {
      console.info(
        `[onboarding cleanup] ${args.dryRun ? "Probelauf" : "Gelöscht"}: ${deleted}, behalten (bearbeitet/zugewiesen): ${kept}`,
      );
    }
    return { deleted, kept, done: page.isDone };
  },
});
