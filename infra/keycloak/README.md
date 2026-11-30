# Founder Village identity realm

The Founder Village realm issues identities for the member app and the runtime admin console. The runtime separately verifies application and tenant membership in PostgreSQL. Keycloak administrative privileges control the identity provider itself. [Runtime membership procedure](../../docs/runbooks/APPLICATIONS.md)

The member client uses S256 PKCE, exact registered web callbacks and the app's native callback. Its access token carries the configured API audience. The runtime admin client requires a password and an enrolled WebAuthn credential with user verification. The provider attaches the MFA method to the completed WebAuthn execution and uses the resulting authentication level in the signed ID token. Fresh admin authentication runs for each new authorization request. [Realm configuration](../../packages/keycloak/realm.ts) · [Keycloak authentication flows](https://www.keycloak.org/docs/latest/server_admin/index.html)

## Member sign-in methods

Members can open **Settings → Sign-in methods** to connect Google or a Solana wallet to their current account. Keycloak confirms the link and verifies the new provider. Sign-in with any connected method returns the same Keycloak subject, member profile and workspace memberships. If a new Google sign-in shares an email with an existing account, sign in with the existing method and connect Google in Settings. A first-time wallet sign-in prompts for the realm's required profile fields. Solana sign-in uses a short-lived, single-use message signed by a compatible Wallet Standard wallet. [Keycloak account linking](https://www.keycloak.org/docs/latest/server_development/#client-initiated-account-linking) · [Sign In With Solana](https://github.com/phantom/sign-in-with-solana)

The app renews its five-minute access token when needed. The member session can be idle for up to seven days and lasts up to 30 days. Refresh tokens rotate and stay in the browser tab's session storage or the native app's SecureStore. The administrator client retains its shorter session limits and fresh authentication requirement.

Register the Google Web application with exactly `https://auth.foundervillage.org/realms/founder-village/broker/google/endpoint` for the production callback. Put the client ID and secret in the approved Founder Village Vaultwarden binding using the fields `FV_GOOGLE_CLIENT_ID` and `FV_GOOGLE_CLIENT_SECRET`. The frontend OIDC client continues to use its own `/auth/callback`. [Google Web OAuth](https://developers.google.com/identity/protocols/oauth2/web-server)

On an authorized release workstation, `npm run identity:theme:deploy` installs the signed wallet issuer alongside Keycloak, applies the member configuration to the existing realm, and verifies the updated public ingress. The workflow installs Google when both Vaultwarden bindings are present. It creates the wallet issuer credentials under the workstation's private production directory and reuses them on subsequent releases. Retain that file with the enrolled identity configuration for recovery. Publish the matching app through its existing Pages release workflow.

To exercise the local provider flow with synthetic identities, run `npm run identity:wallet:build` and `node --import tsx tests/keycloak-browser.ts --existing-realm --member-providers`. This checks the Google authorization handoff, member refresh rotation and wallet linking back to an existing Keycloak subject. A production smoke test also needs an approved Google test account and a real compatible Solana wallet.

## Customize sign-in

The member and admin sign-in pages share the `founder-village` login theme. The member page shows **Sign in** and **Sign up** above the form. Both use Keycloak's native forms within the app's existing S256 authorization request. The theme reuses Keycloak's field, passkey, error and language-selection components. [Theme source](themes/founder-village/login) · [Keycloak theme guide](https://www.keycloak.org/ui-customization/themes)

- Edit the `--fv-*` CSS properties for colors, typography, mark and illustration. Keep image references relative to the stylesheet so the image and CSS update together. [Stylesheet](themes/founder-village/login/resources/css/founder-village.css) · [Artwork](themes/founder-village/login/resources/img)
- Edit the message bundles for the Brazilian Portuguese and English labels. Keep corresponding message keys in both languages. [Português](themes/founder-village/login/messages/messages_pt_BR.properties) · [English](themes/founder-village/login/messages/messages_en.properties)
- Run `node --import tsx tests/keycloak-browser.ts` from the runtime checkout to exercise the themed password and WebAuthn flows using disposable identities.
- Run `npm run identity:theme:deploy` from the enrolled workstation to publish and verify the theme and member registration. The signed config includes the theme archive and file checksums. The host mounts the verified directory read-only into Keycloak, and design revisions receive new public resource URLs. A changed mount restarts Keycloak and can interrupt a sign-in already in progress. Existing realms receive a private, additive update after the member-only registration flow is verified. Fresh installs load it during realm import.
- To roll back a design, restore the theme files from a good revision that supports both modes and run the same deployment command. The host reuses the matching verified directory and signed runtime images. To pause new account creation, turn off **User registration** in the private realm settings. The next identity deployment enables it again after validating the registration flow.

## Enroll a member or administrator

Members can create an identity at [auth.foundervillage.org](https://auth.foundervillage.org) with their name, email and a password of at least 12 characters. Returning users can use their email or existing username. For workspaces that require approval, grant access to the exact issuer and subject through the existing runtime procedure. Administrator enrollment continues through the private procedure below. An entered email address alone does not establish ownership.

1. Access the private Keycloak management console through the operator route and select the Founder Village realm. Use the temporary bootstrap administrator only to establish the permanent management identity. Confirm that the permanent identity can administer the server, then revoke the bootstrap identity. [Keycloak bootstrap and recovery](https://www.keycloak.org/server/bootstrap-admin-recovery)
2. Create the approved person's user record through the management console and deliver the initial credential through the organization's private enrollment channel. Set a temporary password so the user chooses their own at first sign-in. Grant runtime membership for the intended application and tenant using the verified issuer and Keycloak user ID.
3. For an administrator, establish ownership through the approved enrollment process and assign the user action **Webauthn Register**. Have the person sign in through the member client and enroll a security key or passkey capable of user verification. They can also register an additional key during supervised enrollment.
4. Verify a fresh password and key challenge through the runtime admin client. Configure Cloudflare Access for the approved person and grant the exact issuer and subject the required runtime administration permissions. Privileged operations perform a fresh challenge and check their own operation approval. [Administrator controls](../../docs/runbooks/ADMIN_SECURITY.md)

## Recover an administrator

For a lost credential, use an enrolled backup key or verify the person's identity through the operator recovery process. Suspend their runtime admin grants and sessions before replacing a credential. Remove the lost key, revoke the user's active provider sessions, repeat enrollment, verify the new key, then restore the approved grants. Keep the same Keycloak user ID throughout.

## Preserve accounts and grants

Startup realm import initializes a new realm and skips an existing realm. Existing installations need explicit changes to the affected client, audience mapper or authentication flow when the release changes that configuration. Compare exact callbacks and verify a member and an administrator before promotion. Avoid replacing an occupied realm with an exported userless template. [Keycloak realm import behavior](https://www.keycloak.org/server/importExport)

The actor stored by the runtime combines the exact issuer URL and subject. Back up and restore the provider database with its user IDs, registered credentials, realm signing keys and client configuration. Preserve the public issuer and WebAuthn relying-party domain during recovery. For an issuer migration, privately inventory the existing actor references and verify each old-to-new actor mapping, application grants and owned records before switching traffic. Email address alone is insufficient for linking identities.

### Move the initial issuer to the public auth hostname

On an existing Founder Village installation, run the following from the enrolled release workstation with the runtime and frontend checkouts available.

```sh
npm run production:activate -- issuer
```

The workflow prepares DNS, checks for existing accounts and old issuer references, and verifies an encrypted identity backup before changing the initial issuer. It installs the signed Keycloak configuration, updates Vaultwarden, promotes the issuer settings on the installed runtime revision and publishes the frontend. A final check follows the public sign-in entry and verifies that management routes stay private.

An interrupted migration can be retried with the same command. The public entry point is `https://auth.foundervillage.org/`. The original `id.foundervillage.org` bookmark forwards visitors to the app's sign-in entry after cutover. [Ingress rules](INGRESS.md)
