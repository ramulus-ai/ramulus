package dev.ramulus.mobile;

import com.getcapacitor.BridgeActivity;

/** Store builds ship only the interface and native plugins packaged in the app bundle. */
abstract class DistributionActivity extends BridgeActivity {
  final void prepareDistribution() {}
  final void watchDistribution() {}
}
