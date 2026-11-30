export const walletCopy = {
  "pt-BR": {
    title: "Entrar com uma carteira Solana",
    instructions:
      "Escolha uma carteira e assine a mensagem para confirmar seu endereço.",
    statement:
      "Use esta carteira para entrar no Founder Village. Este pedido confirma seu acesso sem enviar fundos.",
    noWallet:
      "Abra o Founder Village em um navegador com uma carteira Solana compatível.",
    failure:
      "Não foi possível confirmar a carteira. Tente novamente ou volte ao Founder Village.",
    invalid:
      "Esta solicitação expirou. Volte ao Founder Village e tente novamente.",
    select: "Carteira Solana",
    continue: "Assinar mensagem",
    cancel: "Cancelar",
  },
  en: {
    title: "Sign in with a Solana wallet",
    instructions:
      "Choose a wallet and sign the message to confirm your address.",
    statement:
      "Prove you own this wallet to sign in to Founder Village. No transaction will be sent.",
    noWallet:
      "Open Founder Village in a browser with a compatible Solana wallet.",
    failure:
      "We could not verify your wallet. Try again or return to Founder Village.",
    invalid: "This request expired. Return to Founder Village and try again.",
    select: "Solana wallet",
    continue: "Sign message",
    cancel: "Cancel",
  },
} as const;

export type WalletLocale = keyof typeof walletCopy;
