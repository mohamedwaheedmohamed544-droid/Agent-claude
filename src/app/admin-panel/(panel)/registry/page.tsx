import { RegistryView } from "@/components/admin/registry-view";

export const dynamic = "force-dynamic";

export default function Page() {
  return <RegistryView canManage />;
}
