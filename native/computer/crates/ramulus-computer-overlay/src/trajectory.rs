// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Planned agent-cursor trajectories.
//!
//! The motion math lives in the `ramulus-computer-motion` crate, the single source of
//! truth shared with the `@trycua/cursor-motion` web package. This module adapts the
//! driver's [`MotionConfig`] to it.

use crate::motion::MotionConfig;
pub use ramulus_computer_motion::ease;
pub use ramulus_computer_motion::path::{bow_path, cua_path, natural_side, ArcShape, Path};
pub use ramulus_computer_motion::plan::*;
pub use ramulus_computer_motion::rng::{hash_string, Rng};
pub use ramulus_computer_motion::{wrap_angle, Pt};

/// Plan one move for `motion.style`.
pub fn plan_move(motion: &MotionConfig, req: &MoveRequest) -> Trajectory {
    ramulus_computer_motion::plan_move(&motion.params(), req)
}
