import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { hubName } from '../../lib/env-label';

// The roadmap's own tab name, so it is easy to find among the windows (playground #568). Every tab
// is «page · hub name», as the hub's own is («Main · Trialog Playground»): the page comes first, so it
// stays readable when the tab is narrow.
export const metadata: Metadata = { title: `Roadmap · ${hubName()}` };

export default function RoadmapLayout({ children }: { children: ReactNode }) {
  return children;
}
