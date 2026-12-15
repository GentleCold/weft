//! The Worker control connection. Only a control frame uses
//! this endpoint. The session protocol stays inside a Noise tunnel.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DeviceRole {
    Client,
    Machine,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct DeviceInfo {
    pub id: String,
    pub role: DeviceRole,
    pub name: String,
    #[ts(type = "number")]
    pub added: u64,
    pub current: bool,
    pub trusted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct DeviceApproval {
    pub challenge: String,
    pub name: String,
    pub role: DeviceRole,
    pub transfer: bool,
    #[ts(type = "number")]
    pub expires: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CloudRequest {
    Enroll {
        code: String,
        /// SHA-256 of the secret held only on the requesting device.
        proof: String,
        relay_hash: String,
        public_key: String,
        role: DeviceRole,
        name: String,
    },
    Verify {
        challenge: String,
        verifier: String,
    },
    ResumeDevice {
        token: String,
    },
    Devices {
        token: String,
    },
    InviteMachine {
        token: String,
    },
    Leave {
        token: String,
    },
    Decide {
        token: String,
        challenge: String,
        allow: bool,
    },
    TransferTrust {
        token: String,
        id: String,
    },
    Revoke {
        token: String,
        id: String,
    },
    Isolate {
        token: String,
        id: String,
        isolated: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CloudReply {
    Challenge { challenge: String },
    Enrolled { token: String, id: String },
    Registered { id: String, role: DeviceRole },
    Devices { devices: Vec<DeviceInfo> },
    Invitation { code: String },
    Rejected { reason: String },
}

/// The socket owns the challenge. The signed body is the original JSON
/// string, so implementations do not have to canonicalize JSON.
#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubHandshake {
    Identify,
    Nonce {
        nonce: String,
        /// Only a registry with unsigned devices requests an X25519 binding.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        upgrade_key: Option<String>,
    },
    Signed {
        signing_key: String,
        signature: String,
        body: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        binding: Option<DeviceBinding>,
    },
}

#[derive(Debug, Serialize, Deserialize, TS)]
pub struct DeviceBinding {
    pub relay_hash: String,
    pub mac: String,
}
