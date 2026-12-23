export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = { now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

export const computerTimeZone = (): string => new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** One moment in UTC and as the clocks in `timeZone` show it, for a person to compare. */
export function inBothTimes(ms: number, timeZone: string): { utc: string; local: string; time_zone: string } {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone, hourCycle: "h23", timeZoneName: "longOffset",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const part = Object.fromEntries(format.formatToParts(ms).map(({ type, value }) => [type, value]));
  const offset = part["timeZoneName"]!.replace("GMT", "") || "+00:00";
  return {
    utc: new Date(ms).toISOString().replace(".000Z", "Z"),
    local: `${part["year"]}-${part["month"]}-${part["day"]}T${part["hour"]}:${part["minute"]}:${part["second"]}${offset}`,
    time_zone: timeZone,
  };
}
