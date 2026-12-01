import type { Metadata } from "next";
import { cookies } from "next/headers";
import { LocaleOnlyProvider } from "@/components/providers";
import { normalizeLocale } from "@/i18n";

export const metadata: Metadata = { title: { default: "Admin panel", template: "%s · Admin panel" }, robots: { index: false, follow: false } };

export default async function AdminRootLayout({ children }: { children: React.ReactNode }) {
  const locale = normalizeLocale((await cookies()).get("nexus_locale")?.value);
  return <LocaleOnlyProvider locale={locale}>{children}</LocaleOnlyProvider>;
}
