/** Whether firmware `offered` (`0.15.1`) is newer than `running` (`0.15.0`): numbers, part by part. */
export function newerFirmware(offered: string, running: string): boolean {
  const a = offered.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const b = running.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}
