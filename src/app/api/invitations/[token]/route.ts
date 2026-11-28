import { publicRoute } from "@/lib/api";
import { describeInvitation } from "@/lib/invitations";

/** What an invitation link is for (the token in the URL is the secret). */
export const GET = publicRoute(async ({ params }) => describeInvitation(params.token), { rate: { limit: 30, windowSec: 60, bucket: "invite-view" } });
