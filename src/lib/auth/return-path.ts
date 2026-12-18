/** A login continuation may only navigate within this application. */
export function returnPath(value: string | null) {
  if (!value || !value.startsWith("/") || value.startsWith("//") ||
      value.includes("\\") || /[\r\n\t]/.test(value)) return "/";
  const url = new URL(value, "https://nexus.invalid");
  if (url.origin !== "https://nexus.invalid" || url.pathname.startsWith("//")) return "/";
  return url.pathname + url.search + url.hash;
}

/** Retain only the public authorization parameters needed after login. */
export function loginTarget(pathname: string, search: URLSearchParams, enabled: boolean) {
  if (!enabled || pathname !== "/integrations" || !search.has("client_id")) return pathname;
  const clean = new URLSearchParams();
  for (const key of ["client_id", "state", "response_type", "redirect_uri", "resource", "scope", "code_challenge", "code_challenge_method"]) {
    const values = search.getAll(key);
    if (values.length > 1) return pathname;
    if (values.length) clean.append(key, values[0]);
  }
  return clean.toString().length <= 4096 ? pathname + "?" + clean : pathname;
}
