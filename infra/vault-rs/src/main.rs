mod crypto;

use bytes::Bytes;
use chrono::{DateTime, Duration, NaiveDateTime, Utc};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::Incoming,
    header::{AUTHORIZATION, CONTENT_TYPE},
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Arc, Mutex},
};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio_postgres::NoTls;
use uuid::Uuid;
use zeroize::Zeroizing;

const GRANT_TTL_HOURS: i64 = 6;
const MAX_FAILED_ATTEMPTS: i32 = 5;
const LOCKOUT_MINUTES: i64 = 15;
const MAX_BODY_BYTES: usize = 16 * 1024;

struct Grant {
    grant_id: String,
    password_epoch: i32,
    expires_at: DateTime<Utc>,
    password_material: Zeroizing<String>,
}

struct VaultState {
    service_token: String,
    database_url: String,
    grants: Mutex<HashMap<String, Grant>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatusReq {
    user_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnlockReq {
    user_id: String,
    password: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LockReq {
    user_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignReq {
    user_id: String,
    grant_id: String,
    proposal_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FillReq {
    user_id: String,
    grant_id: String,
    wallet_id: String,
    #[allow(dead_code)]
    site: String,
}

#[derive(Serialize)]
struct ErrorBody {
    code: &'static str,
    message: &'static str,
}

struct VaultErr {
    status: StatusCode,
    code: &'static str,
    message: &'static str,
}

impl VaultErr {
    fn of(code: &'static str) -> Self {
        let (status, message) = match code {
            "not_configured" => (StatusCode::CONFLICT, "No wallet password is set yet."),
            "password_rejected" => (StatusCode::UNAUTHORIZED, "The wallet password could not be verified."),
            "vault_locked" => (StatusCode::FORBIDDEN, "The wallet vault is locked."),
            "grant_expired" => (StatusCode::FORBIDDEN, "The wallet vault unlock has expired."),
            "grant_mismatch" => (StatusCode::FORBIDDEN, "The unlock grant does not match."),
            "epoch_mismatch" => (StatusCode::FORBIDDEN, "The wallet password changed; unlock again."),
            "operation_not_allowed" => (StatusCode::FORBIDDEN, "The unlock grant does not allow this operation."),
            "wallet_not_found" => (StatusCode::NOT_FOUND, "Wallet not found."),
            "wallet_not_migrated" => (StatusCode::CONFLICT, "The wallet is not protected by the wallet password yet."),
            "proposal_not_found" => (StatusCode::NOT_FOUND, "Proposal not found."),
            "proposal_not_signable" => (StatusCode::CONFLICT, "The proposal is no longer available to sign."),
            "proposal_tampered" => (StatusCode::CONFLICT, "The proposal does not match its recorded fingerprint."),
            "wallet_key_mismatch" => (StatusCode::CONFLICT, "The wallet key does not match the proposal's recorded sender."),
            "wallet_key_unreadable" => (StatusCode::INTERNAL_SERVER_ERROR, "The wallet's stored key could not be read as a signing key."),
            "legacy_path_ambiguous" => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "This wallet's key came from a seed phrase, whose account path is not recorded, so it cannot be signed from here.",
            ),
            "fill_not_enabled" => (StatusCode::CONFLICT, "Wallet filling is not available yet."),
            _ => (StatusCode::INTERNAL_SERVER_ERROR, "The vault could not complete the request."),
        };
        Self { status, code, message }
    }
}

fn json_response(status: StatusCode, body: impl Serialize) -> Response<Full<Bytes>> {
    let bytes = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::from(bytes)))
        .unwrap()
}

fn valid_bearer(header: Option<&str>, expected: &str) -> bool {
    let Some(raw) = header else { return false };
    let Some(token) = raw.strip_prefix("Bearer ").or_else(|| raw.strip_prefix("bearer ")) else {
        return false;
    };
    let a = token.trim().as_bytes();
    let b = expected.as_bytes();
    a.len() == b.len() && bool::from(a.ct_eq(b))
}

fn valid_id(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max
}

async fn connect_db(url: &str) -> Result<tokio_postgres::Client, VaultErr> {
    let (client, connection) = tokio_postgres::connect(url, NoTls)
        .await
        .map_err(|_| VaultErr::of("internal_error"))?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    Ok(client)
}

/// Bind Postgres RLS session scope strictly to this owner's `userId` (all vault tables
/// — wallet_vaults, vault_unlocks, wallet_proposals, user_wallets — enforce RLS via app.user_id).
async fn scope_tenant(client: &tokio_postgres::Client, user_id: &str) -> Result<(), VaultErr> {
    client
        .execute(
            "SELECT set_config('app.user_id', $1, false)",
            &[&user_id],
        )
        .await
        .map_err(|_| VaultErr::of("internal_error"))?;
    Ok(())
}

async fn fetch_vault_epoch(client: &tokio_postgres::Client, user_id: &str) -> Result<(bool, Option<i32>), VaultErr> {
    let row = client
        .query_opt(
            r#"SELECT "passwordEpoch" FROM wallet_vaults WHERE "userId" = $1"#,
            &[&user_id],
        )
        .await
        .map_err(|_| VaultErr::of("internal_error"))?;
    match row {
        Some(r) => Ok((true, Some(r.get::<_, i32>(0)))),
        None => Ok((false, None)),
    }
}

async fn record_lock(client: &tokio_postgres::Client, user_id: &str, grant_id: &str) {
    let _ = client
        .execute(
            r#"UPDATE vault_unlocks SET "revokedAt" = NOW() WHERE "userId" = $1 AND "grantId" = $2 AND "revokedAt" IS NULL"#,
            &[&user_id, &grant_id],
        )
        .await;
}

async fn handle_status(state: &VaultState, req: StatusReq) -> Result<serde_json::Value, VaultErr> {
    let client = connect_db(&state.database_url).await?;
    scope_tenant(&client, &req.user_id).await?;
    let (configured, password_epoch) = fetch_vault_epoch(&client, &req.user_id).await?;
    let now = Utc::now();

    let mut revoked_grant: Option<String> = None;
    let (unlocked, expires_at) = {
        let mut map = state.grants.lock().unwrap();
        match map.get(&req.user_id) {
            Some(g) => {
                let live = now < g.expires_at
                    && configured
                    && password_epoch == Some(g.password_epoch);
                if live {
                    (true, Some(g.expires_at.to_rfc3339()))
                } else {
                    revoked_grant = Some(g.grant_id.clone());
                    map.remove(&req.user_id);
                    (false, None)
                }
            }
            None => (false, None),
        }
    };
    if let Some(gid) = revoked_grant {
        record_lock(&client, &req.user_id, &gid).await;
    }
    Ok(serde_json::json!({
        "configured": configured,
        "unlocked": unlocked,
        "expiresAt": expires_at,
        "passwordEpoch": password_epoch,
    }))
}

async fn handle_unlock(state: &VaultState, req: UnlockReq) -> Result<serde_json::Value, VaultErr> {
    let client = connect_db(&state.database_url).await?;
    scope_tenant(&client, &req.user_id).await?;
    let row = client
        .query_opt(
            r#"SELECT "passwordVerifier", "passwordEpoch", "failedAttempts", "lockedUntil"
               FROM wallet_vaults WHERE "userId" = $1"#,
            &[&req.user_id],
        )
        .await
        .map_err(|_| VaultErr::of("internal_error"))?;

    let row = match row {
        Some(r) => r,
        None => return Err(VaultErr::of("not_configured")),
    };
    let verifier: String = row.get(0);
    let password_epoch: i32 = row.get(1);
    let failed_attempts: i32 = row.get(2);
    let locked_until: Option<NaiveDateTime> = row.get(3);
    let now = Utc::now();

    if let Some(until) = locked_until {
        if until > now.naive_utc() {
            return Err(VaultErr::of("password_rejected"));
        }
    }

    let ok = tokio::task::spawn_blocking({
        let pw = req.password.clone();
        move || crypto::verify_password(&verifier, &pw)
    })
    .await
    .unwrap_or(false);

    if !ok {
        let _ = failed_attempts;
        let lockout_until = (now + Duration::minutes(LOCKOUT_MINUTES)).naive_utc();
        let _ = client
            .execute(
                r#"UPDATE wallet_vaults
                   SET "failedAttempts" = "failedAttempts" + 1,
                       "lockedUntil" = CASE
                         WHEN "failedAttempts" + 1 >= $2 THEN $3
                         ELSE "lockedUntil"
                       END
                   WHERE "userId" = $1"#,
                &[&req.user_id, &MAX_FAILED_ATTEMPTS, &lockout_until],
            )
            .await;
        return Err(VaultErr::of("password_rejected"));
    }

    let _ = client
        .execute(
            r#"UPDATE wallet_vaults SET "failedAttempts" = 0, "lockedUntil" = NULL WHERE "userId" = $1"#,
            &[&req.user_id],
        )
        .await;

    let grant_id = Uuid::new_v4().to_string();
    let issued_at = Utc::now();
    let expires_at = issued_at + Duration::hours(GRANT_TTL_HOURS);
    let audit_id = format!("v{}", Uuid::new_v4().simple());

    let replaced = {
        let mut map = state.grants.lock().unwrap();
        map.insert(
            req.user_id.clone(),
            Grant {
                grant_id: grant_id.clone(),
                password_epoch,
                expires_at,
                password_material: Zeroizing::new(req.password),
            },
        )
    };
    if let Some(old) = replaced {
        record_lock(&client, &req.user_id, &old.grant_id).await;
    }

    if client
        .execute(
            r#"INSERT INTO vault_unlocks (id, "userId", "grantId", "passwordEpoch", "issuedAt", "expiresAt")
               VALUES ($1, $2, $3, $4, $5, $6)"#,
            &[&audit_id, &req.user_id, &grant_id, &password_epoch, &issued_at.naive_utc(), &expires_at.naive_utc()],
        )
        .await
        .is_err()
    {
        state.grants.lock().unwrap().remove(&req.user_id);
        return Err(VaultErr::of("internal_error"));
    }

    Ok(serde_json::json!({
        "grantId": grant_id,
        "expiresAt": expires_at.to_rfc3339(),
        "passwordEpoch": password_epoch,
    }))
}

async fn handle_lock(state: &VaultState, req: LockReq) -> Result<serde_json::Value, VaultErr> {
    let removed = state.grants.lock().unwrap().remove(&req.user_id);
    if let Some(grant) = removed {
        if let Ok(client) = connect_db(&state.database_url).await {
            if scope_tenant(&client, &req.user_id).await.is_ok() {
                record_lock(&client, &req.user_id, &grant.grant_id).await;
            }
        }
    }
    Ok(serde_json::json!({ "locked": true }))
}

async fn require_live_grant(
    state: &VaultState,
    client: &tokio_postgres::Client,
    user_id: &str,
    grant_id: &str,
) -> Result<Zeroizing<String>, VaultErr> {
    let (configured, current_epoch) = fetch_vault_epoch(client, user_id).await?;
    let now = Utc::now();
    let mut to_revoke: Option<String> = None;
    let res = {
        let mut map = state.grants.lock().unwrap();
        let Some(g) = map.get(user_id) else {
            return Err(VaultErr::of("vault_locked"));
        };
        if now >= g.expires_at {
            to_revoke = Some(g.grant_id.clone());
            map.remove(user_id);
            Err(VaultErr::of("grant_expired"))
        } else if g.grant_id != grant_id {
            Err(VaultErr::of("grant_mismatch"))
        } else if !configured || current_epoch != Some(g.password_epoch) {
            to_revoke = Some(g.grant_id.clone());
            map.remove(user_id);
            Err(VaultErr::of("epoch_mismatch"))
        } else {
            Ok(Zeroizing::new((*g.password_material).clone()))
        }
    };
    if let Some(gid) = to_revoke {
        record_lock(client, user_id, &gid).await;
    }
    res
}

async fn require_migrated_wallet(
    client: &tokio_postgres::Client,
    user_id: &str,
    wallet_id: &str,
) -> Result<(), VaultErr> {
    let row = client
        .query_opt(
            r#"SELECT "migrationStatus" FROM user_wallets WHERE id = $1 AND "userId" = $2 AND "removedAt" IS NULL"#,
            &[&wallet_id, &user_id],
        )
        .await
        .map_err(|_| VaultErr::of("internal_error"))?;
    let status: String = match row {
        Some(r) => r.get(0),
        None => return Err(VaultErr::of("wallet_not_found")),
    };
    if status != "migrated" {
        return Err(VaultErr::of("wallet_not_migrated"));
    }
    Ok(())
}

async fn handle_sign(state: &VaultState, req: SignReq) -> Result<serde_json::Value, VaultErr> {
    let client = connect_db(&state.database_url).await?;
    scope_tenant(&client, &req.user_id).await?;
    let password = require_live_grant(state, &client, &req.user_id, &req.grant_id).await?;

    let row = client
        .query_opt(
            r#"SELECT id, "walletId", "fromAddress", "chainId", "to", "amountWei", data, nonce,
                      "gasLimit", "maxFeePerGas", "maxPriorityFeePerGas", status, "canonicalHash", "expiresAt"
               FROM wallet_proposals WHERE id = $1 AND "userId" = $2"#,
            &[&req.proposal_id, &req.user_id],
        )
        .await
        .map_err(|_| VaultErr::of("internal_error"))?;
    let row = match row {
        Some(r) => r,
        None => return Err(VaultErr::of("proposal_not_found")),
    };

    let wallet_id: String = row.get(1);
    let from_address: String = row.get(2);
    let chain_id: i32 = row.get(3);
    let to: Option<String> = row.get(4);
    let amount_wei: String = row.get(5);
    let data: Option<String> = row.get(6);
    let nonce: i32 = row.get(7);
    let gas_limit: String = row.get(8);
    let max_fee_per_gas: String = row.get(9);
    let max_priority_fee_per_gas: String = row.get(10);
    let status: String = row.get(11);
    let stored_hash: String = row.get(12);
    let expires_at: NaiveDateTime = row.get(13);

    if status != "proposed" || expires_at <= Utc::now().naive_utc() {
        return Err(VaultErr::of("proposal_not_signable"));
    }

    let computed_hash = crypto::proposal_canonical_hash(
        chain_id as i64,
        &from_address,
        to.as_deref(),
        &amount_wei,
        data.as_deref(),
        nonce as i64,
        &gas_limit,
        &max_fee_per_gas,
        &max_priority_fee_per_gas,
    );
    if computed_hash != stored_hash {
        return Err(VaultErr::of("proposal_tampered"));
    }

    require_migrated_wallet(&client, &req.user_id, &wallet_id).await?;

    let env_row = client
        .query_opt(
            r#"SELECT "keyCiphertext", "passwordWrap" FROM user_wallets
               WHERE id = $1 AND "userId" = $2 AND "removedAt" IS NULL"#,
            &[&wallet_id, &req.user_id],
        )
        .await
        .map_err(|_| VaultErr::of("internal_error"))?;
    let env_row = match env_row {
        Some(r) => r,
        None => return Err(VaultErr::of("wallet_not_found")),
    };
    let key_ciphertext: Option<String> = env_row.get(0);
    let password_wrap: Option<String> = env_row.get(1);
    let (Some(kc), Some(pw)) = (key_ciphertext, password_wrap) else {
        return Err(VaultErr::of("wallet_not_found"));
    };

    let signed = tokio::task::spawn_blocking(move || {
        let opened = crypto::open_wallet_key_with_password(&wallet_id, &pw, &kc, &password)
            .map_err(|_| VaultErr::of("internal_error"))?;
        let priv_key = crypto::wallet_signing_key(&opened).map_err(|e| match e {
            crypto::KeyDecodeError::LegacyPathAmbiguous => VaultErr::of("legacy_path_ambiguous"),
            crypto::KeyDecodeError::Unreadable => VaultErr::of("wallet_key_unreadable"),
        })?;
        let signed = crypto::sign_eip1559_transaction(
            chain_id as i64,
            nonce as i64,
            to.as_deref(),
            &amount_wei,
            data.as_deref(),
            &gas_limit,
            &max_fee_per_gas,
            &max_priority_fee_per_gas,
            &priv_key,
        )
        .map_err(|_| VaultErr::of("internal_error"))?;
        if signed.from.to_lowercase() != from_address.to_lowercase() {
            return Err(VaultErr::of("wallet_key_mismatch"));
        }
        Ok(signed)
    })
    .await
    .map_err(|_| VaultErr::of("internal_error"))??;

    Ok(serde_json::json!({
        "signedTransaction": signed.signed_transaction,
        "transactionHash": signed.transaction_hash,
        "from": signed.from,
    }))
}

async fn handle_fill(state: &VaultState, req: FillReq) -> Result<serde_json::Value, VaultErr> {
    let client = connect_db(&state.database_url).await?;
    scope_tenant(&client, &req.user_id).await?;
    let _ = require_live_grant(state, &client, &req.user_id, &req.grant_id).await?;
    require_migrated_wallet(&client, &req.user_id, &req.wallet_id).await?;
    Err(VaultErr::of("fill_not_enabled"))
}

async fn handle_request(
    req: Request<Incoming>,
    state: Arc<VaultState>,
) -> Result<Response<Full<Bytes>>, hyper::Error> {
    let method = req.method().clone();
    let path = req.uri().path().to_string();

    if method == Method::GET && path == "/health" {
        return Ok(json_response(StatusCode::OK, serde_json::json!({ "ok": true })));
    }

    if path.starts_with("/v1/") {
        let auth = req.headers().get(AUTHORIZATION).and_then(|v| v.to_str().ok());
        if !valid_bearer(auth, &state.service_token) {
            return Ok(json_response(
                StatusCode::UNAUTHORIZED,
                ErrorBody {
                    code: "unauthorized",
                    message: "The vault refused the service credential.",
                },
            ));
        }
    }

    if method != Method::POST {
        return Ok(json_response(
            StatusCode::NOT_FOUND,
            ErrorBody {
                code: "not_found",
                message: "Route not found.",
            },
        ));
    }

    let body_bytes = match Limited::new(req.into_body(), MAX_BODY_BYTES).collect().await {
        Ok(b) => b.to_bytes(),
        Err(_) => {
            return Ok(json_response(
                StatusCode::BAD_REQUEST,
                ErrorBody {
                    code: "invalid_request",
                    message: "The vault refused the request.",
                },
            ))
        }
    };

    let invalid = || {
        json_response(
            StatusCode::BAD_REQUEST,
            ErrorBody {
                code: "invalid_request",
                message: "The vault refused the request.",
            },
        )
    };

    let result = match path.as_str() {
        "/v1/status" => match serde_json::from_slice::<StatusReq>(&body_bytes) {
            Ok(p) if valid_id(&p.user_id, 128) => handle_status(&state, p).await,
            _ => return Ok(invalid()),
        },
        "/v1/unlock" => match serde_json::from_slice::<UnlockReq>(&body_bytes) {
            Ok(p) if valid_id(&p.user_id, 128) && valid_id(&p.password, 1024) => {
                handle_unlock(&state, p).await
            }
            _ => return Ok(invalid()),
        },
        "/v1/lock" => match serde_json::from_slice::<LockReq>(&body_bytes) {
            Ok(p) if valid_id(&p.user_id, 128) => handle_lock(&state, p).await,
            _ => return Ok(invalid()),
        },
        "/v1/sign" => match serde_json::from_slice::<SignReq>(&body_bytes) {
            Ok(p)
                if valid_id(&p.user_id, 128)
                    && valid_id(&p.grant_id, 128)
                    && valid_id(&p.proposal_id, 128) =>
            {
                handle_sign(&state, p).await
            }
            _ => return Ok(invalid()),
        },
        "/v1/fill" => match serde_json::from_slice::<FillReq>(&body_bytes) {
            Ok(p)
                if valid_id(&p.user_id, 128)
                    && valid_id(&p.grant_id, 128)
                    && valid_id(&p.wallet_id, 128)
                    && valid_id(&p.site, 2048) =>
            {
                handle_fill(&state, p).await
            }
            _ => return Ok(invalid()),
        },
        _ => {
            return Ok(json_response(
                StatusCode::NOT_FOUND,
                ErrorBody {
                    code: "not_found",
                    message: "Route not found.",
                },
            ))
        }
    };

    Ok(match result {
        Ok(val) => json_response(StatusCode::OK, val),
        Err(err) => json_response(
            err.status,
            ErrorBody {
                code: err.code,
                message: err.message,
            },
        ),
    })
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let database_url = std::env::var("DATABASE_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .expect("Set DATABASE_URL for the vault service.");
    let service_token = std::env::var("VAULT_SERVICE_TOKEN")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .expect("Set VAULT_SERVICE_TOKEN for the vault service.");
    let host = std::env::var("VAULT_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let port: u16 = std::env::var("VAULT_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(7092);

    let state = Arc::new(VaultState {
        service_token,
        database_url,
        grants: Mutex::new(HashMap::new()),
    });

    let addr: SocketAddr = format!("{host}:{port}").parse().expect("valid VAULT_HOST:VAULT_PORT");
    let listener = TcpListener::bind(addr).await.expect("bind vault port");
    eprintln!(r#"{{"level":"info","service":"vault","msg":"rakazo-vault listening","http.host":"{host}","http.port":{port}}}"#);

    let shutdown = async {
        let ctrl_c = async {
            let _ = tokio::signal::ctrl_c().await;
        };
        #[cfg(unix)]
        let terminate = async {
            if let Ok(mut sig) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                sig.recv().await;
            }
        };
        #[cfg(not(unix))]
        let terminate = std::future::pending::<()>();
        tokio::select! {
            _ = ctrl_c => {},
            _ = terminate => {},
        }
    };
    tokio::pin!(shutdown);

    loop {
        tokio::select! {
            _ = &mut shutdown => {
                if let Ok(mut map) = state.grants.lock() {
                    map.clear();
                }
                eprintln!(r#"{{"level":"info","service":"vault","msg":"rakazo-vault shutting down; grants cleared"}}"#);
                break;
            }
            accepted = listener.accept() => {
                let (stream, _) = match accepted {
                    Ok(conn) => conn,
                    Err(_) => continue,
                };
                let io = TokioIo::new(stream);
                let st = state.clone();
                tokio::spawn(async move {
                    let svc = service_fn(move |req| handle_request(req, st.clone()));
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        }
    }
}
