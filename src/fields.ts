import { badConfig } from "./errors.ts";

type Value = (key: string) => string;

/** Docker would keep quotes, spaces and trailing comments as part of the value. */
export const isPlain = (text: string): boolean => text === text.trim() && !/^["'`]|["'`]$|\s#/.test(text);
export const notPlain = (key: string) => `${key} must be a plain value without quotes, surrounding spaces or a trailing comment.`;

/**
 * Checks one platform's section of the env file and returns every problem in it, or undefined if none of its fields
 * is filled in. `value` returns a field's text, or "" if it is empty.
 */
export function checkFields(
  platform: string, prefix: string, value: Value,
  { all, required, numbers, secrets }: Record<"all" | "required" | "numbers" | "secrets", readonly string[]>,
): string[] | undefined {
  if (!all.some(value)) return undefined;
  const problems: string[] = [];
  const missing = required.filter((key) => !value(key));
  if (missing.length) problems.push(`${platform} is only partly filled in. Missing: ${missing.join(", ")}. To leave ${platform} out, empty all ${prefix} fields.`);
  for (const key of all.filter(value)) {
    if (!isPlain(value(key))) problems.push(notPlain(key));
    else if (numbers.includes(key) && !/^[1-9][0-9]{0,24}$/.test(value(key))) problems.push(`${key} must be a number.`);
    // The lower bounds also keep redaction from matching ordinary words.
    else if (secrets.includes(key) && (!/^[^\s"'\\|]{16,}$/.test(value(key)) || value(key).startsWith("replace-with-"))) {
      problems.push(`${key} does not look like a real value.`);
    }
  }
  return problems;
}

export function refuse(problems: string[]): void {
  if (problems.length) throw badConfig(problems.join(" "));
}
