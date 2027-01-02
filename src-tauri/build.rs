fn main() {
    println!("cargo:rustc-check-cfg=cfg(panetide_vault)");
    for path in [
        "src/session.cjs",
        "src/agent-registry.json",
        "src/agent-releases.json",
        "src/conversation.cjs",
        "src/codex-history.cjs",
        "src/revise.cjs",
        "src/workspace-shell.cjs",
        "src/codex-settings.cjs",
        "src/codex-menu.cjs",
        "src/codex-stdio.cjs",
        "src/codex-skills.cjs",
        "src/images.cjs",
        "src/station.cjs",
        "../scripts/pack-session.mjs",
        "../scripts/pack-claude.mjs",
        "../package.json",
        "../package-lock.json",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        for path in [
            "src/tray_windows.c",
            "../scripts/display-theme.mjs",
            "../src/appearance.ts",
        ] {
            println!("cargo:rerun-if-changed={path}");
        }
        let palette = std::process::Command::new("node")
            .arg("../scripts/display-theme.mjs")
            .arg("--tray")
            .output()
            .unwrap();
        assert!(palette.status.success());
        std::fs::write(out.join("tray_colors.h"), palette.stdout).unwrap();
        cc::Build::new()
            .include(&out)
            .file("src/tray_windows.c")
            .compile("panetide_tray");
    }
    let packed = std::process::Command::new("node")
        .arg("../scripts/pack-session.mjs")
        .arg(out.join("session.cjs.gz"))
        .arg(out.join("agents.rs"))
        .arg(out.join("codex-menu.cjs"))
        .arg(out.join("claude.mjs.gz"))
        .status()
        .expect("Node.js is required for the PaneTide build");
    assert!(
        packed.success(),
        "Run npm ci to install the locked build dependencies"
    );
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos")
        && std::env::var_os("CARGO_FEATURE_UI_TESTS").is_some()
    {
        cc::Build::new()
            .file("qa/snapshot.m")
            .flag("-fobjc-arc")
            .compile("panetide_snapshot");
        println!("cargo:rerun-if-changed=qa/snapshot.m");
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-env-changed=PANETIDE_SIGN_VAULT");
        println!("cargo:rerun-if-changed=src/platform/keychain.m");
        println!("cargo:rerun-if-changed=../scripts/sign-macos.py");
        if std::env::var("PANETIDE_SIGN_VAULT").as_deref() == Ok("1") {
            let vault = out.join("PaneTide Keychain");
            let signed = std::process::Command::new("python3")
                .args(["../scripts/sign-macos.py", "--vault"])
                .arg(&vault)
                .stderr(std::process::Stdio::inherit())
                .output()
                .expect("Build the local Keychain reader");
            let hash = std::str::from_utf8(&signed.stdout).unwrap().trim();
            assert!(
                signed.status.success()
                    && hash.len() == 40
                    && hash.bytes().all(|b| b.is_ascii_hexdigit()),
                "Could not sign the macOS Keychain reader"
            );
            println!("cargo:rustc-cfg=panetide_vault");
            println!("cargo:rustc-env=PANETIDE_VAULT={}", vault.display());
            println!("cargo:rustc-env=PANETIDE_VAULT_HASH={hash}");
            cc::Build::new()
                .file("src/platform/keychain.m")
                .flag("-fobjc-arc")
                .compile("panetide_vault_client");
            println!("cargo:rustc-link-lib=framework=Security");
        }
        cc::Build::new()
            .file("src/window.m")
            .file("src/notifications.m")
            .file("src/desktop.m")
            .flag("-fobjc-arc")
            .compile("panetide_window");
        // Rust links with -nodefaultlibs. When the deployment target is
        // macOS 13, Clang emits a compiler-rt call for @available(macOS 14, *).
        // Follow the selected Xcode/Command Line Tools instead of pinning a path.
        let runtime = std::process::Command::new("xcrun")
            .args([
                "--sdk",
                "macosx",
                "clang",
                "-print-file-name=libclang_rt.osx.a",
            ])
            .output()
            .expect("Install the macOS Command Line Tools");
        let path = std::str::from_utf8(&runtime.stdout)
            .expect("Invalid Clang runtime path")
            .trim();
        assert!(
            runtime.status.success() && std::path::Path::new(path).is_file(),
            "Cannot locate the macOS compiler runtime"
        );
        println!("cargo:rustc-link-arg={path}");
        println!("cargo:rerun-if-env-changed=DEVELOPER_DIR");
        println!("cargo:rerun-if-env-changed=MACOSX_DEPLOYMENT_TARGET");
        println!("cargo:rerun-if-changed=src/window.m");
        println!("cargo:rerun-if-changed=src/notifications.m");
        println!("cargo:rustc-link-lib=framework=SystemConfiguration");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        for name in ["desktop.m", "desktop_capture.h", "desktop_front.h"] {
            println!("cargo:rerun-if-changed=src/{name}");
        }
        for framework in ["ScreenCaptureKit", "Carbon", "ApplicationServices"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    // AppleDouble metadata on external volumes must not be parsed as capabilities.
    println!("cargo:rerun-if-changed=capabilities");
    tauri_build::try_build(
        tauri_build::Attributes::new().capabilities_path_pattern("capabilities/[!.]*"),
    )
    .expect("failed to build PaneTide")
}
