import { notFound } from "next/navigation";

/**
 * The former customer Skill Studio. Skills are a backend-only capability (owner decision) managed in the owner-only
 * admin panel, so customers get the normal not-found page here.
 */
export default function SkillPage(): never {
  notFound();
}
