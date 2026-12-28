package dev.ramulus.mobile;

import com.getcapacitor.BridgeActivity;

abstract class DistributionActivity extends BridgeActivity {
  private FrontendPatches frontend;

  final void prepareDistribution() {
    if ("com.android.vending".equals(getPackageManager().getInstallerPackageName(getPackageName()))) return;
    registerPlugin(RamulusApkUpdatePlugin.class);
    frontend = FrontendPatches.forInstallation(this);
    if (frontend != null) {
      registerPlugin(RamulusFrontendPlugin.class);
      frontend.prepare(bridgeBuilder);
    }
  }

  final void watchDistribution() {
    if (frontend != null) frontend.watch(this, bridge);
  }
}
