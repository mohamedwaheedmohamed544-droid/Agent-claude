import { defineConfig } from "@playwright/test";
import base from "./playwright.config";
if (!base.webServer || Array.isArray(base.webServer)) throw Error("Expected local test server");
export default defineConfig({
  ...base,
  projects:[{ name:"assistant", testMatch:/assistant\.spec\.ts/ }],
  webServer:{ ...base.webServer, env:{...base.webServer.env,
    NEXUS_MCP_ENABLED:"1", NEXUS_MCP_ORIGIN:"https://nexus.invalid",
    NEXUS_MCP_CHATGPT_ID:"chat-fixture", NEXUS_MCP_CHATGPT_REDIRECT:"https://chat.invalid/callback",
    NEXUS_MCP_CLAUDE_ID:"fixture", NEXUS_MCP_CLAUDE_REDIRECT:"https://assistant.invalid/callback"
  }}
});
