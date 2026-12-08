import { defineConfig, devices } from "@playwright/test";

// The projects share the disposable stack, so use one worker. Teams provisions its own
// personas and fixture and can also run alone with --project=teams.
//
// Order matters because the people are connected step by step:
//   sweep    connects both projects through the panel (it asserts the agent is NOT connected before it does),
//   concepts uses the connected projects for the Biz core concepts (departments, OKRs, levers, work, shared context),
//   teams    registers more agent grants for the same people, which would make an agent name ambiguous for `concepts`.
// `concepts` therefore depends on `sweep` and `teams` on `concepts`.
const concepts = ["checkin", "cross-department", "departments", "dispatch", "levers", "okr-progress", "shared-context"].map((name) => `**/${name}.spec.ts`);

export default defineConfig({
  testDir: "./tests",
  projects: [
    {name: "sweep", testIgnore: ["**/teams.spec.ts", ...concepts]},
    {name: "concepts", testMatch: concepts, dependencies: ["sweep"]},
    ...(process.env.E2E_TEAMS === "1" ? [{name: "teams", testMatch: "**/teams.spec.ts", dependencies: ["concepts"]}] : []),
  ],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 30_000 },
  use: {
    ...devices["Desktop Chrome"],
    headless: true,
    locale: "en-US",
    // Traces record typed values (credentials): never on. Screenshots only on failure, in the run's artifacts.
    trace: "off",
    screenshot: "only-on-failure",
  },
});
