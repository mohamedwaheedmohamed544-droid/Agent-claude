import { displayableError } from "@/lib/public-errors-shared";
import type { TFunction } from "@/i18n";

/**
 * Text to show for a stored error: the translated message for its code when one exists, otherwise the stored message
 * (or a generic one when the stored text looks technical, e.g. raw provider JSON from before error mapping).
 */
export function errorText(t: TFunction, message: string | null | undefined, code?: string | null): string | null {
  const d = displayableError(message, code);
  if (!d) return null;
  const key = `errors.${d.code}`;
  const translated = t(key);
  return translated !== key ? translated : d.message;
}
