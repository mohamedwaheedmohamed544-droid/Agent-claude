import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { badRequest } from "@/lib/errors";
import { deleteSchedule, updateSchedule } from "@/lib/schedules/store";

const uuid = (id: string) => { if (!z.string().uuid().safeParse(id).success) throw badRequest("Invalid id"); };

export const PATCH = workspaceRoute(async ({ req, workspaceId, user, role, params, ip }) => {
  uuid(params.id);
  return { schedule: await updateSchedule(workspaceId, params.id, user.id, role, await readJson(req, 16_000), ip) };
}, { minRole: "member" });

export const DELETE = workspaceRoute(async ({ workspaceId, user, role, params, ip }) => {
  uuid(params.id);
  await deleteSchedule(workspaceId, params.id, user.id, role, ip);
  return { ok: true };
}, { minRole: "member" });
