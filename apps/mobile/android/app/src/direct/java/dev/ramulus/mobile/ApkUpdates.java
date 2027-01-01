package dev.ramulus.mobile;

import com.getcapacitor.BridgeActivity;

final class ApkUpdates {
  static void register(BridgeActivity activity) {
    if ("com.android.vending".equals(activity.getPackageManager().getInstallerPackageName(activity.getPackageName()))) return;
    activity.registerPlugin(RamulusApkUpdatePlugin.class);
  }
}
