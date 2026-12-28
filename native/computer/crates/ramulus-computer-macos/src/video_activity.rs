// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

use objc2::rc::Retained;
use objc2::runtime::{NSObjectProtocol, ProtocolObject};
use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};

/// Keep background capture latency-sensitive only while the stream is live.
/// The system may still sleep when idle.
pub(crate) struct VideoActivity(Retained<ProtocolObject<dyn NSObjectProtocol>>);

impl VideoActivity {
    pub(crate) fn begin(reason: &str) -> Self {
        Self(NSProcessInfo::processInfo().beginActivityWithOptions_reason(
            NSActivityOptions::UserInitiatedAllowingIdleSystemSleep | NSActivityOptions::LatencyCritical,
            &NSString::from_str(reason),
        ))
    }
}

impl Drop for VideoActivity {
    fn drop(&mut self) {
        // SAFETY: This exact activity token is consumed once on every exit.
        unsafe { NSProcessInfo::processInfo().endActivity(&self.0) }
    }
}
