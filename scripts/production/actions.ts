// The npm dispatcher runs before dependencies have been installed.
const actions = [
  "preflight",
  "init",
  "ssh-pin",
  "bundle-runtime",
  "stage-runtime",
  "stage-runtime-parallel",
  "prepare",
  "apply",
  "apply-runtime",
  "apply-issuer",
];
export const bootstrapUsage =
  "Usage: npm run production:bootstrap -- " + actions.join("|");
export function bootstrapAction(args: string[]) {
  const [action = "prepare", ...extra] = args;
  if (!extra.length && actions.includes(action)) return action;
}
