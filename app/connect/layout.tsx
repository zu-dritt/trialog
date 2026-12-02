import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { hubName } from '../../lib/env-label';

// «page · hub name», like every other tab of the hub.
export const metadata: Metadata = { title: `Connect your agent · ${hubName()}` };

export default function ConnectLayout({ children }: { children: ReactNode }) {
  return children;
}
