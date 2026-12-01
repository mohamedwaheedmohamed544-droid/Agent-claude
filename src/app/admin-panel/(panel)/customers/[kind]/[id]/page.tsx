import { CustomerDetailView } from "@/components/admin/customer-detail-view";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ kind: string; id: string }> }) {
  const { kind, id } = await params;
  return <CustomerDetailView kind={kind} id={id} canManageAccount />;
}
