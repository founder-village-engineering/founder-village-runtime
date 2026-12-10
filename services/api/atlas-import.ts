export const ATLAS_STATUSES = [
  "not-contacted",
  "scheduled",
  "met",
  "follow-up",
] as const;
export type AtlasStatus = (typeof ATLAS_STATUSES)[number];
export const ATLAS_ANSWERS = 6;
export const ATLAS_MAX_MEMBERS = 500;
export const ATLAS_MAX_INTROS = 2000;
export const ATLAS_MAX_TEXT = 20_000;
export const ATLAS_MAX_ANSWER = 5_000;

export type AtlasRecord = {
  status: AtlasStatus;
  metDate?: string;
  scheduledAt?: string;
  notes: string;
  discovery: string;
  answers: string[];
  nps?: number;
  checks: Record<string, boolean>;
  updated?: string;
};

export type AtlasImport = {
  exportedAt?: string;
  rows: {
    atlasId: string;
    nameHint: string;
    record: AtlasRecord;
    introOnly?: true;
  }[];
  intros: { atlasA: string; atlasB: string }[];
};

export class AtlasImportError extends Error {}

const slug = /^[a-z0-9][a-z0-9-]{0,80}$/;
const day = /^\d{4}-\d{2}-\d{2}$/;
const localTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function text(value: unknown, field: string, max: number): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string")
    throw new AtlasImportError(`${field} must be text.`);
  if (value.length > max) throw new AtlasImportError(`${field} is too long.`);
  return value.trim();
}

function validDay(value: string) {
  if (!day.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

export function atlasDay(value: unknown, field: string): string | undefined {
  const raw = text(value, field, 20);
  if (!raw) return undefined;
  if (!validDay(raw))
    throw new AtlasImportError(`${field} must be YYYY-MM-DD.`);
  return raw;
}

export function atlasMeeting(
  value: unknown,
  field: string,
): string | undefined {
  const raw = text(value, field, 20);
  if (!raw) return undefined;
  if (
    !localTime.test(raw) ||
    !validDay(raw.slice(0, 10)) ||
    Number(raw.slice(11, 13)) > 23 ||
    Number(raw.slice(14, 16)) > 59
  )
    throw new AtlasImportError(`${field} must be YYYY-MM-DDTHH:MM.`);
  return raw;
}

export function atlasAnswers(value: unknown, field: string): string[] {
  if (value === undefined || value === null)
    return Array(ATLAS_ANSWERS).fill("");
  if (!Array.isArray(value) || value.length > ATLAS_ANSWERS)
    throw new AtlasImportError(
      `${field} must list up to ${ATLAS_ANSWERS} answers.`,
    );
  const answers = value.map((answer, index) =>
    text(answer, `${field}[${index}]`, ATLAS_MAX_ANSWER),
  );
  while (answers.length < ATLAS_ANSWERS) answers.push("");
  return answers;
}

export function atlasNps(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 10
  )
    throw new AtlasImportError(`${field} must be an integer from 0 to 10.`);
  return value;
}

/** Score used by the feedback board: the explicit NPS, else a 0-10 number typed in the Q5 answer. */
export function atlasScore(record: {
  nps?: number;
  answers: string[];
}): number | undefined {
  if (record.nps !== undefined) return record.nps;
  const match = (record.answers[4] ?? "").match(/\b(10|[0-9])\b/);
  return match ? Number(match[1]) : undefined;
}

export function atlasNameHint(atlasId: string) {
  return atlasId
    .split("-")
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(" ");
}

function parseRecord(value: unknown, atlasId: string): AtlasRecord | null {
  if (!isObject(value))
    throw new AtlasImportError(`Entry ${atlasId} must be an object.`);
  const field = (name: string) => `${atlasId}.${name}`;
  const statusRaw = value.status ?? "not-contacted";
  if (
    typeof statusRaw !== "string" ||
    !(ATLAS_STATUSES as readonly string[]).includes(statusRaw)
  )
    throw new AtlasImportError(`${field("status")} is not an Atlas status.`);
  if (value.met !== undefined && typeof value.met !== "boolean")
    throw new AtlasImportError(`${field("met")} must be true or false.`);
  let status = statusRaw as AtlasStatus;
  const metDate = atlasDay(value.metDate, field("metDate"));
  const met = value.met === true || status === "met" || status === "follow-up";
  if (met && (status === "not-contacted" || status === "scheduled"))
    status = "met";
  const checks: Record<string, boolean> = {};
  if (value.checks !== undefined && value.checks !== null) {
    if (!isObject(value.checks))
      throw new AtlasImportError(`${field("checks")} must be an object.`);
    for (const [key, done] of Object.entries(value.checks)) {
      if (!/^\d{1,2}$/.test(key) || typeof done !== "boolean")
        throw new AtlasImportError(`${field("checks")} has an invalid step.`);
      if (done) checks[key] = true;
    }
  }
  const updatedRaw = text(value.updated, field("updated"), 40);
  if (updatedRaw && Number.isNaN(Date.parse(updatedRaw)))
    throw new AtlasImportError(`${field("updated")} must be a date.`);
  const record: AtlasRecord = {
    status,
    metDate: met ? metDate : undefined,
    scheduledAt:
      status === "scheduled"
        ? atlasMeeting(value.scheduledAt, field("scheduledAt"))
        : undefined,
    notes: text(value.notes, field("notes"), ATLAS_MAX_TEXT),
    discovery: text(value.discovery, field("discovery"), ATLAS_MAX_TEXT),
    answers: atlasAnswers(value.answers, field("answers")),
    nps: atlasNps(value.nps, field("nps")),
    checks,
    updated: updatedRaw || undefined,
  };
  const empty =
    record.status === "not-contacted" &&
    !record.notes &&
    !record.discovery &&
    record.answers.every((answer) => !answer) &&
    record.nps === undefined &&
    Object.keys(checks).length === 0;
  return empty ? null : record;
}

/**
 * Validates an Atlas progress export (`fh-atlas-v1` localStorage state, wrapped or raw).
 * Rows carry only the Atlas slug and a display hint; identity is always resolved by an admin.
 */
export function parseAtlasExport(input: string | unknown): AtlasImport {
  let json: unknown = input;
  if (typeof input === "string") {
    try {
      json = JSON.parse(input);
    } catch {
      throw new AtlasImportError("The file is not valid JSON.");
    }
  }
  if (!isObject(json))
    throw new AtlasImportError("The file is not a Founder Haus Atlas export.");
  const wrapped = json.app === "founder-haus-atlas";
  if (wrapped && json.version !== 1)
    throw new AtlasImportError("Unsupported Atlas export version.");
  const state = wrapped ? json.state : json;
  if (!isObject(state) || !isObject(state.m))
    throw new AtlasImportError("The file is not a Founder Haus Atlas export.");
  const exportedAt = wrapped
    ? text(json.exportedAt, "exportedAt", 40) || undefined
    : undefined;
  if (exportedAt && Number.isNaN(Date.parse(exportedAt)))
    throw new AtlasImportError("exportedAt must be a date.");
  const entries = Object.entries(state.m);
  if (entries.length > ATLAS_MAX_MEMBERS)
    throw new AtlasImportError(
      `The export has more than ${ATLAS_MAX_MEMBERS} members.`,
    );
  const rows: AtlasImport["rows"] = [];
  for (const [atlasId, value] of entries) {
    if (!slug.test(atlasId))
      throw new AtlasImportError(
        `Invalid Atlas member id: ${atlasId.slice(0, 40)}`,
      );
    const record = parseRecord(value, atlasId);
    if (record)
      rows.push({ atlasId, nameHint: atlasNameHint(atlasId), record });
  }
  const intros: AtlasImport["intros"] = [];
  if (state.intros !== undefined && state.intros !== null) {
    if (!isObject(state.intros))
      throw new AtlasImportError("intros must be an object.");
    const introEntries = Object.entries(state.intros);
    if (introEntries.length > ATLAS_MAX_INTROS)
      throw new AtlasImportError(
        `The export has more than ${ATLAS_MAX_INTROS} intros.`,
      );
    const seen = new Set<string>();
    for (const [key, made] of introEntries) {
      const [a, b, extra] = key.split("|");
      if (
        extra !== undefined ||
        !a ||
        !b ||
        !slug.test(a) ||
        !slug.test(b) ||
        a === b ||
        typeof made !== "boolean"
      )
        throw new AtlasImportError(`Invalid Atlas intro: ${key.slice(0, 80)}`);
      const [atlasA, atlasB] = a < b ? [a, b] : [b, a];
      if (made && !seen.has(`${atlasA}|${atlasB}`)) {
        seen.add(`${atlasA}|${atlasB}`);
        intros.push({ atlasA, atlasB });
      }
    }
  }
  const staged = new Set(rows.map((row) => row.atlasId));
  for (const atlasId of intros.flatMap((intro) => [
    intro.atlasA,
    intro.atlasB,
  ])) {
    if (staged.has(atlasId)) continue;
    staged.add(atlasId);
    rows.push({
      atlasId,
      nameHint: atlasNameHint(atlasId),
      introOnly: true,
      record: {
        status: "not-contacted",
        notes: "",
        discovery: "",
        answers: Array(ATLAS_ANSWERS).fill(""),
        checks: {},
      },
    });
  }
  return { exportedAt, rows, intros };
}
