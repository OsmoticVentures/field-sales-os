/**
 * Carrying one logged activity across the HubSpot boundary as a Note, Call,
 * Meeting or Email. THE ONLY ENGAGEMENT FILER IN THE AGENCY (2026-10-22): the
 * Mac's Python copy (bridges/nutribiotic/hubspot_notes.py) is gone, and every
 * Mac script that files an engagement (clients.py, file_outreach.py, the two
 * Outlook email pulls) calls this through /api/mac/hubspot via
 * bridges/nutribiotic/lib/clientos.py's file_engagement().
 *
 * The body is the touchpoint's own hubspot_summary (the condensed first-person
 * rewrite made once at extraction, touchpoint.ts) with its stated next step as
 * the last line, falling back to the activity's verbatim detail when no
 * touchpoint produced the activity (an email pulled from Outlook).
 *
 * Every person the touchpoint names is attached to the engagement as a
 * HubSpot contact (Juan, 2026-09-29: "hubspot contacts always"): found on the
 * company first, created and linked back to nb_contacts on a true miss.
 *
 * NOT HERE, deliberately: pushing stated business hours, phone or email onto
 * the portal company, and the association-leak auto-detach. Those are
 * enrichment on top of a filed engagement, not the engagement itself.
 *
 * An account with no portal company gets one on a write (ensureCompanyFor,
 * duplicate-checked portal-wide). A dry pass never creates one; it says so
 * with createsCompany: true and still returns the lines it would post.
 */
import "server-only";
import {
  findRecentDuplicateEngagement,
  getAccountForEngagement,
  getActivityById,
  getTouchpointForEngagement,
  linkContactHubspotId,
  listContacts,
  stampActivityEngagementId,
  type Contact,
  type EngagementActivity,
} from "./dal";
import { assertOwnBook, batchRead, HubSpotError, request, type HubspotFeature } from "./hubspot";
import { ensureCompanyFor } from "./hubspot-company";
import { currentUser } from "../../core/user";
import { Held, once } from "../../core/once-server";

export class Blocked extends Error {}

const NOTE_TO_COMPANY = 190;
const NOTE_TO_CONTACT = 202;
const CONTACT_TO_COMPANY = 279;
const CALL_TO_COMPANY = 182;
const CALL_TO_CONTACT = 194;
const MEETING_TO_COMPANY = 188;
const MEETING_TO_CONTACT = 200;
const EMAIL_TO_COMPANY = 186;
const EMAIL_TO_CONTACT = 198;

type EngagementType = "NOTE" | "CALL" | "MEETING" | "EMAIL" | "INCOMING_EMAIL";

const ENGAGEMENT_OBJECT: Record<EngagementType, string> = {
  NOTE: "notes",
  CALL: "calls",
  MEETING: "meetings",
  EMAIL: "emails",
  INCOMING_EMAIL: "emails",
};
const ENGAGEMENT_TO_COMPANY: Record<EngagementType, number> = {
  NOTE: NOTE_TO_COMPANY,
  CALL: CALL_TO_COMPANY,
  MEETING: MEETING_TO_COMPANY,
  EMAIL: EMAIL_TO_COMPANY,
  INCOMING_EMAIL: EMAIL_TO_COMPANY,
};
const ENGAGEMENT_TO_CONTACT: Record<EngagementType, number> = {
  NOTE: NOTE_TO_CONTACT,
  CALL: CALL_TO_CONTACT,
  MEETING: MEETING_TO_CONTACT,
  EMAIL: EMAIL_TO_CONTACT,
  INCOMING_EMAIL: EMAIL_TO_CONTACT,
};

const CALL_DISPOSITION_CONNECTED = "f240bbac-87c9-4f6e-bf70-924b57d47db7";
const CALL_DISPOSITION_NO_ANSWER = "73a0d17f-1163-4015-bdd5-ec830791da20";
const CALL_DISPOSITION: Record<string, string> = {
  reached: CALL_DISPOSITION_CONNECTED,
  no_decision_maker: CALL_DISPOSITION_CONNECTED,
  closed: CALL_DISPOSITION_CONNECTED,
  declined: CALL_DISPOSITION_CONNECTED,
  reschedule: CALL_DISPOSITION_CONNECTED,
  left_sample: CALL_DISPOSITION_CONNECTED,
  no_answer: CALL_DISPOSITION_NO_ANSWER,
};

// A visit Juan reports already happened, so COMPLETED is the default. `declined`
// is NOT a no-show: the buyer was there and said no (2026-10-19, HQ's meetings
// report dropped four real visits that were filed as NO_SHOW).
const MEETING_OUTCOME: Record<string, string> = { reschedule: "RESCHEDULED" };
const DEFAULT_MEETING_OUTCOME = "COMPLETED";

const OUTCOME_LABEL: Record<string, string> = {
  reached: "reached the person we came for",
  no_decision_maker: "decision maker not available",
  closed: "closed",
  declined: "declined",
  reschedule: "to be rescheduled",
  no_answer: "no answer",
  left_sample: "sample left",
};

const KIND_LABEL: Record<string, string> = {
  visit: "Visit",
  call: "Call",
  text: "Text",
  email_out: "Email sent",
  email_in: "Email received",
  linkedin: "LinkedIn",
  newsletter: "Newsletter",
  meeting: "Meeting",
  note: "Note",
  order: "Order",
  sample_drop: "Sample drop",
  staff_training: "Staff training",
  field_note: "Field note",
};

/** Kinds that must never reach the shared portal. Mirrors
 *  nutribiotic/config/hubspot_fields.json's activity_kind_map: "field_note"
 *  is listed as null there and refused here before the map is even read. */
const NEVER_FILED = new Set(["field_note"]);

export function isNeverFiledKind(kind: string): boolean {
  return NEVER_FILED.has(kind);
}

/** activity.kind -> HubSpot engagement type. Ported verbatim from
 *  nutribiotic/config/hubspot_fields.json's engagements.activity_kind_map,
 *  which the source reads dynamically via readConfig(); mirrored as a
 *  constant here since this port has no config-mirroring layer. */
const ACTIVITY_KIND_MAP: Record<string, EngagementType | null> = {
  field_note: null,
  visit: "MEETING",
  meeting: "MEETING",
  call: "CALL",
  text: "NOTE",
  email_out: "EMAIL",
  email_in: "INCOMING_EMAIL",
  linkedin: "NOTE",
  newsletter: "EMAIL",
  note: "NOTE",
  sample_drop: "NOTE",
  staff_training: "MEETING",
  order: "NOTE",
};

export class NeverFiledKindError extends Error {
  constructor(kind: string) {
    super(`${kind} is never filed to HubSpot. It lives in the OS only.`);
    this.name = "NeverFiledKindError";
  }
}

function engagementType(kind: string): EngagementType {
  if (NEVER_FILED.has(kind)) throw new NeverFiledKindError(kind);
  return ACTIVITY_KIND_MAP[kind] ?? "NOTE";
}

function effectiveType(etype: EngagementType): EngagementType {
  return etype in ENGAGEMENT_OBJECT ? etype : "NOTE";
}

function hsTimestamp(activity: EngagementActivity): number {
  const raw = activity.at || activity.logged_at;
  if (!raw) return Date.now();
  return new Date(raw).getTime();
}

/** The dedup marker: an HTML comment, invisible in HubSpot's render, found
 *  by alreadyFiled()'s CONTAINS_TOKEN search. This is the idempotency
 *  layer that catches a POST-succeeded-stamp-failed race. */
const marker = (activityId: number): string => `[nb-activity:${activityId}]`;

/** What an email pulled from Outlook knows that the activity row does not: the
 *  real subject line and the address on the other end. */
export type EmailOverride = { subject?: string | null; to?: string | null; from?: string | null };

function typedProperties(
  otype: EngagementType,
  activity: EngagementActivity,
  body: string,
  plainBody: string,
  OWNER_ID: string,
  email?: EmailOverride,
): Record<string, string | number | null> {
  const ts = hsTimestamp(activity);
  const kind = activity.kind || "";
  const outcome = (activity.outcome || "").trim();
  const title = KIND_LABEL[kind] ?? kind;

  if (otype === "EMAIL" || otype === "INCOMING_EMAIL") {
    return {
      hs_timestamp: ts,
      hs_email_subject: email?.subject?.trim() || title,
      hs_email_html: body,
      hs_email_text: `${plainBody}\n${marker(activity.id)}`,
      hs_email_direction: otype === "INCOMING_EMAIL" ? "INCOMING_EMAIL" : "EMAIL",
      hs_email_status: "SENT",
      hs_email_to_email: email?.to?.trim() || null,
      hs_email_from_email: email?.from?.trim() || null,
      hubspot_owner_id: OWNER_ID,
    };
  }
  if (otype === "CALL") {
    return {
      hs_timestamp: ts,
      hs_call_title: title,
      hs_call_body: body,
      hs_call_direction: activity.direction === "inbound" ? "INBOUND" : "OUTBOUND",
      hs_call_status: "COMPLETED",
      hs_call_disposition: CALL_DISPOSITION[outcome] ?? null,
      hubspot_owner_id: OWNER_ID,
    };
  }
  if (otype === "MEETING") {
    const end = ts + 30 * 60 * 1000;
    return {
      hs_timestamp: ts,
      hs_meeting_title: title,
      hs_meeting_body: body,
      hs_meeting_start_time: ts,
      hs_meeting_end_time: end,
      hs_meeting_outcome: MEETING_OUTCOME[outcome] ?? DEFAULT_MEETING_OUTCOME,
      hubspot_owner_id: OWNER_ID,
    };
  }
  return { hs_timestamp: ts, hs_note_body: body, hubspot_owner_id: OWNER_ID };
}

type MatchedPerson = { contact: Contact; person: ParsedPerson | null };
type ParsedPerson = {
  first_name?: string | null;
  last_name?: string | null;
  title?: string | null;
  email?: string | null;
  phone?: string | null;
};

/** Matching only, against contacts already in nb_contacts. A person named
 *  in the note who is not already on file is a finding surfaced by the
 *  touchpoint filing itself, not created here (see the file header). */
function matchPeople(
  contacts: Contact[],
  activity: EngagementActivity,
  parsed: { people?: ParsedPerson[] } | null,
): { matched: MatchedPerson[]; unmatched: ParsedPerson[] } {
  const key = (first?: string | null, last?: string | null) =>
    `${(first ?? "").trim().toLowerCase()} ${(last ?? "").trim().toLowerCase()}`.trim();
  const byName = new Map(contacts.map((c) => [key(c.first_name, c.last_name), c]));
  const byEmail = new Map(contacts.filter((c) => c.email).map((c) => [(c.email as string).trim().toLowerCase(), c]));

  const matched: MatchedPerson[] = [];
  const unmatched: ParsedPerson[] = [];

  if (activity.contact_id) {
    const hit = contacts.find((c) => c.id === activity.contact_id);
    if (hit) matched.push({ contact: hit, person: null });
  }

  for (const p of parsed?.people ?? []) {
    const em = (p.email ?? "").trim().toLowerCase();
    let hit = em ? byEmail.get(em) : undefined;
    if (!hit) {
      const k = key(p.first_name, p.last_name);
      if (k) hit = byName.get(k);
    }
    if (!hit) {
      unmatched.push(p);
      continue;
    }
    const already = matched.find((m) => m.contact.id === hit!.id);
    if (already) already.person = already.person ?? p;
    else matched.push({ contact: hit, person: p });
  }
  return { matched, unmatched };
}

/** Give every matched OS contact a live HubSpot contact: reuse one already on
 *  the company (same first name, and same last name when both have one),
 *  otherwise create it associated to the company, then stamp the id back on
 *  nb_contacts so the next note matches instead of duplicating. A nameless
 *  person is never created. Company scope is asserted by the caller. */
async function ensureHubspotContacts(companyId: string, matched: MatchedPerson[], feature: HubspotFeature): Promise<void> {
  const missing = matched.filter((m) => !m.contact.hubspot_contact_id);
  if (missing.length === 0) return;

  const assoc = await request<{ results?: Array<{ toObjectId?: number | string }> }>({
    method: "GET",
    path: `/crm/v4/objects/companies/${companyId}/associations/contacts?limit=500`,
    entity: "contacts",
    operation: "list_company_contacts",
  });
  const ids = (assoc.results ?? []).map((r) => String(r.toObjectId)).filter(Boolean);
  const live = ids.length ? await batchRead("contacts", ids, ["firstname", "lastname"]) : [];
  const norm = (v?: string | null) => (v ?? "").trim().toLowerCase();

  for (const m of missing) {
    const c = m.contact;
    const first = norm(c.first_name);
    const last = norm(c.last_name);
    if (!first && !last) continue;
    const hit = live.find(
      (l) => norm(l.properties?.firstname) === first && (!last || !norm(l.properties?.lastname) || norm(l.properties?.lastname) === last),
    );
    let hid = hit?.id ?? null;
    if (!hid) {
      const props = Object.fromEntries(
        Object.entries({
          firstname: c.first_name,
          lastname: c.last_name,
          jobtitle: c.title,
          email: c.email,
          phone: c.phone,
        }).filter(([, v]) => v),
      );
      try {
        const res = await request<{ id?: string }>({
          method: "POST",
          path: "/crm/v3/objects/contacts",
          body: {
            properties: props,
            associations: [{ to: { id: companyId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: CONTACT_TO_COMPANY }] }],
          },
          entity: "contacts",
          operation: "create",
          feature,
        });
        hid = res.id ?? null;
      } catch (e) {
        // HubSpot refuses a duplicate email and names the contact that owns it
        // (it just is not on this company). Reuse that contact.
        const existing = e instanceof HubSpotError && e.status === 409 ? /Existing ID: (\d+)/.exec(e.body)?.[1] : undefined;
        if (!existing) throw e;
        hid = existing;
      }
    }
    if (hid) {
      await linkContactHubspotId(c.id, hid);
      c.hubspot_contact_id = hid;
    }
  }
}

function noteLines(
  activity: EngagementActivity,
  matched: MatchedPerson[],
  etype: EngagementType,
  otype: EngagementType,
  hubspotSummary: string | null,
  nextStep: string | null,
): string[] {
  const kind = activity.kind || "note";
  const when = (activity.at || "").slice(0, 16).replace("T", " ");
  let head = when ? `${KIND_LABEL[kind] ?? kind} · ${when}` : (KIND_LABEL[kind] ?? kind);
  if (otype !== etype) head += ` · would be logged as ${etype}, filed as NOTE (not built yet)`;

  const lines = [head];

  const outcome = (activity.outcome || "").trim();
  if (outcome) lines.push(`Outcome: ${OUTCOME_LABEL[outcome] ?? outcome}`);

  const body = (hubspotSummary || "").trim() || (activity.detail || "").trim();
  if (body) {
    lines.push("");
    lines.push(body);
  }

  const names = matched
    .map((m) => {
      const n = [m.contact.first_name, m.contact.last_name].filter(Boolean).join(" ").trim();
      if (!n) return null;
      return m.contact.title ? `${n} (${m.contact.title})` : n;
    })
    .filter((n): n is string => Boolean(n));
  if (names.length > 0) {
    lines.push("");
    lines.push(`Spoke with: ${names.join(", ")}`);
  }

  const step = (nextStep || "").trim();
  if (step) {
    lines.push("");
    lines.push(`Next step: ${step}`);
  }

  return lines;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function noteBody(lines: string[], activityId: number): string {
  return lines.map(escapeHtml).join("<br>") + `<!--${marker(activityId)}-->`;
}

/** Best-effort search for an engagement already carrying this activity's
 *  marker: catches the POST-succeeded-stamp-failed window. */
async function alreadyFiled(activityId: number, otype: EngagementType): Promise<string | null> {
  const objectType = ENGAGEMENT_OBJECT[otype];
  const bodyProp =
    otype === "CALL" ? "hs_call_body" : otype === "MEETING" ? "hs_meeting_body" : otype === "EMAIL" || otype === "INCOMING_EMAIL" ? "hs_email_text" : "hs_note_body";
  try {
    const res = await request<{ results?: Array<{ id: string; properties?: Record<string, string | null> }> }>({
      method: "POST",
      path: `/crm/v3/objects/${objectType}/search`,
      body: {
        limit: 5,
        properties: [bodyProp],
        filterGroups: [{ filters: [{ propertyName: bodyProp, operator: "CONTAINS_TOKEN", value: `*nb-activity:${activityId}*` }] }],
      },
      entity: objectType,
      operation: "search",
    });
    for (const r of res.results ?? []) {
      if ((r.properties?.[bodyProp] ?? "").includes(marker(activityId))) return r.id;
    }
  } catch {
    return null;
  }
  return null;
}

export type EngagementResult = {
  status: "ok";
  activityId: number;
  accountId: string;
  accountName: string;
  kind: string;
  /** The portal company it files onto; null on a dry pass for an account
   *  that has none yet (createsCompany says the write would make one). */
  companyId: string | null;
  createsCompany: boolean;
  otype: EngagementType;
  etype: EngagementType;
  lines: string[];
  matchedNames: string[];
  alreadyFiledId: string | null;
  wrote: boolean;
  noteId: string | null;
};

/** One activity, all the way to a Note/Call/Meeting/Email, or a dry preview
 *  of the same. Every read runs regardless of `write`; only the creates and
 *  the stamp are gated. `feature` says which caller this is (Visit Logger vs
 *  Outbound), so every create POST checks that feature's own flag. `email`
 *  carries the real subject and address of an email pulled from Outlook. */
export async function runEngagement(
  activityId: number,
  opts: { write: boolean; feature: HubspotFeature; email?: EmailOverride },
): Promise<EngagementResult> {
  const activity = await getActivityById(activityId);
  if (!activity) throw new Blocked(`nb_activities has no row with id ${activityId}.`);
  // Seeded rows never cross into a portal another rep and HQ read: there is
  // no telling a seeded visit from a real one once it is there.
  if (activity.origin === "synthetic") {
    throw new Blocked(`activity ${activityId} has origin 'synthetic'. Seeded data never crosses into the shared portal.`);
  }
  // Before any read of the portal and before a company could be created for
  // it: a field note is never customer contact (the 2026-09-02 incident).
  const etype = engagementType(activity.kind || "note");
  const otype = effectiveType(etype);
  if (!activity.account_id) throw new Blocked(`activity ${activityId} has no account_id.`);

  const account = await getAccountForEngagement(activity.account_id);
  if (!account) throw new Blocked(`nb_accounts has no row with id ${activity.account_id}.`);
  const me = await currentUser();
  if ((account.owner_name ?? "") !== me.ownerName) {
    throw new Blocked(`account ${account.id} (${account.name}) is owned by '${account.owner_name || "(unowned)"}', not ${me.ownerName}. Out of scope.`);
  }
  const base = {
    status: "ok" as const, activityId, accountId: account.id, accountName: account.name, kind: activity.kind,
    companyId: account.hubspot_company_id ?? null, createsCompany: !account.hubspot_company_id, otype, etype,
  };

  if (activity.hubspot_engagement_id) {
    return { ...base, lines: [], matchedNames: [], alreadyFiledId: activity.hubspot_engagement_id, wrote: false, noteId: activity.hubspot_engagement_id };
  }

  if (activity.detail) {
    const sibling = await findRecentDuplicateEngagement(account.id, activity.detail, activityId);
    if (sibling) {
      // Not stamped: nb_activities.hubspot_engagement_id is unique and the
      // sibling already holds this id, so copying it onto this row would 409.
      return { ...base, lines: [], matchedNames: [], alreadyFiledId: sibling.hubspot_engagement_id, wrote: false, noteId: sibling.hubspot_engagement_id };
    }
  }

  const contacts = await listContacts(account.id);
  const tp = await getTouchpointForEngagement(activityId);
  const { matched } = matchPeople(contacts, activity, { people: tp.people as ParsedPerson[] });

  const lines = noteLines(activity, matched, etype, otype, tp.hubspotSummary, tp.nextStep);
  const body = noteBody(lines, activityId);
  const matchedNames = matched
    .map((m) => [m.contact.first_name, m.contact.last_name].filter(Boolean).join(" ").trim())
    .filter(Boolean);

  if (!opts.write) {
    return { ...base, lines, matchedNames, alreadyFiledId: null, wrote: false, noteId: null };
  }

  // A logged visit always reaches HubSpot: an account with no company gets
  // one here, duplicate-checked portal-wide (ensureCompanyFor).
  const linkedId = account.hubspot_company_id ?? (await ensureCompanyFor(account.id).catch((e: unknown) => {
    throw new Blocked(e instanceof Error ? e.message : `Could not create a portal company for ${account.name}.`);
  }));

  const scope = await assertOwnBook([linkedId]);
  if (!scope.allowed.includes(linkedId)) {
    const dropped = scope.dropped.find((d) => d.id === linkedId);
    throw new Blocked(`portal company ${linkedId} (${account.name}) has hubspot_owner_id ${dropped?.owner ?? "(none)"}, not ${me.ownerName}'s ${me.ownerId}. DROPPED, nothing written.`);
  }
  // A company merged in the portal files to the record it was merged into.
  const companyId = scope.survivor[linkedId] ?? linkedId;

  // ONE WRITER PER ACTIVITY (core/once.ts). The marker search below cannot
  // see a record HubSpot created a second ago (its search index lags), so two
  // filings of the same activity at once, a Visit-screen retry racing the
  // outbox's refile, would both POST. The claim lets exactly one through; the
  // other waits for its note id, or reports it still filing, and never writes.
  let filed: { noteId: string; wrote: boolean };
  try {
    ({ result: filed } = await once(`hubspot:engagement:${activityId}`, async () => {
      await ensureHubspotContacts(companyId, matched, opts.feature);
      const contactIds = matched.map((m) => m.contact.hubspot_contact_id).filter((v): v is string => Boolean(v));

      const dup = await alreadyFiled(activityId, otype);
      let noteId: string;
      if (dup) {
        noteId = dup;
      } else {
        const assoc = [
          { to: { id: companyId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: ENGAGEMENT_TO_COMPANY[otype] }] },
          ...contactIds.map((cid) => ({ to: { id: cid }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: ENGAGEMENT_TO_CONTACT[otype] }] })),
        ];
        const props = typedProperties(otype, activity, body, lines.join("\n"), me.ownerId, opts.email);
        const writeProps = Object.fromEntries(Object.entries(props).filter(([, v]) => v !== null));
        const res = await request<{ id?: string }>({
          method: "POST",
          path: `/crm/v3/objects/${ENGAGEMENT_OBJECT[otype]}`,
          body: { properties: writeProps, associations: assoc },
          entity: ENGAGEMENT_OBJECT[otype],
          operation: "create",
          feature: opts.feature,
        });
        if (!res.id) throw new Blocked(`HubSpot accepted the ${otype.toLowerCase()} but returned no id; refusing to stamp.`);
        noteId = res.id;
      }

      await stampActivityEngagementId(activityId, noteId);
      return { noteId, wrote: !dup };
    }));
  } catch (e) {
    if (!(e instanceof Held)) throw e;
    const now = await getActivityById(activityId);
    if (!now?.hubspot_engagement_id) throw new Blocked("Still being filed to HubSpot.");
    filed = { noteId: now.hubspot_engagement_id, wrote: false };
  }
  return { ...base, companyId, lines, matchedNames, alreadyFiledId: filed.wrote ? null : filed.noteId, wrote: filed.wrote, noteId: filed.noteId };
}

/** The same HubSpot record, rewritten from the read (migration 0115): a note
 *  filed raw by the server carries his own words; once the Mac's read has
 *  enriched the activity, its body, outcome and people are put on that one
 *  record. Never a create: an activity with no record yet is left to the
 *  regular filing, which will build the enriched body on its own. */
export async function refreshEngagement(activityId: number, feature: HubspotFeature = "visit"): Promise<{ updated: boolean; noteId: string | null }> {
  const activity = await getActivityById(activityId);
  if (!activity?.hubspot_engagement_id) return { updated: false, noteId: null };
  if (activity.origin === "synthetic") throw new Blocked(`activity ${activityId} is seeded data; it never crosses into the portal.`);
  const etype = engagementType(activity.kind || "note");
  const account = await getAccountForEngagement(activity.account_id);
  if (!account?.hubspot_company_id) throw new Blocked(`activity ${activityId} has no portal company.`);
  const me = await currentUser();
  if ((account.owner_name ?? "") !== me.ownerName) throw new Blocked(`account ${account.id} is not in ${me.ownerName}'s book.`);
  const scope = await assertOwnBook([account.hubspot_company_id]);
  if (!scope.allowed.includes(account.hubspot_company_id)) throw new Blocked(`portal company ${account.hubspot_company_id} is not in ${me.ownerName}'s book.`);

  // The record keeps the type it was filed as; only its words and people change.
  const id = activity.hubspot_engagement_id;
  const objectType = await recordTypeOf(id, effectiveType(etype));
  const otype = (Object.keys(ENGAGEMENT_OBJECT) as EngagementType[]).find((t) => ENGAGEMENT_OBJECT[t] === objectType) ?? "NOTE";
  const contacts = await listContacts(account.id);
  const tp = await getTouchpointForEngagement(activityId);
  const { matched } = matchPeople(contacts, activity, { people: tp.people as ParsedPerson[] });
  await ensureHubspotContacts(scope.survivor[account.hubspot_company_id] ?? account.hubspot_company_id, matched, feature);
  const lines = noteLines(activity, matched, etype, otype, tp.hubspotSummary, tp.nextStep);
  const props = typedProperties(otype, activity, noteBody(lines, activityId), lines.join("\n"), me.ownerId);
  const body = Object.fromEntries(Object.entries(props).filter(([k, v]) => v !== null && k !== "hubspot_owner_id"));
  await request({ method: "PATCH", path: `/crm/v3/objects/${objectType}/${id}`, body: { properties: body }, entity: objectType, operation: "update", feature });
  const contactIds = (await listContacts(account.id))
    .filter((c) => matched.some((m) => m.contact.id === c.id))
    .map((c) => c.hubspot_contact_id)
    .filter((v): v is string => Boolean(v));
  for (const cid of contactIds) {
    await request({
      method: "PUT",
      path: `/crm/v4/objects/${objectType}/${id}/associations/default/contacts/${cid}`,
      entity: objectType,
      operation: "associate",
      feature,
    }).catch(() => null);
  }
  return { updated: true, noteId: id };
}

/** Which object a record id lives under: the type the activity's kind maps to
 *  first, then the others. A raw visit filed as a meeting stays a meeting. */
async function recordTypeOf(id: string, guess: EngagementType): Promise<string> {
  const order = [ENGAGEMENT_OBJECT[guess], ...new Set(Object.values(ENGAGEMENT_OBJECT))].filter((v, i, a) => a.indexOf(v) === i);
  for (const objectType of order) {
    try {
      await request({ method: "GET", path: `/crm/v3/objects/${objectType}/${id}?properties=hs_timestamp`, entity: objectType, operation: "read", retries: 1 });
      return objectType;
    } catch {
      /* not this type */
    }
  }
  throw new Blocked(`HubSpot record ${id} was not found.`);
}

/** The canary's HubSpot step (bridges/nutribiotic/note_canary.py): the latest
 *  real record filed from his book, read back from the portal by id. A read
 *  only: the shared portal never gets a test record. */
export async function readBackLatestEngagement(activityId: number): Promise<{ id: string; objectType: string; hasMarker: boolean }> {
  const activity = await getActivityById(activityId);
  if (!activity?.hubspot_engagement_id) throw new Blocked(`activity ${activityId} has no HubSpot record.`);
  const etype = engagementType(activity.kind || "note");
  const objectType = await recordTypeOf(activity.hubspot_engagement_id, effectiveType(etype));
  const prop = objectType === "calls" ? "hs_call_body" : objectType === "meetings" ? "hs_meeting_body" : objectType === "emails" ? "hs_email_html" : "hs_note_body";
  const res = await request<{ id?: string; properties?: Record<string, string | null> }>({
    method: "GET",
    path: `/crm/v3/objects/${objectType}/${activity.hubspot_engagement_id}?properties=${prop}`,
    entity: objectType,
    operation: "read",
  });
  return { id: res.id ?? activity.hubspot_engagement_id, objectType, hasMarker: (res.properties?.[prop] ?? "").includes(marker(activityId)) };
}

/** Two kinds that file as the same HubSpot record type (a visit and a meeting
 *  are both meetings): the read may move a raw note between them, never
 *  across, since a filed record cannot change its type. */
export function sameRecordType(a: string, b: string): boolean {
  if (NEVER_FILED.has(a) || NEVER_FILED.has(b)) return false;
  return effectiveType(engagementType(a)) === effectiveType(engagementType(b));
}

/** A raw-filed note its read says was a note to self: the record leaves the
 *  shared portal (archived, HubSpot's own recycle bin), scoped to his book. */
export async function archiveEngagement(activityId: number, feature: HubspotFeature = "visit"): Promise<string | null> {
  const activity = await getActivityById(activityId);
  const id = activity?.hubspot_engagement_id;
  if (!activity || !id) return null;
  const account = await getAccountForEngagement(activity.account_id);
  const me = await currentUser();
  if (!account || (account.owner_name ?? "") !== me.ownerName) throw new Blocked(`activity ${activityId} is not in ${me.ownerName}'s book.`);
  const objectType = await recordTypeOf(id, effectiveType(ACTIVITY_KIND_MAP[activity.kind] ?? "NOTE"));
  await request({ method: "DELETE", path: `/crm/v3/objects/${objectType}/${id}`, entity: objectType, operation: "archive", feature });
  return id;
}
