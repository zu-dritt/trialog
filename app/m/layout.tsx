import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { hubName } from '../../lib/env-label';

// The phone app (/m) under the hub's root layout. It reaches the screen's edges and pads itself by
// the safe-area insets; the colour of the browser's bars follows the page.
// The same name as the hub page (HUB_NAME), so playground and live can be told apart.
export const metadata: Metadata = { title: hubName(), appleWebApp: { capable: true, title: hubName(), statusBarStyle: 'black-translucent' } };
export const viewport: Viewport = { width: 'device-width', initialScale: 1, viewportFit: 'cover', themeColor: '#0f1115' };

export default function PhoneLayout({ children }: { children: ReactNode }) {
  return <div className="m-0 overscroll-none">{children}</div>;
}
