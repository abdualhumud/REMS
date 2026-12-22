import type { Metadata } from 'next';

// Private / non-marketing surface: keep it out of search results.
export const metadata: Metadata = {
  robots: { index: false, follow: false, nocache: true },
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
