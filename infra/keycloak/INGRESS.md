# Identity ingress

The public issuer is `https://auth.foundervillage.org/realms/founder-village`. Opening the hostname directly hands the browser to the member app at `https://foundervillage.org/auth/sign-in`. The app starts an authorization request with its own state and S256 PKCE verifier. On migrated installations the old `id.foundervillage.org` root takes visitors to the same entry point.

The production activation workflow coordinates the following steps on the enrolled workstation. Use `prepare` to publish the new proxied DNS record while preserving any active legacy protocol routes. It adopts only the pinned dedicated Tunnel and refuses conflicting records or routes. After the signed identity host, runtime consumers and Pages configuration are ready, `apply` enables the root handoff and closes legacy protocol routes. Repeating `prepare` after cutover preserves that final state. A fresh installation publishes only the canonical hostname.

```sh
node --import tsx scripts/identity/ingress.ts prepare
# The activation workflow deploys the identity host and updates the relying parties here.
node --import tsx scripts/identity/ingress.ts apply
node --import tsx scripts/identity/ingress.ts verify
```

The connector reaches Keycloak at `127.0.0.1:18080` for the Founder realm discovery, protocol, interactive login and public theme resources. An exact root rule uses a separate loopback Caddy listener at `127.0.0.1:18081`. It accepts GET and HEAD, redirects to a fixed address, and discards the incoming query. The final Tunnel rule returns HTTP 404. Verify checks the handoff, issuer, signing keys, and private-path denials through public HTTPS. [Handoff configuration](handoff.Caddyfile) · [Cloudflare Tunnel rule matching](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/)

The canonical hostname also routes the Google and Solana broker login and callback paths and the bearer-authenticated linked-account list to Keycloak. Solana's authorization, interaction, token, key and static asset paths use the wallet issuer at `127.0.0.1:18082`. Keycloak management and the rest of the account console stay behind the private operator boundary.

The workstation extracts cloudflared for the VM architecture from the repository-pinned OCI image. Systemd runs the independent `fv-identity-ingress.service` with a dynamic user and a file-backed connector credential. Reapplying an identical configuration reuses the existing Tunnel, DNS record and service binaries. The account, zone and Tunnel pin are stored in the owner-only `identity-ingress` directory under `FV_PRODUCTION_HOME`. The SSH transport uses the enrolled service credential for the runtime's existing Access route after lockdown. [Systemd connector parameters](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/run-parameters/)
