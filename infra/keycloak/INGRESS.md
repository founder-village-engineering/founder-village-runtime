# Identity ingress

Run these commands from the runtime checkout with the enrolled Founder production workstation. Apply establishes a dedicated Cloudflare Tunnel for `id.foundervillage.org`, installs its connector over pinned SSH, verifies its healthy registration, publishes the proxied CNAME and checks that private paths return HTTP 404. Verify also requires the running realm and validates external discovery and its signing keys.

```sh
node --import tsx scripts/identity/ingress.ts apply
node --import tsx scripts/identity/ingress.ts verify
```

The connector reaches the Keycloak origin at `127.0.0.1:18080`. The provider rules allow only the Founder realm discovery, protocol, interactive login and public theme resources. The final rule returns HTTP 404. Keycloak management, the master realm and the administrative console are accessible through their private operator workflow. [Cloudflare Tunnel rule matching](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/)

The workstation extracts cloudflared for the VM architecture from the repository-pinned OCI image. Systemd runs the independent `fv-identity-ingress.service` with a dynamic user and a file-backed connector credential. Reapplying an identical configuration reuses the existing Tunnel, DNS record and service binaries. The account, zone and Tunnel pin are stored in the owner-only `identity-ingress` directory under `FV_PRODUCTION_HOME`. The SSH transport uses the enrolled service credential for the runtime's existing Access route after lockdown. [Systemd connector parameters](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/run-parameters/)
