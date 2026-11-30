import { z } from "zod";
import {
  KEYCLOAK_MEMBER_CLIENT,
  memberRegistration,
} from "../../packages/keycloak/realm.ts";

type RealmRequest = (
  path: string,
  method?: "GET" | "POST" | "PUT",
  body?: object,
) => Promise<unknown>;

const registration = memberRegistration(KEYCLOAK_MEMBER_CLIENT);
const flowSummary = z.object({
  id: z.uuid(),
  alias: z.string(),
  providerId: z.string(),
  builtIn: z.boolean(),
});
const executionSummary = z.object({
  id: z.uuid(),
  level: z.number(),
  requirement: z.string(),
  priority: z.number(),
  displayName: z.string(),
  providerId: z.string().nullish(),
  authenticationConfig: z.uuid().nullish(),
});

export async function configureMemberRegistration(
  request: RealmRequest,
  apply: boolean,
) {
  const expected = registration.settings;
  const readSettings = async () =>
    z
      .object({
        registrationAllowed: z.boolean(),
        registrationFlow: z.string(),
        registrationEmailAsUsername: z.boolean(),
        passwordPolicy: z.string().nullish(),
      })
      .parse(await request(""));
  const settings = await readSettings();
  const ready = (current: typeof settings) =>
    Object.entries(expected).every(
      ([key, value]) => current[key as keyof typeof expected] === value,
    );
  if (
    !ready(settings) &&
    (!apply ||
      settings.registrationAllowed ||
      !["registration", expected.registrationFlow].includes(
        settings.registrationFlow,
      ) ||
      (settings.passwordPolicy &&
        settings.passwordPolicy !== expected.passwordPolicy))
  )
    throw new Error("Unexpected member registration settings.");
  // A client scope with this name would take precedence over the member client.
  const scopes = z
    .array(z.object({ name: z.string() }))
    .parse(await request("/client-scopes"));
  if (scopes.some((scope) => scope.name === KEYCLOAK_MEMBER_CLIENT))
    throw new Error("The member client conflicts with a realm client scope.");

  const flowsPath = "/authentication/flows";
  const readFlows = async () =>
    z.array(flowSummary).parse(await request(flowsPath));
  const top = registration.flows[0]!;
  let found = (await readFlows()).find(({ alias }) => alias === top.alias);
  if (!found && apply && !settings.registrationAllowed) {
    const { authenticationExecutions, ...summary } = top;
    await request(flowsPath, "POST", summary);
    found = (await readFlows()).find(({ alias }) => alias === top.alias);
  }
  if (!found || found.builtIn || found.providerId !== top.providerId)
    throw new Error("The member registration flow is missing or changed.");

  for (const flow of registration.flows) {
    const path =
      flowsPath + "/" + encodeURIComponent(flow.alias) + "/executions";
    const list = async () =>
      z
        .array(executionSummary)
        .parse(await request(path))
        .filter(({ level }) => level === 0);
    let executions = await list();
    for (const entry of flow.authenticationExecutions) {
      const child =
        "flowAlias" in entry
          ? registration.flows.find(({ alias }) => alias === entry.flowAlias)
          : undefined;
      const lookup = () =>
        executions.find((execution) =>
          child
            ? execution.displayName === child.alias
            : execution.providerId === entry.authenticator,
        );
      let actual = lookup();
      if (!actual && apply && !settings.registrationAllowed) {
        await request(path + (child ? "/flow" : "/execution"), "POST", {
          provider: entry.authenticator ?? child?.providerId,
          alias: child?.alias,
          type: child?.providerId,
          priority: entry.priority,
        });
        executions = await list();
        actual = lookup();
      }
      if (!actual || actual.priority !== entry.priority)
        throw new Error(
          "Registration execution " +
            (child?.alias ?? entry.authenticator) +
            " in " +
            flow.alias +
            " expected priority " +
            entry.priority +
            ", found " +
            (actual?.priority ?? "no matching execution") +
            ".",
        );
      if (
        actual.requirement === "DISABLED" &&
        apply &&
        !settings.registrationAllowed
      ) {
        await request(path, "PUT", {
          id: actual.id,
          priority: entry.priority,
          requirement: entry.requirement,
        });
        executions = await list();
        actual = lookup();
      }
      if (
        !actual ||
        actual.requirement !== entry.requirement ||
        (actual.providerId ?? undefined) !== entry.authenticator
      )
        throw new Error("Unexpected member registration execution.");
      if ("authenticatorConfig" in entry && entry.authenticatorConfig) {
        if (
          !actual.authenticationConfig &&
          apply &&
          !settings.registrationAllowed
        ) {
          await request(
            "/authentication/executions/" + actual.id + "/config",
            "POST",
            registration.clientCondition,
          );
          executions = await list();
          actual = lookup();
        }
        if (!actual?.authenticationConfig)
          throw new Error("The member client condition is missing.");
        const condition = z.object({
          alias: z.literal(registration.clientCondition.alias),
          config: z
            .object({
              client_scope: z.literal(KEYCLOAK_MEMBER_CLIENT),
              negate: z.literal("false"),
            })
            .strict(),
        });
        condition.parse(
          await request(
            "/authentication/config/" + actual.authenticationConfig,
          ),
        );
      }
    }
    if (executions.length !== flow.authenticationExecutions.length)
      throw new Error("Unexpected additional member registration executions.");
  }

  if (!ready(settings)) {
    await request("", "PUT", expected);
    if (!ready(await readSettings()))
      throw new Error("Member registration settings were not applied.");
  }
}
