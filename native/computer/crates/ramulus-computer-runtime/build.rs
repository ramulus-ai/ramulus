// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        // This crate builds an rlib. Its test executables need the Swift
        // runtime for ScreenCaptureKit, even when a dependency sets its own
        // rpath. Avoid duplicating a path already supplied by the workspace.
        let rustflags = std::env::var("CARGO_ENCODED_RUSTFLAGS").unwrap_or_default();
        if !rustflags
            .split('\x1f')
            .any(|arg| arg == "link-arg=-Wl,-rpath,/usr/lib/swift")
        {
            println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
        }
        println!("cargo:rustc-link-arg=-Wl,-rpath,@loader_path");
    }
}
