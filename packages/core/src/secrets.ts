import { open, readFile, stat } from "node:fs/promises";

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

/**
 * The text of a file, or null when it is binary. A file is read as UTF-16 when it starts with a byte order mark, or when its zero bytes sit at every other
 * place, which is what Windows tools write for ASCII text without one. Anything else with a zero byte in its first 8 KiB is binary.
 */
export function decodeText(buf: Buffer): string | null {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2, 2 + ((buf.length - 2) & ~1)));
    return body.swap16().toString("utf16le");
  }
  const head = buf.subarray(0, 8192);
  if (!head.includes(0)) return buf.toString("utf8");
  let even = 0;
  let odd = 0;
  for (let i = 0; i < head.length; i++) if (head[i] === 0) (i % 2 === 0 ? even++ : odd++);
  const zeros = even + odd;
  if (zeros * 3 < head.length) return null;
  if (odd * 20 >= zeros * 19) return buf.toString("utf16le");
  if (even * 20 >= zeros * 19) return Buffer.from(buf.subarray(0, buf.length & ~1)).swap16().toString("utf16le");
  return null;
}

export interface PublishScan {
  findings: SecretFinding[];
  /** The file was read. False for a binary file and for one over the size limit, which are not looked into. */
  looked: boolean;
}

/**
 * A scan for a file that is about to be committed, and then perhaps pushed. Unlike `scanFile` it does not skip a text file for being large,
 * up to `maxBytes`, and it reads UTF-16. It still does not look into binary files, and says that it did not.
 */
export async function scanForPublishing(file: string, maxBytes: number): Promise<PublishScan> {
  const info = await stat(file);
  if (!info.isFile() || info.size > maxBytes) return { findings: [], looked: false };
  const text = decodeText(await readFile(file));
  return text === null ? { findings: [], looked: false } : { findings: scanText(text), looked: true };
}
