import { open, stat } from "node:fs/promises";

export interface SecretFinding {
  rule: string;
  line: number;
}

interface Rule {
  id: string;
  re: RegExp;
}

// Findings report the rule and line only, never the matched text, so a refusal message cannot leak the secret.
const RULES: Rule[] = [
  { id: "github-token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/ },
  { id: "anthropic-api-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { id: "openai-style-api-key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/ },
  { id: "aws-access-key-id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { id: "private-key", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----/ },
  {
    id: "env-secret-assignment",
    re: /^\s*(?:export\s+)?[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_?KEY)[A-Z0-9_]*\s*=\s*["']?[^\s"'#$]{8,}/,
  },
];

export function scanText(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    for (const rule of RULES) {
      if (rule.re.test(line)) findings.push({ rule: rule.id, line: i + 1 });
    }
  }
  return findings;
}

const MAX_SCAN_BYTES = 5 * 1024 * 1024;

/** Scan a file for secrets. Binary files (NUL byte in the first 8 KiB) and files over 5 MiB are skipped. */
export async function scanFile(file: string): Promise<SecretFinding[]> {
  const info = await stat(file);
  if (!info.isFile() || info.size > MAX_SCAN_BYTES) return [];
  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(info.size);
    await fh.read(buf, 0, info.size, 0);
    if (buf.subarray(0, 8192).includes(0)) return [];
    return scanText(buf.toString("utf8"));
  } finally {
    await fh.close();
  }
}
