import { z } from "zod";
import { readJson, userRoute } from "@/lib/api";
import { addOrgMember, updateOrgMember } from "@/lib/organizations";

export const dynamic = "force-dynamic";

const Add = z.object({ email: z.string().trim().toLowerCase().email().max(254), role: z.enum(["owner", "admin", "member"]) }).strict();

/** Adds an existing account to the organization (owners and admins; only owners may add owners). */
export const POST = userRoute(async ({ req, user, params, ip }) => {
  const b = Add.parse(await readJson(req));
  return Response.json(await addOrgMember(params.id, user.id, b.email, b.role, ip), { status: 201 });
}, { rate: { limit: 30, windowSec: 600, bucket: "org-member" } });

const Update = z.object({ userId: z.string().uuid(), role: z.enum(["owner", "admin", "member"]).optional(), remove: z.boolean().optional() }).strict();

export const PATCH = userRoute(async ({ req, user, params, ip }) => {
  const b = Update.parse(await readJson(req));
  await updateOrgMember(params.id, user.id, b.userId, { role: b.role, remove: b.remove }, ip);
  return { ok: true };
});
