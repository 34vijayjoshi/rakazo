use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use k256::ecdsa::SigningKey;
use num_bigint::BigUint;
use scrypt::{scrypt, Params as ScryptParams};
use serde::Deserialize;
use sha2::{Digest as Sha2Digest, Sha256};
use sha3::Keccak256;
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

const FORMAT_PREFIX: &str = "pw-v1:";
const KEY_FORMAT_PREFIX: &str = "pwk-v1:";
const AAD_PURPOSE: &str = "private-key-password-envelope-v1";
const SALT_BYTES: usize = 16;
const NONCE_BYTES: usize = 12;
const TAG_BYTES: usize = 16;
const VERIFIER_BYTES: usize = 32;
const DEK_BYTES: usize = 32;
const MAX_VERIFIER_CHARS: usize = 1024;
const MAX_PASSWORD_ENVELOPE_CHARS: usize = 1024;
const MAX_KEY_CIPHERTEXT_CHARS: usize = 2048;

const PARAM_N_MIN: u32 = 1 << 15; // 32768
const PARAM_N_MAX: u32 = 1 << 17; // 131072
const PARAM_R_MIN: u32 = 8;
const PARAM_R_MAX: u32 = 8;
const PARAM_P_MIN: u32 = 1;
const PARAM_P_MAX: u32 = 8;
const MAX_KDF_WORK: u64 = 1 << 22;

#[derive(Deserialize)]
struct VerifierPayload {
    kdf: String,
    #[serde(rename = "N")]
    n: u32,
    r: u32,
    p: u32,
    salt: String,
    hash: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PasswordWrapPayload {
    kdf: String,
    #[serde(rename = "N")]
    n: u32,
    r: u32,
    p: u32,
    salt: String,
    nonce: String,
    tag: String,
    wrapped_dek: String,
}

#[derive(Deserialize)]
struct KeyCiphertextPayload {
    nonce: String,
    tag: String,
    ciphertext: String,
}

fn check_scrypt_params(n: u32, r: u32, p: u32) -> Result<ScryptParams, ()> {
    if !n.is_power_of_two() || n < PARAM_N_MIN || n > PARAM_N_MAX {
        return Err(());
    }
    if r < PARAM_R_MIN || r > PARAM_R_MAX || p < PARAM_P_MIN || p > PARAM_P_MAX {
        return Err(());
    }
    if (n as u64) * (r as u64) * (p as u64) > MAX_KDF_WORK {
        return Err(());
    }
    let log_n = n.trailing_zeros() as u8;
    ScryptParams::new(log_n, r, p, 32).map_err(|_| ())
}

fn derive_scrypt(password: &[u8], salt: &[u8], n: u32, r: u32, p: u32) -> Result<Zeroizing<Vec<u8>>, ()> {
    let params = check_scrypt_params(n, r, p)?;
    let mut out = Zeroizing::new(vec![0u8; VERIFIER_BYTES]);
    scrypt(password, salt, &params, &mut out).map_err(|_| ())?;
    Ok(out)
}

/// Constant-time verification of a `pw-v1:` scrypt verifier.
pub fn verify_password(verifier: &str, password: &str) -> bool {
    if !verifier.starts_with(FORMAT_PREFIX) || verifier.len() > MAX_VERIFIER_CHARS {
        return false;
    }
    let raw = &verifier[FORMAT_PREFIX.len()..];
    let parsed: VerifierPayload = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(_) => return false,
    };
    if parsed.kdf != "scrypt" {
        return false;
    }
    let salt = match BASE64.decode(&parsed.salt) {
        Ok(b) if b.len() == SALT_BYTES => b,
        _ => return false,
    };
    let expected = match BASE64.decode(&parsed.hash) {
        Ok(b) if b.len() == VERIFIER_BYTES => b,
        _ => return false,
    };
    let actual = match derive_scrypt(password.as_bytes(), &salt, parsed.n, parsed.r, parsed.p) {
        Ok(v) => v,
        Err(_) => return false,
    };
    actual.as_slice().ct_eq(expected.as_slice()).into()
}

fn aad_for(wallet_id: &str, role: &str) -> Vec<u8> {
    format!("{wallet_id}||{AAD_PURPOSE}||{role}").into_bytes()
}

fn decrypt_gcm(key: &[u8], aad: &[u8], nonce_bytes: &[u8], tag_bytes: &[u8], ct: &[u8]) -> Result<Zeroizing<Vec<u8>>, ()> {
    if key.len() != 32 || nonce_bytes.len() != NONCE_BYTES || tag_bytes.len() != TAG_BYTES {
        return Err(());
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| ())?;
    let nonce = Nonce::from_slice(nonce_bytes);
    let mut combined = Vec::with_capacity(ct.len() + tag_bytes.len());
    combined.extend_from_slice(ct);
    combined.extend_from_slice(tag_bytes);
    let pt = cipher
        .decrypt(nonce, Payload { msg: &combined, aad })
        .map_err(|_| ())?;
    Ok(Zeroizing::new(pt))
}

/// Unwraps the DEK from `password_wrap` (`pw-v1:`) and decrypts `key_ciphertext` (`pwk-v1:`).
fn is_valid_wallet_id(wallet_id: &str) -> bool {
    let bytes = wallet_id.as_bytes();
    bytes.len() == 25
        && bytes[0] == b'c'
        && bytes[1..].iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

pub fn open_wallet_key_with_password(
    wallet_id: &str,
    password_wrap: &str,
    key_ciphertext: &str,
    password: &str,
) -> Result<Zeroizing<Vec<u8>>, ()> {
    if !is_valid_wallet_id(wallet_id) {
        return Err(());
    }
    if !password_wrap.starts_with(FORMAT_PREFIX) || password_wrap.len() > MAX_PASSWORD_ENVELOPE_CHARS {
        return Err(());
    }
    if !key_ciphertext.starts_with(KEY_FORMAT_PREFIX) || key_ciphertext.len() > MAX_KEY_CIPHERTEXT_CHARS {
        return Err(());
    }
    let wrap: PasswordWrapPayload = serde_json::from_str(&password_wrap[FORMAT_PREFIX.len()..]).map_err(|_| ())?;
    if wrap.kdf != "scrypt" {
        return Err(());
    }
    let salt = BASE64.decode(&wrap.salt).map_err(|_| ())?;
    let nonce = BASE64.decode(&wrap.nonce).map_err(|_| ())?;
    let tag = BASE64.decode(&wrap.tag).map_err(|_| ())?;
    let wrapped_dek = BASE64.decode(&wrap.wrapped_dek).map_err(|_| ())?;
    if salt.len() != SALT_BYTES || wrapped_dek.len() != DEK_BYTES {
        return Err(());
    }
    let kek = derive_scrypt(password.as_bytes(), &salt, wrap.n, wrap.r, wrap.p)?;
    let dek = decrypt_gcm(&kek, &aad_for(wallet_id, "password-dek-wrap"), &nonce, &tag, &wrapped_dek)?;
    if dek.len() != DEK_BYTES {
        return Err(());
    }

    let kc: KeyCiphertextPayload = serde_json::from_str(&key_ciphertext[KEY_FORMAT_PREFIX.len()..]).map_err(|_| ())?;
    let knonce = BASE64.decode(&kc.nonce).map_err(|_| ())?;
    let ktag = BASE64.decode(&kc.tag).map_err(|_| ())?;
    let kct = BASE64.decode(&kc.ciphertext).map_err(|_| ())?;
    decrypt_gcm(&dek, &aad_for(wallet_id, "private-key"), &knonce, &ktag, &kct)
}

pub enum KeyDecodeError {
    LegacyPathAmbiguous,
    Unreadable,
}

pub fn wallet_signing_key(opened: &[u8]) -> Result<Zeroizing<[u8; 32]>, KeyDecodeError> {
    if opened.len() == 32 {
        let mut out = Zeroizing::new([0u8; 32]);
        out.copy_from_slice(opened);
        return Ok(out);
    }
    let text = std::str::from_utf8(opened).map_err(|_| KeyDecodeError::Unreadable)?.trim();
    let hex_str = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")).unwrap_or(text);
    if hex_str.len() == 64 && hex_str.bytes().all(|b| b.is_ascii_hexdigit()) {
        let decoded = hex::decode(hex_str).map_err(|_| KeyDecodeError::Unreadable)?;
        let mut out = Zeroizing::new([0u8; 32]);
        out.copy_from_slice(&decoded);
        return Ok(out);
    }
    let words: Vec<&str> = text.split_whitespace().collect();
    if (12..=24).contains(&words.len())
        && words.iter().all(|w| !w.is_empty() && w.bytes().all(|b| b.is_ascii_alphabetic()))
    {
        return Err(KeyDecodeError::LegacyPathAmbiguous);
    }
    Err(KeyDecodeError::Unreadable)
}

/// Deterministic canonical JSON (sorted keys) + SHA-256 matching `walletProposalCanonicalHash`.
pub fn proposal_canonical_hash(
    chain_id: i64,
    from: &str,
    to: Option<&str>,
    value: &str,
    data: Option<&str>,
    nonce: i64,
    gas_limit: &str,
    max_fee_per_gas: &str,
    max_priority_fee_per_gas: &str,
) -> String {
    // Keys in exact lexicographical order:
    // chainId, data, from, gasLimit, maxFeePerGas, maxPriorityFeePerGas, nonce, to, value
    let data_json = match data {
        Some(d) => serde_json::to_string(&d.to_lowercase()).unwrap(),
        None => "null".to_string(),
    };
    let to_json = match to {
        Some(t) => serde_json::to_string(&t.to_lowercase()).unwrap(),
        None => "null".to_string(),
    };
    let canonical = format!(
        "{{\"chainId\":{},\"data\":{},\"from\":{},\"gasLimit\":{},\"maxFeePerGas\":{},\"maxPriorityFeePerGas\":{},\"nonce\":{},\"to\":{},\"value\":{}}}",
        chain_id,
        data_json,
        serde_json::to_string(&from.to_lowercase()).unwrap(),
        serde_json::to_string(gas_limit).unwrap(),
        serde_json::to_string(max_fee_per_gas).unwrap(),
        serde_json::to_string(max_priority_fee_per_gas).unwrap(),
        nonce,
        to_json,
        serde_json::to_string(value).unwrap(),
    );
    let mut hasher = Sha256::new();
    hasher.update(canonical.as_bytes());
    hex::encode(hasher.finalize())
}

fn minimal_u64(v: u64) -> Vec<u8> {
    if v == 0 {
        return Vec::new();
    }
    let bytes = v.to_be_bytes();
    let first = bytes.iter().position(|&b| b != 0).unwrap_or(8);
    bytes[first..].to_vec()
}

fn minimal_decimal(s: &str) -> Result<Vec<u8>, ()> {
    let n = BigUint::parse_bytes(s.as_bytes(), 10).ok_or(())?;
    if n == BigUint::from(0u8) {
        return Ok(Vec::new());
    }
    Ok(n.to_bytes_be())
}

fn decode_hex_field(s: Option<&str>) -> Result<Vec<u8>, ()> {
    let Some(raw) = s else {
        return Ok(Vec::new());
    };
    let stripped = raw.strip_prefix("0x").or_else(|| raw.strip_prefix("0X")).unwrap_or(raw);
    if stripped.is_empty() {
        return Ok(Vec::new());
    }
    hex::decode(stripped).map_err(|_| ())
}

fn rlp_len(len: usize, offset: u8) -> Vec<u8> {
    if len < 56 {
        vec![offset + (len as u8)]
    } else {
        let lb = minimal_u64(len as u64);
        let mut out = Vec::with_capacity(1 + lb.len());
        out.push(offset + 55 + (lb.len() as u8));
        out.extend_from_slice(&lb);
        out
    }
}

fn rlp_bytes(bytes: &[u8]) -> Vec<u8> {
    if bytes.len() == 1 && bytes[0] < 0x80 {
        return bytes.to_vec();
    }
    let mut out = rlp_len(bytes.len(), 0x80);
    out.extend_from_slice(bytes);
    out
}

fn rlp_list(items: &[Vec<u8>]) -> Vec<u8> {
    let total: usize = items.iter().map(|i| i.len()).sum();
    let mut out = rlp_len(total, 0xc0);
    for item in items {
        out.extend_from_slice(item);
    }
    out
}

pub struct SignedTx {
    pub signed_transaction: String,
    pub transaction_hash: String,
    pub from: String,
}

/// Sign an EIP-1559 (type-2) transaction with a 32-byte secp256k1 private key.
pub fn sign_eip1559_transaction(
    chain_id: i64,
    nonce: i64,
    to: Option<&str>,
    value: &str,
    data: Option<&str>,
    gas_limit: &str,
    max_fee_per_gas: &str,
    max_priority_fee_per_gas: &str,
    private_key: &[u8; 32],
) -> Result<SignedTx, ()> {
    if chain_id < 0 || nonce < 0 {
        return Err(());
    }
    let signing_key = SigningKey::from_bytes(private_key.into()).map_err(|_| ())?;
    let verifying_key = signing_key.verifying_key();
    let pub_uncompressed = verifying_key.to_encoded_point(false);
    let pub_bytes = &pub_uncompressed.as_bytes()[1..]; // 64 bytes
    let addr_hash = Keccak256::digest(pub_bytes);
    let from = format!("0x{}", hex::encode(&addr_hash[12..]));

    let mut fields = vec![
        rlp_bytes(&minimal_u64(chain_id as u64)),
        rlp_bytes(&minimal_u64(nonce as u64)),
        rlp_bytes(&minimal_decimal(max_priority_fee_per_gas)?),
        rlp_bytes(&minimal_decimal(max_fee_per_gas)?),
        rlp_bytes(&minimal_decimal(gas_limit)?),
        rlp_bytes(&decode_hex_field(to)?),
        rlp_bytes(&minimal_decimal(value)?),
        rlp_bytes(&decode_hex_field(data)?),
        rlp_list(&[]), // empty accessList
    ];

    let mut unsigned_payload = Vec::new();
    unsigned_payload.push(0x02);
    unsigned_payload.extend_from_slice(&rlp_list(&fields));
    let sighash = Keccak256::digest(&unsigned_payload);

    let (sig, recid) = signing_key
        .sign_prehash_recoverable(&sighash)
        .map_err(|_| ())?;
    let sig_bytes = sig.to_bytes();
    let r_trimmed = trim_leading_zeros(&sig_bytes[0..32]);
    let s_trimmed = trim_leading_zeros(&sig_bytes[32..64]);
    let y_parity = recid.to_byte() & 1;

    fields.push(rlp_bytes(&minimal_u64(y_parity as u64)));
    fields.push(rlp_bytes(r_trimmed));
    fields.push(rlp_bytes(s_trimmed));

    let mut signed_payload = Vec::new();
    signed_payload.push(0x02);
    signed_payload.extend_from_slice(&rlp_list(&fields));
    let tx_hash = Keccak256::digest(&signed_payload);

    Ok(SignedTx {
        signed_transaction: format!("0x{}", hex::encode(&signed_payload)),
        transaction_hash: format!("0x{}", hex::encode(tx_hash)),
        from,
    })
}

fn trim_leading_zeros(b: &[u8]) -> &[u8] {
    let idx = b.iter().position(|&x| x != 0).unwrap_or(b.len());
    &b[idx..]
}
