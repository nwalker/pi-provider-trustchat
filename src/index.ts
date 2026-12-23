import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createTrustChatConfig, PROVIDER_ID } from "./provider.ts";

async function claimLoginHint(): Promise<boolean> {
  const directory = join(getAgentDir(), "trustchat");
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  } catch {
    return true; // Still offer the hint when the marker cannot be saved.
  }
  try {
    // Atomic creation prevents multiple Pi processes from showing the hint twice.
    await writeFile(join(directory, "login-hint-shown"), "", { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "EEXIST");
  }
}

export default function trustchat(pi: ExtensionAPI): void {
  pi.registerProvider(PROVIDER_ID, createTrustChatConfig());
  pi.on("session_start", async (_event, ctx) => {
    // Do not consume the one-time hint in a non-interactive or background process.
    if (ctx.mode !== "tui" || !ctx.hasUI || ctx.modelRegistry.getProviderAuthStatus(PROVIDER_ID).configured) return;
    if (await claimLoginHint()) ctx.ui.notify("TrustChat: run /login trustchat to connect.", "info");
  });
}
