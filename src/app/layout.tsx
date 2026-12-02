import type { Metadata, Viewport } from "next";
import { Inter, IBM_Plex_Sans_Arabic } from "next/font/google";
import { cookies, headers } from "next/headers";
import { SpeedInsights } from "@vercel/speed-insights/next";
import { dirOf, normalizeLocale } from "@/i18n";
import "./globals.css";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });
const arabic = IBM_Plex_Sans_Arabic({ subsets: ["arabic"], weight: ["400", "500", "600", "700"], variable: "--font-arabic", display: "swap" });

export const metadata: Metadata = {
  title: { default: "Nexus AI", template: "%s · Nexus AI" },
  description: "Nexus AI — a multi-agent AI operating system for research, documents, writing, analytics and operations.",
  icons: { icon: "/icon.svg" },
};

export const viewport: Viewport = {
  themeColor: [{ media: "(prefers-color-scheme: light)", color: "#f7f7f8" }, { media: "(prefers-color-scheme: dark)", color: "#0b0b10" }],
};

// Applies the saved theme before first paint to avoid a flash.
const THEME_SCRIPT = `(function(){try{var t=localStorage.getItem('nexus-theme')||'system';var d=t==='dark'||(t==='system'&&matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.setAttribute('data-theme',d?'dark':'light');}catch(e){}})();`;

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const locale = normalizeLocale((await cookies()).get("nexus_locale")?.value);
  const nonce = (await headers()).get("x-nonce") ?? undefined; // per-request CSP nonce from src/proxy.ts
  return (
    <html lang={locale} dir={dirOf(locale)} data-theme="light" suppressHydrationWarning className={`${inter.variable} ${arabic.variable}`}>
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="antialiased">
        {children}
        {/* Vercel serves its script only on Vercel; elsewhere (local, CI, e2e) it would 404 and log errors. */}
        {process.env.VERCEL ? <SpeedInsights /> : null}
      </body>
    </html>
  );
}
