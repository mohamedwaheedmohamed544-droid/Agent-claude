/** Shared pieces of the admin-panel Skills Intelligence Center API (owner only, 2FA, audited, rate-limited). */
import { z } from "zod";
import { ADMIN_ACTOR } from "./auth";
import type { Actor } from "../skills/library";

export const SKILLS_READ = { limit: 600, windowSec: 60, bucket: "platform-skills-read" };
export const SKILLS_WRITE = { limit: 120, windowSec: 600, bucket: "platform-skills" };
/** Model-backed actions (generation, tests). */
export const SKILLS_HEAVY = { limit: 30, windowSec: 600, bucket: "platform-skills-heavy" };

export const Reason = z.string().trim().min(3).max(1000);
export const SkillKey = z.string().regex(/^[a-z][a-z0-9_]{1,59}$/);

export function ownerActor(ip: string, reason: string): Actor {
  return { label: ADMIN_ACTOR, reason, ip };
}
