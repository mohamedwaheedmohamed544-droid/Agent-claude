import Link from "next/link";
import { cookies } from "next/headers";
import { createT, normalizeLocale } from "@/i18n";

export const metadata = { title: "404" };

/** Branded, localized "page not found" with a way back (replaces the framework default). */
export default async function NotFound() {
  const locale = normalizeLocale((await cookies()).get("nexus_locale")?.value);
  const t = createT(locale);
  return (
    <main className="grid min-h-dvh place-items-center bg-bg px-6">
      <div className="max-w-md text-center">
        <div className="mx-auto mb-5 grid size-12 place-items-center rounded-2xl bg-accent text-lg font-bold text-white">N</div>
        <p className="text-sm font-medium text-fg-3">404</p>
        <h1 className="mt-1 text-2xl font-semibold text-fg">{t("notFound.title")}</h1>
        <p className="mt-2 text-[14px] text-fg-2">{t("notFound.body")}</p>
        <div className="mt-6 flex justify-center gap-3">
          <Link href="/" className="rounded-xl bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90">{t("notFound.home")}</Link>
          <Link href="/chat" className="rounded-xl border border-border px-4 py-2 text-sm font-medium text-fg hover:bg-surface-2">{t("notFound.chat")}</Link>
        </div>
      </div>
    </main>
  );
}
