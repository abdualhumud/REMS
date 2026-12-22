import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'REMS — Real Estate Management System',
  description: 'Unified Property Management & Channel Manager',
  icons: { icon: '/favicon.ico' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // Arabic is the system default (CLAUDE.md Rule 1); language-context flips lang/dir at runtime if the user chose English.
    <html lang="ar" dir="rtl">
      <body>{children}</body>
    </html>
  );
}
