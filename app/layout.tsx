import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Steelman Agent",
  description: "Steelman both sides of any issue, then find the cruxes.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // suppressHydrationWarning: some browser extensions (Night Eye, Dark Reader,
    // etc.) inject attributes into <html> before React hydrates, which would
    // otherwise cause a hydration mismatch error in dev.
    <html lang="en" suppressHydrationWarning>
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
