use unspool_proto::{
    device, is_hex, nostr,
    pairing::Transcript,
    seal,
    signal::{self, Description, Kind, Policy, Route},
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen(js_name = deviceId)]
pub fn device_id(public_key: &str) -> Option<String> {
    device::id(public_key)
}

#[wasm_bindgen(js_name = loginMessage)]
pub fn login_message(origin: &str, nonce: &str) -> String {
    device::login_message(origin, nonce)
}

#[wasm_bindgen(js_name = agreementMessage)]
pub fn agreement_message(public_key: &str) -> String {
    device::agreement_message(public_key)
}

#[wasm_bindgen(js_name = agreementPublicKey)]
pub fn agreement_public_key(secret: &[u8]) -> Option<String> {
    seal::agreement_public(secret)
}

#[wasm_bindgen(js_name = verifyDevice)]
pub fn verify_device(public_key: &str, message: &str, signature: &str) -> bool {
    device::verify(public_key, message, signature)
}

#[wasm_bindgen(js_name = pairMessage)]
pub fn pair_message(transcript: &str) -> String {
    device::pair_message(transcript)
}

#[wasm_bindgen(js_name = decodePairing)]
pub fn decode_pairing(payload: &str, id: &str, agreement_key: &str) -> Option<String> {
    let pair = Transcript::decode(payload)?;
    (pair.agreement_for(id) == Some(agreement_key)
        && pair.mac != pair.phone
        && device::id(&pair.mac_key).as_deref() == Some(&pair.mac)
        && device::id(&pair.phone_key).as_deref() == Some(&pair.phone)
        && seal::valid_agreement_key(&pair.mac_agree)
        && seal::valid_agreement_key(&pair.phone_agree)
        && is_hex(&pair.id, 16)
        && is_hex(&pair.root, 32)
        && is_hex(&pair.capability_hash, 32))
    .then(|| pair.encode())
}

#[wasm_bindgen(js_name = nostrPublicKey)]
pub fn nostr_public_key(secret: &[u8]) -> Option<String> {
    nostr::public_key(secret)
}

#[wasm_bindgen(js_name = nostrAuthorization)]
pub fn nostr_authorization(
    secret: &[u8],
    aux: &[u8],
    url: &str,
    body: &[u8],
    created_at: f64,
) -> Option<String> {
    nostr::authorization(secret, aux.try_into().ok()?, url, body, created_at as i64)
}

#[wasm_bindgen(js_name = signalMessage)]
pub fn signal_message(payload: &str) -> String {
    device::signal_message(payload)
}

#[wasm_bindgen(js_name = directSdpAllowed)]
pub fn direct_sdp_allowed(sdp: &str) -> bool {
    signal::sdp_allowed(sdp, Policy::Direct)
}

#[wasm_bindgen(js_name = directDescriptionMatches)]
pub fn direct_description_matches(
    payload: &str,
    pair: &str,
    from: &str,
    to: &str,
    kind: &str,
    now_ms: f64,
) -> bool {
    let kind = match kind {
        "offer" => Kind::Offer,
        "answer" => Kind::Answer,
        _ => return false,
    };
    Description::decode(payload).is_some_and(|description| {
        description.matches(
            Route {
                pair,
                from,
                to,
                kind,
                policy: Policy::Direct,
            },
            now_ms as i64,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_requires_the_pinned_device_agreement_key() {
        let mac_key = device::public_key(&[7; 32]).unwrap();
        let phone_key = device::public_key(&[8; 32]).unwrap();
        let pair = Transcript {
            version: Transcript::VERSION,
            id: "ab".repeat(16),
            root: "cd".repeat(32),
            mac: device::id(&mac_key).unwrap(),
            phone: device::id(&phone_key).unwrap(),
            mac_key,
            phone_key,
            mac_agree: agreement_public_key(&[9; 32]).unwrap(),
            phone_agree: agreement_public_key(&[10; 32]).unwrap(),
            capability_hash: "ef".repeat(32),
            expires: 100,
        };
        let encoded = pair.encode();
        assert_eq!(
            decode_pairing(&encoded, &pair.mac, &pair.mac_agree),
            Some(encoded.clone())
        );
        assert!(decode_pairing(&encoded, &pair.mac, &pair.phone_agree).is_none());
        assert!(decode_pairing(&encoded, &pair.phone, &pair.phone_agree).is_some());
        assert!(
            decode_pairing(
                &encoded.replacen("\"version\":2", "\"version\":1", 1),
                &pair.mac,
                &pair.mac_agree
            )
            .is_none()
        );
    }
}
