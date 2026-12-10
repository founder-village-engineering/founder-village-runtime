use anyhow::{Result, ensure};
use fv_config::{Config, private_write, random_secret};
use serde_json::json;
use std::{collections::BTreeMap, fs, path::Path};

const PRESENCE_API_NAMES: &[&str] = &[
    "HOUSE_API_KEY",
    "HA_TO_APP_TOKEN",
    "HA_TO_APP_HMAC_SECRET",
    "PRESENCE_FACE_CLOCK_STAFF",
    "DOOR_SYNC_TOKEN",
    "DOOR_SYNC_HMAC_SECRET",
    "PRESENCE_STRIPE_WEBHOOK_SECRET",
    "STRIPE_PRICE_TIER_MAP",
    "PRESENCE_SESSION_SECRET",
    "PRESENCE_ORIGIN",
    "PRESENCE_ONBOARDING_ORIGIN",
    "WIFI_SSID",
    "RESEND_API_KEY",
    "PRESENCE_VISIT_EMAIL_FROM",
    "PRESENCE_ONBOARDING_EMAIL_FROM",
    "PRESENCE_ONBOARDING_SELFIE_BUCKET",
    "PRESENCE_VISIT_TRUSTED_PROXY_IPS",
    "BANCO_BOT_KEY",
    "BANCO_BOT_SLUGS",
    "BANCO_FACE_KEY",
    "BANCO_FACE_SLUGS",
];

const PRESENCE_WORKER_NAMES: &[&str] = &[
    "PRESENCE_CRON_ENABLED",
    "PRESENCE_LUMA_API_KEY",
    "LUMA_TIER_NOMADIC",
    "LUMA_TIER_RESIDENCE",
    "LUMA_TIER_FELLOW",
    "BANCO_FACE_KEY",
    "AUTH_RESEND_KEY",
    "RESEND_API_KEY",
    "PRESENCE_MEMBERSHIP_EMAIL_FROM",
];

fn is_presence_name(key: &str) -> bool {
    PRESENCE_API_NAMES.contains(&key) || PRESENCE_WORKER_NAMES.contains(&key)
}

fn valid_presence_value(key: &str, value: &str) -> bool {
    key != "PRESENCE_CRON_ENABLED" || matches!(value, "true" | "false")
}

fn merge_catalog_entries(
    current: &mut BTreeMap<String, String>,
    entries: BTreeMap<String, String>,
) {
    current.retain(|key, _| !is_presence_name(key.as_str()));
    current.extend(entries);
}

/// Merge only the runtime grants carried by the production workstation over
/// pinned SSH. Provider provisioning credentials and private keys stay off-host.
pub fn install_catalog(root: &Path, c: &Config, input: impl std::io::Read) -> Result<()> {
    use std::io::Read;
    use std::os::unix::fs::MetadataExt;
    const NAMES: &[&str] = &[
        "CF_READ_TOKEN",
        "CF_WRITE_TOKEN",
        "CLOUDFLARE_TUNNEL_TOKEN",
        "OIDC_MFA_ACR",
        "BACKUP_S3_ENDPOINT",
        "BACKUP_S3_REGION",
        "BACKUP_S3_BUCKET",
        "BACKUP_S3_KEY",
        "BACKUP_S3_SECRET",
        "IMMUTABLE_ENDPOINT",
        "IMMUTABLE_REGION",
        "IMMUTABLE_BUCKET",
        "IMMUTABLE_ACCESS_KEY",
        "IMMUTABLE_SECRET_KEY",
        "AUDIT_ENDPOINT",
        "AUDIT_REGION",
        "AUDIT_BUCKET",
        "AUDIT_ACCESS_KEY",
        "AUDIT_SECRET_KEY",
        "OBJECT_ENDPOINT",
        "OBJECT_REGION",
        "OBJECT_BUCKET",
        "OBJECT_ACCESS_KEY",
        "OBJECT_SECRET_KEY",
        "AGE_RECIPIENT",
        "AUDIT_HMAC_KEY",
        "TEAM_CONTENT_KEY",
        "TEAM_XAI_MODEL",
        "TEAM_XAI_API_KEY",
        "ALERT_WEBHOOK_URL",
        "VAULTWARDEN_ADMIN_TOKEN_HASH",
    ];
    ensure!(c.environment == "production", "production catalog required");
    let mut bytes = Vec::new();
    input.take(131_073).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 131_072, "catalog too large");
    let entries: BTreeMap<String, String> =
        serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("invalid private catalog"))?;
    ensure!(
        !entries.is_empty()
            && entries
                .iter()
                .all(|(key, value)| (NAMES.contains(&key.as_str())
                    || is_presence_name(key.as_str()))
                    && !value.is_empty()
                    && !value.chars().any(char::is_control)
                    && valid_presence_value(key.as_str(), value.as_str())),
        "invalid runtime catalog entries"
    );
    let file = root.join("secrets/production.env");
    let mut current = match file.symlink_metadata() {
        Ok(meta) => {
            ensure!(
                meta.is_file() && meta.uid() == 0 && meta.mode() & 0o077 == 0,
                "unsafe installed catalog"
            );
            fv_config::env_read(&file)?
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
        Err(e) => return Err(e.into()),
    };
    let runtime = root.join(".state/production.env");
    let active = if runtime.exists() {
        fv_config::env_read(&runtime)?
    } else {
        BTreeMap::new()
    };
    for key in ["TEAM_CONTENT_KEY", "AUDIT_HMAC_KEY", "AGE_RECIPIENT"] {
        if let Some(new) = entries.get(key) {
            ensure!(
                [current.get(key), active.get(key)]
                    .into_iter()
                    .flatten()
                    .all(|old| old == new),
                "existing application or recovery identity requires explicit rotation"
            );
        }
    }
    merge_catalog_entries(&mut current, entries);
    private_write(
        &file,
        current
            .iter()
            .map(|(k, v)| format!("{k}={v}\n"))
            .collect::<String>()
            .as_bytes(),
    )
}

pub fn init(root: &Path, c: &Config) -> Result<()> {
    let file = root.join(format!(".state/{}.env", c.environment));
    if file.exists() {
        return render(root, c);
    }
    let dir = root.join(format!(".state/{}", c.environment));
    fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(root.join(".state"), fs::Permissions::from_mode(0o700))?;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    }
    let mut e = BTreeMap::new();
    for key in [
        "POSTGRES_PASSWORD",
        "MIGRATOR_PASSWORD",
        "CONTROL_MIGRATOR_PASSWORD",
        "API_PASSWORD",
        "WORKER_PASSWORD",
        "ADMIN_PASSWORD",
        "RUNNER_PASSWORD",
        "HASURA_PASSWORD",
        "HASURA_ADMIN_SECRET",
        "HASURA_JWT_SECRET",
        "LOCAL_JWT_SECRET",
        "BACKUP_CIPHER_PASS",
        "BACKUP_HMAC_KEY",
        "AMQP_PASSWORD",
    ] {
        e.insert(key.to_owned(), random_secret());
    }
    e.insert("FV_ENV".into(), c.environment.clone());
    e.insert("COMPOSE_PROJECT_NAME".into(), c.project.clone());
    e.insert("FV_STATE_DIR".into(), format!(".state/{}", c.environment));
    let connections = [
        ("DATABASE_URL", "fv_api", "API_PASSWORD", "fv_app"),
        (
            "WORKER_DATABASE_URL",
            "fv_worker",
            "WORKER_PASSWORD",
            "fv_app",
        ),
        (
            "MIGRATION_DATABASE_URL",
            "fv_migrator",
            "MIGRATOR_PASSWORD",
            "fv_app",
        ),
        (
            "CONTROL_DATABASE_URL",
            "fv_admin",
            "ADMIN_PASSWORD",
            "fv_control",
        ),
        (
            "CONTROL_MIGRATION_DATABASE_URL",
            "fv_control_migrator",
            "CONTROL_MIGRATOR_PASSWORD",
            "fv_control",
        ),
        (
            "RUNNER_DATABASE_URL",
            "fv_runner",
            "RUNNER_PASSWORD",
            "fv_control",
        ),
        (
            "HASURA_DATABASE_URL",
            "fv_hasura",
            "HASURA_PASSWORD",
            "fv_app",
        ),
    ];
    for (key, user, pw, db) in connections {
        e.insert(
            key.into(),
            format!("postgresql://{user}:{}@127.0.0.1:43832/{db}", e[pw]),
        );
    }
    e.insert(
        "AMQP_URL".into(),
        format!("amqp://fv:{}@127.0.0.1:43872/fv", e["AMQP_PASSWORD"]),
    );
    for (key, value) in [
        (
            "ADMIN_ORIGIN",
            if c.environment == "local" {
                "http://127.0.0.1:43802".into()
            } else {
                format!("https://{}", c.admin_domain)
            },
        ),
        ("HASURA_URL", "http://127.0.0.1:43803".into()),
        ("OIDC_ISSUER", c.auth.issuer.clone()),
        ("OIDC_AUDIENCE", c.auth.audience.clone()),
        ("OIDC_JWKS_URL", c.auth.jwks_url.clone()),
        ("OIDC_CLIENT_ID", c.auth.client_id.clone()),
        (
            "OIDC_AUTHORIZATION_ENDPOINT",
            c.auth.authorization_endpoint.clone(),
        ),
        ("OIDC_TOKEN_ENDPOINT", c.auth.token_endpoint.clone()),
        ("OIDC_MFA_ACR", "urn:mfa".into()),
        ("ACCESS_TEAM", c.cloudflare.access_team.clone()),
        ("ACCESS_AUD", c.cloudflare.access_aud.clone()),
        ("CF_BINARY", c.cloudflare.cf_binary.clone()),
        ("CF_SHA256", c.cloudflare.cf_sha256.clone()),
        ("CF_ACCOUNT_ID", c.cloudflare.account_id.clone()),
        ("CF_ZONE_ID", c.cloudflare.zone_id.clone()),
        ("CF_ZONE_NAME", c.cloudflare.zone_name.clone()),
        ("CF_MANAGED_NAMES", c.cloudflare.managed_names.join(",")),
        (
            "CF_TUNNEL_NAMES",
            c.tunnel_domains().collect::<Vec<_>>().join(","),
        ),
    ] {
        e.insert(key.into(), value);
    }
    for key in [
        "CF_READ_TOKEN",
        "CF_WRITE_TOKEN",
        "CLOUDFLARE_TUNNEL_TOKEN",
        "BACKUP_S3_KEY",
        "BACKUP_S3_SECRET",
        "OBJECT_ACCESS_KEY",
        "OBJECT_SECRET_KEY",
    ] {
        if let Ok(value) = std::env::var(key) {
            ensure!(!value.contains(['\n', '\r']), "invalid secret");
            e.insert(key.into(), value);
        }
    }
    private_write(
        &file,
        e.iter()
            .map(|(k, v)| format!("{k}={v}\n"))
            .collect::<String>()
            .as_bytes(),
    )?;
    render(root, c)
}
pub fn render(root: &Path, c: &Config) -> Result<()> {
    let mut e = super::env(root, c)?;
    if c.environment == "local" {
        e.insert("ADMIN_ORIGIN".into(), format!("https://{}", c.admin_domain));
        e.insert("API_ORIGIN".into(), format!("https://{}", c.api_domain));
        e.insert("OIDC_ISSUER".into(), c.auth.issuer.clone());
        e.insert("OIDC_AUDIENCE".into(), c.auth.audience.clone());
    }
    e.retain(|key, _| !is_presence_name(key.as_str()));
    let external = root.join(format!("secrets/{}.env", c.environment));
    if external.exists() {
        let meta = external.symlink_metadata()?;
        ensure!(meta.is_file(), "secret catalog must be a regular file");
        #[cfg(unix)]
        if c.environment != "local" {
            use std::os::unix::fs::PermissionsExt;
            ensure!(
                meta.permissions().mode() & 0o077 == 0,
                "remote secret catalog must be private"
            );
        }
        for (key, value) in fv_config::env_read(&external)? {
            ensure!(
                matches!(
                    key.as_str(),
                    "OIDC_MFA_ACR"
                        | "TEAM_CONTENT_KEY"
                        | "TEAM_XAI_MODEL"
                        | "TEAM_XAI_API_KEY"
                        | "VAULTWARDEN_ADMIN_TOKEN_HASH"
                ) || is_presence_name(key.as_str())
                    || [
                        "CF_",
                        "CLOUDFLARE_",
                        "BACKUP_S3_",
                        "IMMUTABLE_",
                        "AUDIT_",
                        "OBJECT_",
                        "ALERT_",
                        "ACCESS_ADMIN_",
                        "AGE_",
                        "MEMBERS_",
                    ]
                    .iter()
                    .any(|prefix| key.starts_with(prefix)),
                "unknown external secret key"
            );
            ensure!(!value.contains(['\n', '\r']), "invalid external secret");
            ensure!(
                valid_presence_value(key.as_str(), value.as_str()),
                "invalid Presence setting value"
            );
            if key == "TEAM_CONTENT_KEY" {
                ensure!(
                    e.get(&key).is_none_or(|existing| existing == &value),
                    "changing the Team content key requires re-encrypting existing data"
                );
            }
            e.insert(key, value);
        }
    }
    if c.environment == "local" {
        e.entry("TEAM_CONTENT_KEY".into())
            .or_insert_with(random_secret);
    }
    if let Some(key) = e.get("TEAM_CONTENT_KEY") {
        ensure!(
            key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit()),
            "invalid Team content key"
        );
    }
    // A catalog can supply credentials; the validated manifest owns routing,
    // identity settings and the scope of provider access.
    for (key, value) in [
        ("CF_BINARY", c.cloudflare.cf_binary.clone()),
        ("CF_SHA256", c.cloudflare.cf_sha256.clone()),
        ("CF_ACCOUNT_ID", c.cloudflare.account_id.clone()),
        ("CF_ZONE_ID", c.cloudflare.zone_id.clone()),
        ("CF_ZONE_NAME", c.cloudflare.zone_name.clone()),
        ("CF_MANAGED_NAMES", c.cloudflare.managed_names.join(",")),
        (
            "CF_TUNNEL_NAMES",
            c.tunnel_domains().collect::<Vec<_>>().join(","),
        ),
        ("ACCESS_TEAM", c.cloudflare.access_team.clone()),
        ("ACCESS_AUD", c.cloudflare.access_aud.clone()),
        ("OIDC_ISSUER", c.auth.issuer.clone()),
        ("OIDC_AUDIENCE", c.auth.audience.clone()),
        ("OIDC_JWKS_URL", c.auth.jwks_url.clone()),
        ("OIDC_CLIENT_ID", c.auth.client_id.clone()),
        (
            "OIDC_AUTHORIZATION_ENDPOINT",
            c.auth.authorization_endpoint.clone(),
        ),
        ("OIDC_TOKEN_ENDPOINT", c.auth.token_endpoint.clone()),
        ("ADMIN_ORIGIN", format!("https://{}", c.admin_domain)),
        ("API_ORIGIN", format!("https://{}", c.api_domain)),
    ] {
        // Local operator overrides for cf are used by the isolated test and
        // domain tooling. The remote manifest owns every provider setting.
        if c.environment != "local" || matches!(key, "CF_ZONE_NAME" | "CF_MANAGED_NAMES") {
            e.insert(key.into(), value);
        }
    }
    let dir = root.join(format!(".state/{}", c.environment));
    let images = super::validate_images(root)?;
    for name in [
        "POSTGRES_PASSWORD",
        "MIGRATOR_PASSWORD",
        "CONTROL_MIGRATOR_PASSWORD",
        "API_PASSWORD",
        "WORKER_PASSWORD",
        "ADMIN_PASSWORD",
        "RUNNER_PASSWORD",
        "HASURA_PASSWORD",
    ] {
        ensure!(
            e[name].len() == 64 && e[name].bytes().all(|b| b.is_ascii_hexdigit()),
            "invalid generated credential"
        );
    }
    let apps = fv_config::applications(root)?;
    let mut sql = String::new();
    for (role, pw) in [
        ("fv_control_migrator", "CONTROL_MIGRATOR_PASSWORD"),
        ("fv_admin", "ADMIN_PASSWORD"),
        ("fv_runner", "RUNNER_PASSWORD"),
        ("fv_control_monitor", "CONTROL_MONITOR_PASSWORD"),
        ("fv_hasura_metadata", "HASURA_METADATA_PASSWORD"),
    ] {
        let password = e.entry(pw.into()).or_insert_with(random_secret).clone();
        sql.push_str(&format!("DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='{role}') THEN CREATE ROLE {role} LOGIN PASSWORD '{password}'; END IF; END $$;\n"));
    }
    for role in ["fv_api", "fv_worker", "fv_hasura", "fv_monitor"] {
        sql.push_str(&format!("DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='{role}') THEN CREATE ROLE {role} NOLOGIN; END IF; END $$; ALTER ROLE {role} NOLOGIN;\n"));
    }
    sql.push_str("GRANT fv_hasura TO fv_hasura_metadata;\n");
    for (db, owner) in [
        ("fv_control", "fv_control_migrator"),
        ("fv_hasura", "fv_hasura_metadata"),
    ] {
        sql.push_str(&format!("SELECT 'CREATE DATABASE {db} OWNER {owner}' WHERE NOT EXISTS(SELECT FROM pg_database WHERE datname='{db}')\\gexec\n"));
    }
    for a in &apps {
        let prefix = a.id.replace('-', "_").to_uppercase();
        let role_prefix = format!("fv_{}", a.id.replace('-', "_"));
        for (kind, group) in [
            ("api", Some("fv_api")),
            ("worker", Some("fv_worker")),
            ("hasura", Some("fv_hasura")),
            ("migrator", None),
            ("monitor", Some("fv_monitor")),
        ] {
            let key = format!("{prefix}_{}_PASSWORD", kind.to_uppercase());
            let password = e.entry(key).or_insert_with(random_secret).clone();
            ensure!(
                password.len() == 64 && password.bytes().all(|b| b.is_ascii_hexdigit()),
                "invalid namespace credential"
            );
            let role = format!("{role_prefix}_{kind}");
            sql.push_str(&format!("DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='{role}') THEN CREATE ROLE {role} LOGIN PASSWORD '{password}'; END IF; END $$;\n"));
            if kind == "hasura" {
                sql.push_str(&format!("ALTER ROLE {role} SET statement_timeout='10s';\n"));
            }
            if let Some(group) = group {
                sql.push_str(&format!("GRANT {group} TO {role};\n"));
            }
            let env_key = match kind {
                "api" => format!("{prefix}_DATABASE_URL"),
                "migrator" => format!("MIGRATION_{prefix}_DATABASE_URL"),
                "worker" => format!("WORKER_{prefix}_DATABASE_URL"),
                "hasura" => format!("HASURA_{prefix}_DATABASE_URL"),
                _ => format!("MONITOR_{prefix}_DATABASE_URL"),
            };
            e.insert(
                env_key,
                format!(
                    "postgresql://{role}:{password}@127.0.0.1:43832/{}",
                    a.database
                ),
            );
        }
        let database = &a.database;
        sql.push_str(&format!("SELECT 'CREATE DATABASE \"{database}\" OWNER {role_prefix}_migrator' WHERE NOT EXISTS(SELECT FROM pg_database WHERE datname='{database}')\\gexec\nREVOKE CONNECT ON DATABASE \"{database}\" FROM PUBLIC;\nGRANT CONNECT ON DATABASE \"{database}\" TO {role_prefix}_api,{role_prefix}_worker,{role_prefix}_hasura,{role_prefix}_migrator,{role_prefix}_monitor;\n\\connect \"{database}\"\nCREATE EXTENSION IF NOT EXISTS vector;\nCREATE EXTENSION IF NOT EXISTS pgcrypto;\nREVOKE CREATE ON SCHEMA public FROM PUBLIC;\n"));
    }
    sql.push_str("\\connect fv_control\nCREATE EXTENSION IF NOT EXISTS pgcrypto;\nREVOKE CREATE ON SCHEMA public FROM PUBLIC;\nREVOKE CONNECT ON DATABASE fv_control FROM PUBLIC;\nGRANT CONNECT ON DATABASE fv_control TO fv_admin,fv_runner,fv_control_migrator,fv_control_monitor;\n");
    e.insert(
        "MONITOR_CONTROL_DATABASE_URL".into(),
        format!(
            "postgresql://fv_control_monitor:{}@127.0.0.1:43832/fv_control",
            e["CONTROL_MONITOR_PASSWORD"]
        ),
    );
    e.entry("MONITOR_TOKEN".into())
        .or_insert_with(random_secret);
    e.insert(
        "DATABASE_URL".into(),
        e["FOUNDER_VILLAGE_DATABASE_URL"].clone(),
    );
    e.insert(
        "WORKER_DATABASE_URL".into(),
        e["WORKER_FOUNDER_VILLAGE_DATABASE_URL"].clone(),
    );
    e.insert(
        "MIGRATION_DATABASE_URL".into(),
        e["MIGRATION_FOUNDER_VILLAGE_DATABASE_URL"].clone(),
    );
    private_write(&dir.join("postgres/init.sql"), sql.as_bytes())?;
    let posix_repo = c.environment == "local" || c.backup.workstation();
    let mut pgbackrest = format!(
        "[global]\nrepo1-type={}\nrepo1-path={}\nrepo1-cipher-type=aes-256-cbc\nrepo1-cipher-pass={}\nrepo1-retention-full-type=time\nrepo1-retention-full={}\nlog-level-console=warn\nstart-fast=y\nprocess-max=2\n[main]\npg1-path=/var/lib/postgresql/data\npg1-socket-path=/var/run/postgresql\n",
        if posix_repo { "posix" } else { "s3" },
        if posix_repo {
            "/var/lib/pgbackrest"
        } else {
            "/founder-village"
        },
        e["BACKUP_CIPHER_PASS"],
        c.backup.retention_days
    );
    if !posix_repo {
        ensure!(
            e.contains_key("BACKUP_S3_KEY") && e.contains_key("BACKUP_S3_SECRET"),
            "backup credentials required"
        );
        pgbackrest.push_str(&format!("\n[global]\nrepo1-s3-endpoint={}\nrepo1-s3-bucket={}\nrepo1-s3-region={}\nrepo1-s3-key={}\nrepo1-s3-key-secret={}\nrepo1-s3-uri-style=path\n",c.backup.s3_endpoint.trim_start_matches("https://"),c.backup.bucket,c.backup.region,e["BACKUP_S3_KEY"],e["BACKUP_S3_SECRET"]));
    }
    if let Some((before, extra)) = pgbackrest.split_once("\n[global]\nrepo1-s3-endpoint=") {
        let extra = format!("repo1-s3-endpoint={extra}");
        pgbackrest = before.replace("[main]", &format!("{extra}\n[main]"));
    }
    private_write(&dir.join("postgres/pgbackrest.conf"), pgbackrest.as_bytes())?;
    let mut api_env = serde_json::Map::new();
    for (key, value) in &e {
        if PRESENCE_API_NAMES.contains(&key.as_str()) {
            api_env.insert(key.clone(), json!(value.replace('$', "$$")));
        } else if key.starts_with("OBJECT_")
            || key.starts_with("OTEL_")
            || key.starts_with("MEMBERS_")
            || matches!(
                key.as_str(),
                "TEAM_CONTENT_KEY" | "TEAM_XAI_MODEL" | "TEAM_XAI_API_KEY"
            )
        {
            api_env.insert(key.clone(), json!(value));
        }
    }
    let mut worker_env = serde_json::Map::new();
    for &key in PRESENCE_WORKER_NAMES {
        if let Some(value) = e.get(key) {
            worker_env.insert(key.into(), json!(value.replace('$', "$$")));
        }
    }
    let mut hasura_env = serde_json::Map::new();
    for a in &apps {
        let key = a.id.replace('-', "_").to_uppercase();
        for (prefix, map) in [
            ("", &mut api_env),
            ("WORKER_", &mut worker_env),
            ("HASURA_", &mut hasura_env),
        ] {
            let name = format!("{prefix}{key}_DATABASE_URL");
            map.insert(
                name.clone(),
                json!(e[&name].replace("127.0.0.1:43832", "postgres:5432")),
            );
        }
    }
    let mut overlay = json!({"services":{"api-blue":{"environment":api_env},"api-green":{"environment":api_env},"workers":{"environment":worker_env},"hasura":{"environment":hasura_env}}});
    if c.cloudflare.ssh_domain.is_some() {
        overlay["services"]["cloudflared"] = json!({
            "networks": ["edge", "tunnel-ssh"],
            "extra_hosts": {"fv-operator":fv_config::TUNNEL_SSH_GATEWAY}
        });
        overlay["networks"] = json!({"tunnel-ssh": {
            "driver":"bridge", "internal":true,
            "driver_opts":{"com.docker.network.bridge.name":fv_config::TUNNEL_SSH_INTERFACE},
            "ipam":{"config":[{"subnet":fv_config::TUNNEL_SSH_SUBNET,"gateway":fv_config::TUNNEL_SSH_GATEWAY}]}
        }});
    }
    let jwt = json!({"type":"HS256","key":e["HASURA_JWT_SECRET"],"issuer":"fv-api","audience":"fv-hasura"});
    if let Some(token) = e.get("CLOUDFLARE_TUNNEL_TOKEN") {
        private_write(&dir.join("tunnel/token"), token.as_bytes())?;
    }
    e.insert(
        "ROOT_ADMIN_ACTORS".into(),
        serde_json::to_string(&c.auth.root_actors)?,
    );
    if c.backup.workstation() {
        e.insert("BACKUP_MODE".into(), "workstation".into());
    } else {
        e.remove("BACKUP_MODE");
    }
    e.insert("BACKUP_S3_ENDPOINT".into(), c.backup.s3_endpoint.clone());
    e.insert("BACKUP_S3_BUCKET".into(), c.backup.bucket.clone());
    e.insert("BACKUP_S3_REGION".into(), c.backup.region.clone());
    let vault_admin = e.remove("VAULTWARDEN_ADMIN_TOKEN_HASH");
    let mut generated = e.clone();
    generated.retain(|key, _| !is_presence_name(key.as_str()));
    generated.insert("HASURA_JWT_CONFIG".into(), jwt.to_string());
    for (key, val) in images {
        generated.insert(format!("{}_IMAGE", key.to_uppercase()), val);
    }
    if c.environment != "local" {
        let installed = super::workstation::Manifest::installed(root, c.provider.architecture)?;
        for (key, kind) in [
            ("FV_POSTGRES_IMAGE", "postgres"),
            ("FV_RABBITMQ_IMAGE", "rabbitmq"),
            ("HASURA_IMAGE", "hasura"),
            ("CADDY_IMAGE", "caddy"),
            ("CLOUDFLARED_IMAGE", "cloudflared"),
        ] {
            generated.insert(key.into(), installed.images[kind].tag.clone());
        }
        if c.vaultwarden_domain.is_some() {
            let image = installed
                .images
                .get("vaultwarden")
                .ok_or_else(|| anyhow::anyhow!("Vaultwarden requires its signed offline image"))?;
            super::vaultwarden::render(root, c, &image.tag, vault_admin.as_deref(), &mut overlay)?;
        }
    }
    private_write(
        &dir.join("applications.compose.json"),
        &serde_json::to_vec(&overlay)?,
    )?;
    for value in generated.values() {
        fv_config::validate_owned_url(value, &c.cloudflare.zone_name)?;
    }
    private_write(
        &root.join(format!(".state/{}.env", c.environment)),
        generated
            .iter()
            .map(|(k, v)| format!("{k}={v}\n"))
            .collect::<String>()
            .as_bytes(),
    )?;
    let definitions = json!({"users":[{"name":"fv","password":e["AMQP_PASSWORD"],"tags":[]}],"vhosts":[{"name":"fv"}],"permissions":[{"user":"fv","vhost":"fv","configure":"^fv\\..*","write":"^(fv\\..*|amq.default)$","read":"^fv\\..*"}]});
    private_write(
        &dir.join("rabbitmq/definitions.json"),
        serde_json::to_vec(&definitions)?.as_slice(),
    )?;
    let active = dir.join("active-color");
    if !active.exists() {
        private_write(&active, b"blue")?;
    }
    let color = fs::read_to_string(&active)?;
    ensure!(
        ["blue", "green"].contains(&color.trim()),
        "invalid active color"
    );
    let caddy = format!(
        "{{\n admin 127.0.0.1:2019\n auto_https off\n}}\n:8080 {{\n @api host {}\n handle @api {{\n  reverse_proxy api-{}:8080\n }}\n @admin host {}\n handle @admin {{\n  reverse_proxy admin:8080\n }}\n{} respond 404\n}}\n",
        c.api_domain,
        color.trim(),
        c.admin_domain,
        c.vaultwarden_domain
            .as_deref()
            .map(super::vaultwarden::proxy_route)
            .unwrap_or_default()
    );
    private_write(&dir.join("caddy/Caddyfile"), caddy.as_bytes())?;
    private_write(&dir.join("runtime.json"), &serde_json::to_vec_pretty(c)?)?;
    // The admin container receives only the fields displayed by its domain view.
    let admin_routes = dir.join("admin/runtime.json");
    private_write(
        &admin_routes,
        &serde_json::to_vec(&json!({
            "environment":c.environment, "api_domain":c.api_domain, "admin_domain":c.admin_domain,
            "cloudflare":{"zone_name":c.cloudflare.zone_name,"managed_names":c.cloudflare.managed_names}
        }))?,
    )?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir.join("admin"), fs::Permissions::from_mode(0o755))?;
        fs::set_permissions(admin_routes, fs::Permissions::from_mode(0o644))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presence_settings_render_to_scoped_services_and_clear_on_removal() -> Result<()> {
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let config = fv_config::load(&source.join("config/local.json"))?;
        let root = std::env::temp_dir().join(format!("fv-presence-render-{}", random_secret()));
        let result = (|| -> Result<()> {
            fs::create_dir_all(root.join("config"))?;
            for file in ["images.lock.json", "applications.json"] {
                fs::copy(
                    source.join("config").join(file),
                    root.join("config").join(file),
                )?;
            }
            fs::create_dir_all(root.join("secrets"))?;
            let values: BTreeMap<_, _> = PRESENCE_API_NAMES
                .iter()
                .chain(PRESENCE_WORKER_NAMES.iter())
                .filter(|&&name| name != "PRESENCE_CRON_ENABLED")
                .map(|&name| {
                    (
                        name,
                        match name {
                            "PRESENCE_FACE_CLOCK_STAFF" => r#"{"fixture":"staff"}"#,
                            "WIFI_SSID" => "synthetic-${FV_TEST_COMPOSE_VALUE:?required}",
                            "PRESENCE_LUMA_API_KEY" => "synthetic-${WORKER_LITERAL}",
                            _ => "synthetic-fixture",
                        },
                    )
                })
                .collect();
            private_write(
                &root.join("secrets/local.env"),
                values
                    .iter()
                    .map(|(k, v)| format!("{k}={v}\n"))
                    .collect::<String>()
                    .as_bytes(),
            )?;
            init(&root, &config)?;
            let overlay: serde_json::Value = serde_json::from_slice(&fs::read(
                root.join(".state/local/applications.compose.json"),
            )?)?;
            let compose_env = fv_config::env_read(&root.join(".state/local.env"))?;
            for (name, value) in &values {
                let escaped = value.replace('$', "$$");
                if PRESENCE_API_NAMES.contains(name) {
                    for color in ["api-blue", "api-green"] {
                        assert_eq!(overlay["services"][color]["environment"][name], escaped);
                    }
                } else {
                    for color in ["api-blue", "api-green"] {
                        assert!(
                            overlay["services"][color]["environment"]
                                .get(name)
                                .is_none()
                        );
                    }
                }
                if PRESENCE_WORKER_NAMES.contains(name) {
                    assert_eq!(overlay["services"]["workers"]["environment"][name], escaped);
                } else {
                    assert!(
                        overlay["services"]["workers"]["environment"]
                            .get(name)
                            .is_none()
                    );
                }
                assert!(!compose_env.contains_key(*name));
                assert!(
                    overlay["services"]["hasura"]["environment"]
                        .get(name)
                        .is_none()
                );
            }
            assert!(
                overlay["services"]["workers"]["environment"]
                    .get("PRESENCE_CRON_ENABLED")
                    .is_none()
            );

            // Explicit enablement renders only to workers; removal clears it.
            let mut enabled = values.clone();
            enabled.insert("PRESENCE_CRON_ENABLED", "true");
            private_write(
                &root.join("secrets/local.env"),
                enabled
                    .iter()
                    .map(|(k, v)| format!("{k}={v}\n"))
                    .collect::<String>()
                    .as_bytes(),
            )?;
            render(&root, &config)?;
            let overlay: serde_json::Value = serde_json::from_slice(&fs::read(
                root.join(".state/local/applications.compose.json"),
            )?)?;
            assert_eq!(
                overlay["services"]["workers"]["environment"]["PRESENCE_CRON_ENABLED"],
                "true"
            );
            for color in ["api-blue", "api-green"] {
                assert!(
                    overlay["services"][color]["environment"]
                        .get("PRESENCE_CRON_ENABLED")
                        .is_none()
                );
            }

            // Invalid PRESENCE_CRON_ENABLED is rejected.
            private_write(
                &root.join("secrets/local.env"),
                b"PRESENCE_CRON_ENABLED=yes\n",
            )?;
            assert!(render(&root, &config).is_err());

            // Removing Presence keys from the catalog clears them on re-render.
            private_write(&root.join("secrets/local.env"), b"")?;
            render(&root, &config)?;
            let overlay: serde_json::Value = serde_json::from_slice(&fs::read(
                root.join(".state/local/applications.compose.json"),
            )?)?;
            for name in PRESENCE_API_NAMES
                .iter()
                .chain(PRESENCE_WORKER_NAMES.iter())
            {
                for service in ["api-blue", "api-green", "workers"] {
                    assert!(
                        overlay["services"][service]["environment"]
                            .get(name)
                            .is_none()
                    );
                }
            }
            Ok(())
        })();
        fs::remove_dir_all(root)?;
        result
    }

    #[test]
    fn merge_catalog_clears_omitted_presence_entries_only() {
        let mut current = BTreeMap::from([
            ("CF_READ_TOKEN".into(), "keep-cf".into()),
            ("PRESENCE_CRON_ENABLED".into(), "true".into()),
            ("PRESENCE_LUMA_API_KEY".into(), "old-luma".into()),
            ("HOUSE_API_KEY".into(), "old-house".into()),
        ]);
        let incoming = BTreeMap::from([
            ("HOUSE_API_KEY".into(), "new-house".into()),
            (
                "ALERT_WEBHOOK_URL".into(),
                "https://alerts.example.test".into(),
            ),
        ]);
        merge_catalog_entries(&mut current, incoming);
        assert_eq!(
            current.get("CF_READ_TOKEN").map(String::as_str),
            Some("keep-cf")
        );
        assert_eq!(
            current.get("HOUSE_API_KEY").map(String::as_str),
            Some("new-house")
        );
        assert_eq!(
            current.get("ALERT_WEBHOOK_URL").map(String::as_str),
            Some("https://alerts.example.test")
        );
        assert!(!current.contains_key("PRESENCE_CRON_ENABLED"));
        assert!(!current.contains_key("PRESENCE_LUMA_API_KEY"));
    }
}
