import { workspaceTaskTools } from "./store";
import { introspector } from "./introspection";
import { resourceServer } from "./http";

// Intentionally not mounted until the issuer maps sub and workspace_id to consented Nexus IDs.
export function createConnector(config: {
  origin: string; issuer: string; endpoint: string; clients: readonly string[];
  resourceClient: string; resourceSecret: string;
}) {
  const { origin, issuer, endpoint, clients, resourceClient, resourceSecret } = config;
  return resourceServer({
    origin, issuer, clients,
    introspect: introspector(issuer, endpoint, resourceClient, resourceSecret),
    tools: workspaceTaskTools,
  });
}
