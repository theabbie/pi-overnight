const PATTERNS: RegExp[] = [
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /(authorization["']?\s*[:=]\s*["']?(?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)[A-Z0-9_]*["']?\s*[:=]\s*["']?)[^\s"']{8,}/g,
];

const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASS/i;
const MASK = "[REDACTED]";

export type Scrubber = (text: string) => string;

export function envSecretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env)
    .filter(([name, value]) => SECRET_ENV_NAME.test(name) && typeof value === "string" && value.length >= 8)
    .map(([, value]) => value as string)
    .sort((a, b) => b.length - a.length);
}

export function createScrubber(literals: string[] = envSecretValues()): Scrubber {
  const known = literals.filter((value) => value.length >= 8).sort((a, b) => b.length - a.length);
  return (text) => {
    let out = text;
    for (const value of known) out = out.split(value).join(MASK);
    for (const pattern of PATTERNS) {
      out = out.replace(pattern, (...m) => (typeof m[1] === "string" && m.length > 3 ? `${m[1]}${MASK}` : MASK));
    }
    return out;
  };
}
