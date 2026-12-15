//! The optional hosted control connection. Only a control frame uses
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
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CloudRequest {
    Enroll {
        code: String,
        public_key: String,
        role: DeviceRole,
        name: String,
    },
    Verify {
        challenge: String,
        otp: String,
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
    Devices { devices: Vec<DeviceInfo> },
    Invitation { code: String },
    Refused { reason: String },
}
