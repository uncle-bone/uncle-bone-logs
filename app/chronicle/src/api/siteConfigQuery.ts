import { useQuery } from "@tanstack/react-query";
import type { SiteConfig } from "./typesGenerated";

export function rootUploadsDisabledForSite(config: SiteConfig | undefined): boolean {
  return !!(config?.root_uploads_disabled && !config.tenant && !config.client_uploads_disabled);
}

export function uploadsDisabledForSite(config: SiteConfig | undefined): boolean {
  return !!(config?.client_uploads_disabled || (config?.root_uploads_disabled && !config.tenant));
}

let siteConfigPromise: Promise<SiteConfig> | null = null;

function fetchSiteConfig(): Promise<SiteConfig> {
  if (!siteConfigPromise) {
    siteConfigPromise = fetch("/api/v1/site-config")
      .then((response) => {
        if (!response.ok) throw new Error("Failed to fetch site config");
        return response.json() as Promise<SiteConfig>;
      })
      .catch((error) => {
        siteConfigPromise = null;
        throw error;
      });
  }
  return siteConfigPromise;
}

// Lives outside queries.ts so the app shell (NitroPayRuntime) can read site config
// without pulling every query hook into the entry chunk. queries.ts re-exports it.
export function useSiteConfig() {
  return useQuery({
    queryKey: ["site-config"],
    queryFn: fetchSiteConfig,
  });
}
