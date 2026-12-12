// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

fn main() {
    #[cfg(target_os = "windows")]
    {
        embed_manifest::embed_manifest_file("ramulus-computer-uia.manifest")
            .expect("failed to embed ramulus-computer-uia.manifest");
        println!("cargo:rerun-if-changed=ramulus-computer-uia.manifest");
    }
}
