const DEFAULT_BACKEND_PROD_BASE_URL = "https://api.mc912.com";

export const APP_NAME = "product-checklist-ai";

function normalizeBaseUrl(value: string) {
  return value.replace(/\/+$/, "");
}

export function getBackendProdBaseUrl() {
  return normalizeBaseUrl(
    process.env.BACKEND_PROD_BASE_URL?.trim() || DEFAULT_BACKEND_PROD_BASE_URL,
  );
}
