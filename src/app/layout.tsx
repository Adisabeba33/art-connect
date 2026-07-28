import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Art Connect", template: "%s — Art Connect" },
  description:
    "Connect the site you already have. Your works appear here; visitors go to you.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="site">
          <div className="inner">
            <Link href="/" style={{ textDecoration: "none" }}>
              <strong>Art Connect</strong>
            </Link>
            <span>connect the site you already have</span>
          </div>
        </header>
        {children}
      </body>
    </html>
  );
}
