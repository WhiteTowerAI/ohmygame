// The page components and styles of @ohmygame/plugin-ui, bundled by vite.config.ts for plugin pages.
declare module "virtual:plugin-ui" {
  /** plugin-ui.css. */
  export const css: string;
  /** ui/1, every component, as one module with no imports. */
  export const script: string;
}

declare const __OMG_APP_VERSION__: string;
declare const __OMG_SHARE_HEALTH_BANNER__: boolean | undefined;
