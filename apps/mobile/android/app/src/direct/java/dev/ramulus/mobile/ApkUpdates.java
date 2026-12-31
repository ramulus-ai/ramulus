package dev.ramulus.mobile;

import com.getcapacitor.BridgeActivity;

final class ApkUpdates {
  static void register(BridgeActivity activity) {
    activity.registerPlugin(RamulusApkUpdatePlugin.class);
  }
}
