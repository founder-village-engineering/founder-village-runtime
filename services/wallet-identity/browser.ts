import { getWallets } from "@wallet-standard/app";
import type { Wallet } from "@wallet-standard/base";
import type { StandardConnectFeature } from "@wallet-standard/features";
import type {
  SolanaSignInFeature,
  SolanaSignInInput,
  SolanaSignMessageFeature,
} from "@solana/wallet-standard-features";
import { createSignInMessage } from "@solana/wallet-standard-util";
import bs58 from "bs58";
import { walletCopy } from "./copy.ts";

type SolanaFeatures = Partial<
  SolanaSignInFeature & SolanaSignMessageFeature & StandardConnectFeature
>;
const walletFeatures = (wallet: Wallet) => wallet.features as SolanaFeatures;
const form = document.querySelector<HTMLFormElement>("#wallet-form")!;
const cancelForm = document.querySelector<HTMLFormElement>("#cancel-form")!;
const cancel = cancelForm.querySelector<HTMLButtonElement>("button")!;
const choices = document.querySelector<HTMLSelectElement>("#wallets")!;
const sign = document.querySelector<HTMLButtonElement>("#sign")!;
const status = document.querySelector<HTMLParagraphElement>("#status")!;
const copy =
  walletCopy[document.documentElement.lang === "en" ? "en" : "pt-BR"];
const input = JSON.parse(form.dataset.input!) as SolanaSignInInput & {
  domain: string;
};
const wallets = getWallets();
let options: readonly Wallet[] = [];
let signing = false;

function renderWallets() {
  if (signing) return;
  const selected = options[Number(choices.value)];
  options = wallets.get().filter((wallet) => {
    const features = walletFeatures(wallet);
    return (
      wallet.chains.some((chain) => chain.startsWith("solana:")) &&
      (features["solana:signIn"] ||
        (features["standard:connect"] && features["solana:signMessage"]))
    );
  });
  choices.replaceChildren(
    ...options.map(
      (wallet, index) =>
        new Option(wallet.name, String(index), false, wallet === selected),
    ),
  );
  sign.disabled = choices.disabled = options.length === 0;
  status.textContent = options.length ? "" : copy.noWallet;
}

wallets.on("register", renderWallets);
wallets.on("unregister", renderWallets);
renderWallets();

async function submit(values: Record<string, string>) {
  const response = await fetch(location.pathname, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values),
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
  });
  if (!response.ok) throw new Error();
  const { next } = (await response.json()) as { next?: unknown };
  if (
    typeof next !== "string" ||
    !/^\/wallet\/auth\/[A-Za-z0-9_-]{16,128}$/.test(next)
  )
    throw new Error();
  location.assign(next);
}

function busy(value: boolean) {
  signing = value;
  sign.disabled = choices.disabled = cancel.disabled = value;
  if (!value) renderWallets();
}

cancelForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (signing) return;
  busy(true);
  try {
    await submit({ cancel: "1" });
  } catch {
    busy(false);
    status.textContent = copy.invalid;
  }
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const wallet = options[Number(choices.value)];
  if (!wallet || signing) return;
  status.textContent = "";
  busy(true);
  const features = walletFeatures(wallet);
  try {
    let address: string, signature: Uint8Array;
    if (features["solana:signIn"]) {
      const [proof] = await features["solana:signIn"].signIn(input);
      if (!proof) throw new Error();
      address = proof.account.address;
      signature = proof.signature;
    } else {
      const { accounts } = await features["standard:connect"]!.connect();
      const account = accounts.find((entry) =>
        entry.chains.some((chain) => chain.startsWith("solana:")),
      );
      if (!account) throw new Error();
      address = account.address;
      const message = createSignInMessage({ ...input, address });
      const [proof] = await features["solana:signMessage"]!.signMessage({
        account,
        message,
      });
      if (!proof) throw new Error();
      signature = proof.signature;
    }
    await submit({ address, signature: bs58.encode(signature) });
  } catch {
    busy(false);
    status.textContent = copy.failure;
  }
});
