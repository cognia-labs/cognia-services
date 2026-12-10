//! What `/healthz` advertises about this rendezvous, shared by both backends.

use serde::{Deserialize, Serialize};

use crate::proto::RelayLane;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    /// Every lane the server budgets separately. This build serves both;
    /// a deployment that drops the data lane would list only `signal`.
    pub lanes: Vec<String>,
    /// Convenience for the client: `lanes` contains `data`.
    pub relay_data_lane: bool,
    /// Compact binary data-lane forwarding.
    #[serde(default)]
    pub relay_binary_data: bool,
}

/// The capabilities of *this* build.
pub fn capabilities() -> Capabilities {
    let lanes = vec![
        RelayLane::Signal.as_str().to_string(),
        RelayLane::Data.as_str().to_string(),
    ];
    Capabilities {
        relay_data_lane: true,
        relay_binary_data: true,
        lanes,
    }
}

/// Every `/healthz` response carries this so a browser tab on any origin can
/// read it.
pub const CORS_ALLOW_ORIGIN_HEADER: (&str, &str) = ("access-control-allow-origin", "*");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn this_build_advertises_both_lanes_and_the_data_lane_flags() {
        let caps = capabilities();
        assert_eq!(caps.lanes, vec!["signal".to_string(), "data".to_string()]);
        assert!(caps.relay_data_lane);
        assert!(caps.relay_binary_data);
    }

    #[test]
    fn serializes_camel_case_for_the_renderer() {
        let json = serde_json::to_value(capabilities()).unwrap();
        assert_eq!(json["relayDataLane"], true);
        assert_eq!(json["relayBinaryData"], true);
        assert_eq!(json["lanes"][1], "data");
    }
}
