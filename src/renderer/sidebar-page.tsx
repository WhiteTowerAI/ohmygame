import type { ReactNode } from "react";
import { PageFrame } from "./page-frame.js";
import type { AppNavigationTarget, SidebarPage } from "./routes.js";
import { WindowDragRegion } from "./window-drag-region.js";

/** A page in the frame that scrolls as one column under its header. */
export function SidebarPageLayout({ active, children, onNavigate }: {
  active: SidebarPage;
  children: ReactNode;
  onNavigate: (page: AppNavigationTarget) => void;
}) {
  return (
    <PageFrame active={active} onNavigate={onNavigate}>
      <main className="sidebar-page scroll-on-hover">
        <WindowDragRegion />
        <div className="sidebar-page-inner">{children}</div>
      </main>
    </PageFrame>
  );
}

/**
 * A page's one row of controls: what the page shows on the left (tabs,
 * filters, search), what it does on the right. The sidebar already names the
 * page, so its heading is for screen readers only.
 */
export function SidebarPageHeader({ actions, lead, title }: {
  actions?: ReactNode;
  lead?: ReactNode;
  title: string;
}) {
  return (
    <header className="sidebar-page-header">
      <h1 className="visually-hidden">{title}</h1>
      {lead}
      {actions}
    </header>
  );
}
