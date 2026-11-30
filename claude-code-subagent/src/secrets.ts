export function scrubSecrets(text: string, secrets: Iterable<string>): string {
  const values = new Set<string>();
  for (const secret of secrets) {
    if (!secret.trim()) continue;
    values.add(secret);
    values.add(JSON.stringify(secret).slice(1, -1));
  }
  if (!values.size) return text;
  const pattern = [...values]
    .sort((first, second) => second.length - first.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return text.replace(new RegExp(pattern, "g"), "[已脱敏]");
}
