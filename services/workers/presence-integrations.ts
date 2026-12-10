export async function postFaceClock(
  key: string,
  clock: { slug: string; sp_day: string; clock_hhmm: string },
): Promise<number | undefined> {
  const response = await fetch("https://hub.founderhaus.club/api/face/clock", {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      slug: clock.slug,
      date: clock.sp_day,
      at: clock.clock_hhmm,
      action: "in",
    }),
    signal: AbortSignal.timeout(8_000),
  }).catch(() => null);
  return response?.status;
}

export type LumaTier = "nomadic" | "residence" | "fellow";

export function normalizeEmail(raw: string | null) {
  const email = raw?.trim().toLowerCase() ?? "";
  return email.length >= 3 && email.length <= 120 && email.indexOf("@") > 0
    ? email
    : null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

async function luma(key: string, path: string, payload?: object) {
  const url = new URL(`https://public-api.luma.com/v1/${path}`);
  try {
    const response = await fetch(url, {
      method: payload ? "POST" : "GET",
      redirect: "error",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-luma-api-key": key,
      },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(8_000),
    });
    return {
      httpStatus: response.status,
      body: record(await response.json().catch(() => null)),
    };
  } catch {
    return {};
  }
}

async function memberships(key: string, email: string) {
  let cursor: string | undefined;
  const hits: (Record<string, unknown> | undefined)[] = [];
  for (let page = 0; page < 3; page++) {
    const params = new URLSearchParams({
      query: email,
      pagination_limit: "10",
    });
    if (cursor) params.set("pagination_cursor", cursor);
    const { httpStatus, body } = await luma(
      key,
      `calendars/contacts/list?${params}`,
    );
    if (httpStatus !== 200 || !Array.isArray(body?.entries))
      return { httpStatus };
    for (const entry of body.entries) {
      const row = record(entry);
      if (
        typeof row?.email === "string" &&
        row.email.trim().toLowerCase() === email
      )
        hits.push(record(row.membership));
    }
    if (hits.length > 1 || body.has_more !== true) return { httpStatus, hits };
    if (
      typeof body.next_cursor !== "string" ||
      !body.next_cursor ||
      body.next_cursor === cursor
    )
      break;
    cursor = body.next_cursor;
  }
  return { httpStatus: 200 };
}

type GrantResult = {
  status: "pending" | "granted" | "rejected";
  httpStatus?: number;
  lumaMembershipId?: string;
};

export async function grantLuma(
  key: string,
  token: string,
  tier: LumaTier,
  email: string | null,
): Promise<GrantResult> {
  if (!email) return { status: "rejected" };
  const { hits, httpStatus } = await memberships(key, email);
  if (!hits) return { status: "pending", httpStatus };
  if (hits.length > 1) return { status: "rejected", httpStatus };
  const hit = hits[0];
  if (
    typeof hit?.status === "string" &&
    hit.status &&
    hit.status !== "declined"
  ) {
    if (hit.calendar_membership_tier_id !== token)
      return { status: "rejected", httpStatus };
    return {
      status: hit.status === "approved" ? "granted" : "pending",
      httpStatus,
    };
  }
  const added = await luma(key, "memberships/members/add", {
    email,
    membership_tier_id: token,
    ...(tier === "nomadic" || tier === "residence"
      ? { skip_payment: true }
      : {}),
  });
  const status =
    added.httpStatus === 200 && added.body?.status === "approved"
      ? "granted"
      : added.httpStatus === 200 && added.body?.status === "declined"
        ? "rejected"
        : "pending";
  const id = added.body?.membership_id;
  const lumaMembershipId =
    typeof id === "string" && /^[^@\s]{1,80}$/.test(id) ? id : undefined;
  return { status, httpStatus: added.httpStatus, lumaMembershipId };
}

function lumaError(status?: number) {
  return status === undefined
    ? "timeout"
    : status === 200
      ? "lookup_incomplete"
      : `http_${status}`;
}

export async function revokeLuma(
  key: string,
  email: string | null,
): Promise<{ httpStatus?: number; error?: string }> {
  if (!email) return {};
  const { hits, httpStatus } = await memberships(key, email);
  if (!hits) return { httpStatus, error: lumaError(httpStatus) };
  if (hits.length > 1) return { httpStatus, error: "ambiguous" };
  const hit = hits[0];
  if (!hit?.status || hit.status === "declined") return { httpStatus };
  const result = await luma(key, "memberships/members/update-status", {
    user_id: email,
    status: "declined",
  });
  return {
    httpStatus: result.httpStatus,
    error: result.httpStatus === 200 ? undefined : lumaError(result.httpStatus),
  };
}

export async function sendReminder(
  key: string,
  from: string,
  kind: "d7" | "d1",
  reminder: { id: string; email: string; name: string; endsAt: number },
) {
  const name = reminder.name.trim().split(/\s+/)[0]?.slice(0, 80) || "there";
  const date = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Sao_Paulo",
    dateStyle: "medium",
  }).format(reminder.endsAt);
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      "idempotency-key": `presence-reminder/${reminder.id}/${reminder.endsAt}`,
    },
    body: JSON.stringify({
      from,
      to: reminder.email,
      subject:
        kind === "d7"
          ? "Your Founder Haus membership ends in 7 days"
          : "Your Founder Haus membership ends tomorrow",
      text: `Hi ${name},\n\nYour Founder Haus membership ends on ${date}.\n\nRenew before that date to keep your access. After it ends, door access and the Luma membership are removed.\n\nFounder Haus`,
    }),
    signal: AbortSignal.timeout(8_000),
  }).catch(() => null);
  return response?.ok === true;
}
