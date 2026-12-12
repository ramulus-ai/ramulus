// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Portal/libei probe that establishes the session and enumerates readiness
//! without sending keyboard or pointer input.

fn main() {
    ramulus_computer_linux::wayland::libei::ensure_started().expect("start libei worker");
    let keyboard = ramulus_computer_linux::wayland::libei::wait_keyboard_ready();
    let pointer = ramulus_computer_linux::wayland::libei::wait_pointer_ready();
    let scroll = ramulus_computer_linux::wayland::libei::wait_scroll_ready();
    println!("keyboard={keyboard:?}");
    println!("pointer={pointer:?}");
    println!("scroll={scroll:?}");
    ramulus_computer_linux::wayland::libei::shutdown();
}
