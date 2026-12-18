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
    /// Approved, but not yet activated by the new device. Only the owner sees these.
    #[ts(type = "number | null")]
    pub pending_until: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct DeviceApproval {
    pub challenge: String,
    pub name: String,
    pub role: DeviceRole,
    pub transfer: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub isolated: Option<bool>,
    #[ts(type = "number")]
    pub expires: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CloudRequest {
    /// A paired device checks a new hostname before disclosing a token.
    VerifyDomain {
        protocol: u32,
        nonce: String,
    },
    Enroll {
        protocol: u32,
        code: String,
        /// SHA-256 of the secret held only on the requesting device.
        proof: String,
        relay_hash: String,
        public_key: String,
        role: DeviceRole,
        name: String,
    },
    Verify {
        protocol: u32,
        challenge: String,
        verifier: String,
    },
    /// A machine has stored its credential and may start the service later.
    ConfirmMachine {
        protocol: u32,
        token: String,
        machine_id: String,
    },
    Devices {
        protocol: u32,
        token: String,
    },
    InviteMachine {
        protocol: u32,
        token: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        isolated: Option<bool>,
    },
    Leave {
        protocol: u32,
        token: String,
    },
    Decide {
        protocol: u32,
        token: String,
        challenge: String,
        allow: bool,
        #[serde(default)]
        isolated: bool,
    },
    TransferTrust {
        protocol: u32,
        token: String,
        id: String,
    },
    Revoke {
        protocol: u32,
        token: String,
        id: String,
    },
    Isolate {
        protocol: u32,
        token: String,
        id: String,
        isolated: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CloudReply {
    DomainProof {
        proof: String,
    },
    Challenge {
        protocol: u32,
        challenge: String,
    },
    Enrolled {
        protocol: u32,
        token: String,
        id: String,
    },
    Devices {
        devices: Vec<DeviceInfo>,
    },
    Confirmed,
    Left,
    Invitation {
        code: String,
    },
    Rejected {
        reason: String,
    },
}

/// The socket owns the challenge. The signed body is the original JSON
/// string, so implementations do not have to canonicalize JSON.
#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubHandshake {
    Identify,
    Nonce {
        nonce: String,
    },
    Signed {
        signing_key: String,
        signature: String,
        body: String,
    },
}
