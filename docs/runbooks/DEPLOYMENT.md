# Release and rollback

> **Public-repository safety:** This repository is public. Be 100% careful never to commit,
> paste, log, or otherwise expose secrets, API keys, access tokens, passwords, private keys,
> credentials, unredacted environment values, production data, or other non-public information.
> Use placeholders and approved secret stores, inspect staged changes before every commit, and
> immediately rotate anything that may have been exposed.

## Build and sign on the workstation

One release targets one Linux architecture. The Helsinki CX23 uses `amd64`. The builder requires a local Docker Engine, the locked checkout, Git, Gitleaks and OpenSSH. It compiles the Rust CLI, native Node runtime and dependencies, and TypeScript services locally. It exports the runtime images, including the pinned Vaultwarden image, and scans the application image. The signed manifest binds the exact architecture, image identities, application SBOM, checkout, CLI and host files. The install transfers an offline bundle over pinned SSH. [Docker multi-platform builds](https://docs.docker.com/build/building/multi-platform/)

Keep a dedicated release-signing key on the workstation or in its SSH agent. Verify the public key fingerprint through an independent trusted channel. Keep a single trusted public line in a separate operator-controlled file outside both the checkout and the release directory, using this form with the actual Ed25519 public key. [OpenSSH allowed signers](https://man.openbsd.org/ssh-keygen#ALLOWED_SIGNERS)

```text
founder-village-release namespaces="fv-release-v3" ssh-ed25519 <base64-public-key>
```

Use a new output path in an operator-owned private directory and an audited clean checkout. A passphrase-protected private key can stay in the SSH agent while the build references its public file. An explicit local test build from a dirty checkout uses `--allow-dirty` and records a separate content-derived revision.

```sh
npm ci
npm run release:local -- --arch amd64 --out "$release_dir" \
  --signing-key "$signing_key" --allowed-signers "$allowed_signers"
```

Verify a new or cached bundle offline against the current clean checkout. Use the architecture of the pinned VM and the same independently enrolled trust file used when signing. The command checks the signed revision, Linux CLI architecture and SHA-256 digests of the build-source archive, runtime source archive, CLI, native runtime archive, image archive and SBOM. Production bootstrap performs this check before applying Tunnel or VM changes.

```sh
npm run release:verify-bundle -- --arch amd64 --bundle "$release_dir" --allowed-signers "$allowed_signers"
```

The full build-source archive stays with the workstation evidence. Populate `releaseDirectory` and `allowedSigners` in the private bootstrap settings. The VM independently checks the signer, artifact hashes, architecture and image identities. Its root-owned trust file is `/etc/fv/release.allowed_signers`. A replacement signer requires a separately authorized change to the host trust file. Protect the operator SSH key separately from the signing key. [Provisioning](PROVISIONING.md)

## Privately stage the signed runtime on Hetzner

Run `npm run production:bootstrap -- stage-runtime` on the production workstation. Before public ingress is closed it uses direct SSH. A sealed VM uses the configured Access SSH hostname and stored machine identity. Its upload sessions share an authenticated SSH connection through a private workstation control socket. The final cache check opens an independent pinned connection. This command audits the dedicated Hetzner project, enrolls its console-verified host key, and selects the signed Linux release for the audited hardware. The guest must accept the enrolled `fv` operator with passwordless sudo, or the authorized first-login key supplied through `FV_INITIAL_ROOT_SSH_KEY`. Initial root enrollment uses the same pinned guest, verifies a fresh operator login and preserves existing authorized operator keys. [Guest SSH enrollment](PROVISIONING.md#2-install-the-signed-release-over-pinned-ssh)

The signed manifest, native CLI, source archive, runtime archive, image archive and SBOM are staged under a root-only revision directory in `/opt`. The host uses its own OpenSSH and checksum tools to verify the signer, manifest and CLI before running the signed Rust verifier against every deployable artifact. An existing installation must match the enrolled project owner and signer. A fresh pinned SSH session re-verifies the completed cache. The workstation records the verified revision and manifest digest in `FV_PRODUCTION_HOME/runtime-staging.json`.

On later releases, compatible workstation and guest rsync binaries transfer changed blocks from a previous signed bundle over the same pinned SSH route. The guest keeps interrupted large files in a root-only `/opt/.fv-transfer-<manifest-sha256>` directory. Rerun the same staging or deployment command with the same signed bundle to resume. The transfer allows five minutes without I/O within the two-hour bootstrap limit. The first upload, and hosts without compatible rsync, use the pinned full-stream transfer. The guest authenticates all resulting bytes before publication and clears the resumable payload after success.

For a high-latency SSH connection, run `npm run production:bootstrap -- stage-runtime-parallel`. This builds or verifies the clean checkout. Using the last staging receipt for the same VM and architecture, it matches exact byte ranges from the previous signed archives, including tar members whose positions changed. Up to six pinned SSH connections upload the remaining chunks. Rerunning the same command resumes from the verified chunks. The guest rebuilds the archives, verifies the signed bundle, publishes the private cache and issues the usual staging receipt. If the workstation has lost its seal record, a fresh provider audit showing closed public ingress and a verified Access SSH login restore that binding. If the prior receipt or its archives are absent, the command uses the regular staging transport.

The staging receipt establishes private VM delivery. Staging operates without an application identity policy and leaves routing and services under the normal activation workflow. A repeat verifies the existing cache. After identity enrollment, `npm run production:bootstrap -- apply-runtime` re-verifies the matching cache and reuses it for installation, then performs backup, restore, promotion and public ingress checks. Sealed hosts continue to receive updates through the verified Tunnel in `apply-runtime`.

## Stage and promote

From the Mac run the bootstrap against the console-pinned address for first install or the verified Access SSH hostname for updates.

```sh
node --import tsx scripts/remote-bootstrap.ts config/bootstrap.private.json
runtime_revision=$(jq -er .revision "$release_dir/source-manifest.json")
```

Use that revision in an authenticated SSH session on the host. A subsequent install stages the generation alongside the active release. The runtime starts from the locally loaded image IDs. Promotion verifies an independently checked backup and its isolated restore, runs additive migrations, exercises the inactive API and admin routes, and switches the proxy only after the expected revision passes.

```sh
cd /opt/founder-village
manifest=config/production.private.json
sudo bin/fv --config "$manifest" release promote --revision "$runtime_revision"
sudo bin/fv --config "$manifest" doctor
```

Once ingress is enabled, verify readiness, TLS expiry and serving revision from the workstation. The local uptime LaunchAgent can repeat the readiness and TLS check every ten minutes while the operator session is running.

```sh
PUBLIC_API_URL=https://api.example.com PUBLIC_API_REVISION="$runtime_revision" node scripts/probe.ts
PUBLIC_API_URL=https://api.example.com npm run uptime:install
```

Browser-originated production operations require fresh MFA with a nonce bound to the operation. The runner independently verifies authorization and consumes it once. Expired, failed, or uncertain operations require reconciliation and a fresh authorization.

A failed candidate keeps the current proxy route. If a cutover or worker check fails, the deployer restores the prior settings and route. Schema migrations must remain compatible with both colors. Manual rollback uses the previous verified API image and restarts its workers. Keep the receipt and reconcile the running release after an interrupted promotion.

```sh
sudo bin/fv --config "$manifest" release rollback
sudo bin/fv --config "$manifest" doctor
```

The first launch has no previous color to roll back to. Stop public routing with `sudo systemctl stop fv-ingress.service` if a serving fault requires containment. Use the Hetzner console for stopping or restarting ingress because the same connector carries operator SSH. The runtime service restores promoted services from pinned image references on reboot. The ingress service is enabled separately and checks private readiness before starting Cloudflare Tunnel.

`npm run release:verify` runs the expanded local checks with source fingerprints. Public Pages publication, cloud provisioning, public ingress, authenticated behavior, offsite-copy verification, and clean-host recovery each require their own evidence.
