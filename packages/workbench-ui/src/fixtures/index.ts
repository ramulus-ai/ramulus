// Fixture entry: an in-memory fake HostClient over SYNTHETIC data for verifying the Workbench without a Host.
// The data is illustrative only, never product facts.
export { createFixtureClient, type FixtureClient, type FixtureClientOptions } from "./fixture-client.ts";
export {
  createFixtureState,
  FIXTURE_SHOWCASE_AGENT,
  FIXTURE_SYNTHETIC_LABEL,
  FIXTURE_TRICKLE_AGENT,
  type FixtureState,
} from "./fixture-data.ts";
export { createStreamReplay, type ReplayScenario } from "./stream-replay.ts";
