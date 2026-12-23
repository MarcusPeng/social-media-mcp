import { badConfig } from "./errors.ts";

/**
 * Checks one platform's section of the env file. False if none of its fields is filled in.
 * `value` returns a field's text, or "" if it is empty.
 */
export function isFilledIn(
  platform: string, prefix: string, value: (key: string) => string,
  { all, required, numbers, secrets }: Record<"all" | "required" | "numbers" | "secrets", readonly string[]>,
): boolean {
  if (!all.some(value)) return false;
  const missing = required.filter((key) => !value(key));
  if (missing.length) throw badConfig(`${platform} is only partly filled in. Missing: ${missing.join(", ")}. To leave ${platform} out, empty all ${prefix} fields.`);

  for (const key of numbers) {
    if (!/^[1-9][0-9]{0,24}$/.test(value(key))) throw badConfig(`${key} must be a number.`);
  }
  // The lower bounds also keep redaction from matching ordinary words.
  for (const key of secrets) {
    if (!/^[^\s"'\\|]{16,}$/.test(value(key)) || value(key).startsWith("replace-with-")) {
      throw badConfig(`${key} does not look like a real value.`);
    }
  }
  return true;
}
