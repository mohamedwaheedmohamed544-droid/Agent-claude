import { z } from "zod";
import { workspaceRoute } from "@/lib/api";
import { notFound } from "@/lib/errors";
import { assertCanManageBilling, billingScopeOf, withdrawRequest } from "@/lib/billing/customer";

/** Withdraws one of the account's open billing requests. */
export const DELETE = workspaceRoute(async ({ workspaceId, user, role, ip, params }) => {
  await assertCanManageBilling(user.id, workspaceId, role);
  const id = z.string().uuid().safeParse(params.id);
  if (!id.success) throw notFound();
  await withdrawRequest({ scope: await billingScopeOf(workspaceId), requestId: id.data, workspaceId, userId: user.id, ip });
  return { ok: true };
}, { minRole: "admin", allowWhenSuspended: true });
