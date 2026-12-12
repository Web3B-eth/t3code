import { ProviderDriverKind } from "@t3tools/contracts";

// Cloud runs the same CLI as local Codex, with its own session and credentials.
export function providerInstallationDriver(driver: ProviderDriverKind) {
  return driver === "codexCloud" ? ProviderDriverKind.make("codex") : driver;
}
