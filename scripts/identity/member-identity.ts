import { z } from "zod";
import {
  googleProvider,
  solanaProvider,
} from "../../packages/keycloak/providers.ts";
import {
  MEMBER_ACCOUNT_ROLES,
  MEMBER_BROKER_PROFILE,
  memberFirstBrokerFlow,
  memberSessionSettings,
} from "../../packages/keycloak/realm.ts";

export type RealmRequest = (
  path: string,
  method?: "GET" | "POST" | "PUT",
  body?: object,
) => Promise<unknown>;

export async function configureMemberSessions(
  request: RealmRequest,
  apply: boolean,
) {
  const verify = async () => {
    const data = z.record(z.string(), z.unknown()).parse(await request(""));
    return Object.entries(memberSessionSettings).every(
      ([name, value]) => data[name] === value,
    );
  };
  if (await verify()) return;
  if (apply) {
    await request("", "PUT", memberSessionSettings);
    if (await verify()) return;
  }
  throw new Error("Member session settings differ from the release.");
}

export async function configureAccountScopes(
  request: RealmRequest,
  memberId: string,
  apply: boolean,
) {
  const role = z.object({ id: z.uuid(), name: z.string() });
  const [account] = z
    .tuple([z.object({ id: z.uuid() })])
    .parse(await request("/clients?clientId=account"));
  const scopePath = `/clients/${memberId}/scope-mappings/clients/${account.id}`;
  const roles = async () => z.array(role).parse(await request(scopePath));
  const mappings = await roles();
  const missing = MEMBER_ACCOUNT_ROLES.filter(
    (name) => !mappings.some((entry) => entry.name === name),
  );
  if (missing.length && apply) {
    const available = z
      .array(role)
      .parse(await request(`/clients/${account.id}/roles`));
    const wanted = available.filter((entry) => missing.includes(entry.name));
    if (wanted.length !== missing.length)
      throw new Error("Account client roles are unavailable.");
    await request(scopePath, "POST", wanted);
  }
  const saved = missing.length && apply ? await roles() : mappings;
  if (
    saved.length !== MEMBER_ACCOUNT_ROLES.length ||
    saved.some(({ name }) => !MEMBER_ACCOUNT_ROLES.includes(name))
  )
    throw new Error(
      "Member linked-account permissions differ from the release.",
    );
}

export async function configureFirstBrokerFlow(
  request: RealmRequest,
  apply: boolean,
) {
  const flow = memberFirstBrokerFlow;
  const flows = "/authentication/flows";
  const lookup = async () =>
    z
      .array(
        z.object({
          alias: z.string(),
          topLevel: z.boolean(),
          builtIn: z.boolean(),
          providerId: z.string(),
        }),
      )
      .parse(await request(flows))
      .find(({ alias }) => alias === flow.alias);
  let current = await lookup();
  if (!current && apply) {
    await request(flows, "POST", {
      alias: flow.alias,
      topLevel: true,
      builtIn: false,
      providerId: flow.providerId,
    });
    current = await lookup();
  }
  if (
    !current?.topLevel ||
    current.builtIn ||
    current.providerId !== flow.providerId
  )
    throw new Error("Unexpected first sign-in flow for external providers.");

  const path = `${flows}/${encodeURIComponent(flow.alias)}/executions`;
  const list = async () =>
    z
      .array(
        z.object({
          id: z.uuid(),
          level: z.number(),
          requirement: z.string(),
          priority: z.number(),
          providerId: z.string(),
          authenticationConfig: z.uuid().nullish(),
        }),
      )
      .parse(await request(path));
  let entries = await list();
  for (const expected of flow.authenticationExecutions) {
    const find = () =>
      entries.find((entry) => entry.providerId === expected.authenticator);
    let saved = find();
    if (!saved && apply) {
      await request(path + "/execution", "POST", {
        provider: expected.authenticator,
        priority: expected.priority,
      });
      entries = await list();
      saved = find();
    }
    if (
      saved?.requirement === "DISABLED" &&
      apply &&
      saved.priority === expected.priority
    ) {
      await request(path, "PUT", {
        id: saved.id,
        requirement: expected.requirement,
        priority: expected.priority,
      });
      entries = await list();
      saved = find();
    }
    if (
      !saved ||
      saved.level !== 0 ||
      saved.priority !== expected.priority ||
      saved.requirement !== expected.requirement
    )
      throw new Error(
        "Unexpected first sign-in execution for external providers.",
      );
    if ("authenticatorConfig" in expected && expected.authenticatorConfig) {
      if (!saved.authenticationConfig && apply) {
        await request(
          `/authentication/executions/${saved.id}/config`,
          "POST",
          MEMBER_BROKER_PROFILE,
        );
        entries = await list();
        saved = find();
      }
      z.object({
        alias: z.literal(MEMBER_BROKER_PROFILE.alias),
        config: z
          .object({ "update.profile.on.first.login": z.literal("missing") })
          .strict(),
      }).parse(
        await request(
          "/authentication/config/" +
            z.uuid().parse(saved?.authenticationConfig),
        ),
      );
    }
  }
  if (entries.length !== flow.authenticationExecutions.length)
    throw new Error("The external sign-in flow has additional executions.");
}

export async function configureMemberProviders(
  request: RealmRequest,
  origin: string,
  wallet: string,
  google: { clientId: string; clientSecret: string } | undefined,
  apply: boolean,
) {
  const path = "/identity-provider/instances";
  const model = z.object({
    alias: z.string(),
    providerId: z.string(),
    enabled: z.boolean(),
    firstBrokerLoginFlowAlias: z.string().optional(),
    storeToken: z.boolean(),
    trustEmail: z.boolean(),
    linkOnly: z.boolean(),
    hideOnLogin: z.boolean(),
    config: z.record(z.string(), z.string()),
  });
  const list = async () =>
    z.array(z.object({ alias: z.string() })).parse(await request(path));
  const providers = await list();
  const read = async (alias: string) =>
    model.parse(await request(path + "/" + alias));
  const foundGoogle = providers.some(({ alias }) => alias === "google");
  let desiredGoogle = google
    ? googleProvider(google.clientId, google.clientSecret)
    : undefined;
  if (!desiredGoogle && foundGoogle) {
    const previous = await read("google");
    desiredGoogle = googleProvider(
      z.string().min(1).parse(previous.config.clientId),
      "",
    );
  }

  for (const desired of [solanaProvider(origin, wallet), desiredGoogle]) {
    if (!desired) continue;
    const providerPath = path + "/" + desired.alias;
    const previous = providers.some(({ alias }) => alias === desired.alias)
      ? await read(desired.alias)
      : undefined;
    const { config, displayName: _displayName, ...settings } = desired;
    const valid = (value: z.infer<typeof model> | undefined) =>
      value &&
      Object.entries(settings).every(
        ([key, expected]) => value[key as keyof typeof settings] === expected,
      ) &&
      Object.entries(config).every(([key, expected]) =>
        key === "clientSecret"
          ? Boolean(value.config[key])
          : value.config[key] === expected,
      );
    if (
      previous &&
      (previous.providerId !== desired.providerId ||
        previous.config.clientId !== config.clientId)
    )
      throw new Error(
        "A provider alias already belongs to a different OAuth client.",
      );
    if (
      apply &&
      config.clientSecret &&
      (!valid(previous) || desired.alias === "google")
    ) {
      await request(
        previous ? providerPath : path,
        previous ? "PUT" : "POST",
        desired,
      );
      if (valid(await read(desired.alias))) continue;
    }
    if (!valid(previous))
      throw new Error("An external sign-in provider differs from the release.");
  }
  return { google: Boolean(desiredGoogle) };
}
