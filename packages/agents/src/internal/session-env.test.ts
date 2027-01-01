import { expect, it, vi } from "vitest";
import { sessionEnv } from "./session-env.ts";

const local = { RAMULUS_HOST_URL: "http://127.0.0.1:4317" };
const proxy = { HTTPS_PROXY: "http://proxy.example:8080" };

it("defaults only sessions attached to a local Host, even with no proxy in the environment", () => {
  const base = { PATH: "/usr/bin" };
  const loopback = "127.0.0.1,localhost,::1,[::1]";
  for (const origin of ["http://127.0.0.1:4317", "http://localhost", "http://[::1]"]) {
    expect(sessionEnv(base, { RAMULUS_HOST_URL: origin })).toEqual({
      ...base,
      RAMULUS_HOST_URL: origin,
      NO_PROXY: loopback,
      no_proxy: loopback,
    });
  }
  expect(sessionEnv(base, undefined)).toEqual(base);
  expect(sessionEnv({ ...base, ...local }, proxy)).toEqual({ ...base, ...local, ...proxy });
  const remote = { RAMULUS_HOST_URL: "https://localhost.example" };
  expect(sessionEnv(proxy, remote)).toEqual({ ...proxy, ...remote });
  expect(base).toEqual({ PATH: "/usr/bin" });
});

it.each(["", "*", "private.example,localhost:80", "127.0.0.1:9000"])(
  "preserves the explicit exclusion list %j without widening it",
  (rule) => {
    const base = { ...proxy, no_proxy: "inherited.example" };
    const session = { ...local, NO_PROXY: rule };
    expect(sessionEnv(base, session)).toEqual({ ...proxy, ...session, no_proxy: rule });
    expect(base.no_proxy).toBe("inherited.example");
    expect(sessionEnv({ ...proxy, NO_PROXY: "inherited.example" }, { ...local, no_proxy: rule })).toEqual({
      ...proxy,
      ...session,
      no_proxy: rule,
    });
  },
);

it("uses inherited rules ahead of ACP defaults and preserves distinct values in one layer", () => {
  const defaults = { NO_PROXY: "custom.example" };
  const base = { NO_PROXY: "upper.example", no_proxy: "lower.example" };
  expect(sessionEnv(base, local, defaults)).toEqual({ ...base, ...local });
  expect(sessionEnv({}, local, defaults)).toEqual({ ...local, ...defaults, no_proxy: "custom.example" });
});

it("honors mixed-case Windows overrides ahead of inherited variables", () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  try {
    const base = { PATH: "old", API_KEY: "parent", No_Proxy: "old" };
    expect(sessionEnv(base, { ...local, Path: "new", Api_Key: "", No_Proxy: "new" })).toEqual({
      ...local,
      PATH: "new",
      API_KEY: "",
      NO_PROXY: "new",
      no_proxy: "new",
    });
    expect(base.PATH).toBe("old");
  } finally {
    vi.unstubAllGlobals();
  }
});
