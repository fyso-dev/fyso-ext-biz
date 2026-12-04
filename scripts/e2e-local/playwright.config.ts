import { defineConfig, devices } from "@playwright/test";

// The projects share the disposable stack, so use one worker. Teams provisions its own
// personas and fixture and can also run alone with --project=teams.
export default defineConfig({
  testDir: "./tests",
  projects: [
    {name: "sweep", testIgnore: "**/teams.spec.ts"},
    ...(process.env.E2E_TEAMS === "1" ? [{name: "teams", testMatch: "**/teams.spec.ts"}] : []),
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
