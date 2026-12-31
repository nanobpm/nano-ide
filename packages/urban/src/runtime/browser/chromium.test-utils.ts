// The one place the browser suite (`npm run test:browser -w packages/urban`) starts Chromium, so
// every file honours the same override. It needs the revision playwright-core pins
// (`npx -w packages/urban playwright-core install chromium-headless-shell`), or
// URBAN_E2E_CHROMIUM set to a local Chromium/Chrome executable.
import { chromium, type Browser } from "playwright-core";

export function launchChromium(): Promise<Browser> {
  return chromium.launch({ executablePath: process.env.URBAN_E2E_CHROMIUM || undefined });
}
