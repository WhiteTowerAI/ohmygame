import type { ReactNode } from "react";
import {
  AppSidebar,
  useSidebarLayout,
  type SidebarActive,
} from "./app-sidebar.js";
import type { AppNavigationTarget } from "./routes.js";

/**
 * Every page outside a project: the sidebar, then one sheet holding the page.
 * The page brings its own scrolling area; `aside` adds a fixed side column
 * (the settings sections). Without `onNavigate` there is no sidebar, and the
 * sheet takes the window, as Settings does.
 */
export function PageFrame({
  active,
  aside,
  inert,
  children,
  onNavigate,
}: {
  active?: SidebarActive;
  aside?: ReactNode;
  inert?: boolean;
  children: ReactNode;
  onNavigate?: (page: AppNavigationTarget) => void;
}) {
  const sidebar = useSidebarLayout();
  return (
    <div
      className={onNavigate ? `page-frame${sidebar.className}` : "page-frame is-bare"}
      style={onNavigate ? sidebar.style : undefined}
      inert={inert}
    >
      {onNavigate ? <AppSidebar active={active} onNavigate={onNavigate} /> : null}
      <div className={`page-sheet${aside ? " page-sheet-with-aside" : ""}`}>
        {aside ? <aside className="page-aside">{aside}</aside> : null}
        {children}
      </div>
    </div>
  );
}
