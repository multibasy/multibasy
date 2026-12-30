import { SourceLink } from '@/components/source-link'
import type { Metadata } from "next";
import { Inter_Tight, JetBrains_Mono } from "next/font/google";
import "./globals.css";

const interTight = Inter_Tight({
  variable: "--font-sans",
  subsets: ["latin"],
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  variable: "--font-mono",
  subsets: ["latin"],
  display: "swap",
});

export const metadata: Metadata = {
  title: "MultiBasy: one platform for your databases",
  description:
    "Self-hosted platform: organizations, members and projects, each with its own isolated database stack.",
  icons: {
    icon: [
      { url: '/logo/multibasy-icon.svg', type: 'image/svg+xml' },
      { url: '/logo/favicon-32.png', sizes: '32x32', type: 'image/png' },
      { url: '/logo/favicon-16.png', sizes: '16x16', type: 'image/png' },
    ],
    apple: '/logo/multibasy-icon-180.png',
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        {/* Apply the stored theme before paint to avoid a flash. */}
        <script
          dangerouslySetInnerHTML={{
            __html: `try{var t=localStorage.getItem('theme');document.documentElement.classList.toggle('dark',t?t==='dark':true)}catch(e){}`,
          }}
        />
      </head>
      <body className={`${interTight.variable} ${jetbrainsMono.variable} antialiased`}>
        {children}
        <SourceLink />
      </body>
    </html>
  );
}
