import fs from "node:fs";
import path from "node:path";

export interface RedactionRule {
  category: string;
  pattern: RegExp;
}

export interface RedactionResult {
  text: string;
  count: number;
  categories: string[];
}

const DEFAULT_RULES: RedactionRule[] = [
  {
    category: "private_key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    category: "anthropic_key",
    pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  },
  {
    category: "openai_key",
    pattern: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    category: "github_token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  },
  {
    category: "aws_access_key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    category: "slack_token",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    category: "stripe_key",
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  },
  {
    category: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    category: "bearer_token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/gi,
  },
  {
    category: "db_uri_credentials",
    pattern: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@]+:[^@\s/]+@[^\s"'`]+/gi,
  },
  {
    category: "aws_secret_key",
    pattern: /\b(aws_secret_access_key|aws_session_token)(\s*[:=]\s*["']?)[A-Za-z0-9/+=]{20,}(["']?)/gi,
  },
  {
    category: "google_api_key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    category: "npm_token",
    pattern: /\bnpm_[A-Za-z0-9]{36}\b/g,
  },
  {
    category: "gitlab_token",
    pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    category: "hf_token",
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/g,
  },
];

const FALLBACK_ENV_FILENAMES = [".env", ".env.local", ".env.development", ".env.production"];
const ENV_FILE_RE = /^\.env(?:\.[A-Za-z0-9_-]+)*$/;
const ENV_EXCLUDED_RE = /\.(?:example|sample|template|dist)$/i;
const SAFE_LITERAL_RE = /^(?:true|false|null|undefined|localhost|127\.0\.0\.1|\d+)$/i;
const PEM_BEGIN = "-----BEGIN";
const PEM_HEADER_COMPLETE_RE = /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----\r?$/;
const PEM_FULL_BLOCK_RE =
  /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const MULTI_WORD_LOOKBACK_RE =
  /\b(?:bearer\s*|(?:aws_secret_access_key|aws_session_token)\s*(?:[:=]\s*["']?)?)$/i;
const MAX_PEM_HOLD_CHARS = 16_384;
const MAX_STREAM_BUFFER_CHARS = 4_096;

export function parseEnvSecretValues(content: string, minLength: number = 12): string[] {
  const values = new Set<string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (val.length < minLength) continue;
    if (SAFE_LITERAL_RE.test(val)) continue;
    // Skip obvious plain URLs without credentials unless key looks sensitive
    const keyLooksSensitive = /(?:KEY|SECRET|TOKEN|PASS|PWD|AUTH|CRED|DSN|CERT|PRIVATE)/i.test(key);
    if (!keyLooksSensitive && /^https?:\/\/[^:@]+$/i.test(val)) continue;
    values.add(val);
  }
  return Array.from(values).sort((a, b) => b.length - a.length);
}

export function loadEnvSecretsFromWorkspace(workspacePath: string): string[] {
  const all = new Set<string>();
  let filenames: string[] = FALLBACK_ENV_FILENAMES;
  try {
    filenames = fs
      .readdirSync(workspacePath)
      .filter((name) => ENV_FILE_RE.test(name) && !ENV_EXCLUDED_RE.test(name));
  } catch {
    // Fall back to standard filenames if workspace cannot be listed
  }

  for (const filename of filenames) {
    const fullPath = path.join(workspacePath, filename);
    try {
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const content = fs.readFileSync(fullPath, "utf8");
        for (const secret of parseEnvSecretValues(content)) {
          all.add(secret);
        }
      }
    } catch {
      // Ignore unreadable env files
    }
  }
  return Array.from(all).sort((a, b) => b.length - a.length);
}

export class SecretRedactor {
  private readonly rules: RedactionRule[];
  private exactSecrets: string[];

  constructor(options?: { extraRules?: RedactionRule[]; exactSecrets?: string[] }) {
    this.rules = [...DEFAULT_RULES, ...(options?.extraRules ?? [])];
    this.exactSecrets = [...(options?.exactSecrets ?? [])].sort((a, b) => b.length - a.length);
  }

  setExactSecrets(secrets: string[]): void {
    this.exactSecrets = Array.from(new Set(secrets)).sort((a, b) => b.length - a.length);
  }

  getExactSecretCount(): number {
    return this.exactSecrets.length;
  }

  getExactSecrets(): string[] {
    return [...this.exactSecrets];
  }

  createStream(): StreamingSecretRedactor {
    return new StreamingSecretRedactor(this);
  }

  redact(input: string): RedactionResult {
    if (!input) {
      return { text: input, count: 0, categories: [] };
    }
    let text = input;
    let count = 0;
    const categories = new Set<string>();

    // First scrub exact workspace .env secrets so raw strings are caught even if custom-formatted
    for (const secret of this.exactSecrets) {
      if (!secret) continue;
      if (text.includes(secret)) {
        const parts = text.split(secret);
        count += parts.length - 1;
        text = parts.join("[REDACTED:env_secret]");
        categories.add("env_secret");
      }
    }

    // Then run pattern-based redaction rules
    for (const rule of this.rules) {
      rule.pattern.lastIndex = 0;
      text = text.replace(rule.pattern, (match, ...args) => {
        count += 1;
        categories.add(rule.category);
        if (rule.category === "bearer_token") {
          return "Bearer [REDACTED:bearer_token]";
        }
        if (rule.category === "aws_secret_key") {
          const key = String(args[0] ?? "");
          const sep = String(args[1] ?? "");
          const quote = String(args[2] ?? "");
          return `${key}${sep}[REDACTED:aws_secret_key]${quote}`;
        }
        if (rule.category === "db_uri_credentials") {
          const schemeEnd = match.indexOf("://");
          const atIdx = match.lastIndexOf("@");
          if (schemeEnd > 0 && atIdx > schemeEnd) {
            return `${match.slice(0, schemeEnd + 3)}[REDACTED:credentials]${match.slice(atIdx)}`;
          }
        }
        return `[REDACTED:${rule.category}]`;
      });
    }

    return {
      text,
      count,
      categories: Array.from(categories),
    };
  }
}

function isSafeCutChar(ch: string): boolean {
  return /\s/.test(ch) || /[，。！？；：、（）【】《》「」\u4e00-\u9fff]/.test(ch);
}

/**
 * Streaming wrapper over SecretRedactor that buffers incomplete token/secret
 * boundaries across arbitrary chunk splits so raw secrets never leak in deltas.
 */
export class StreamingSecretRedactor {
  private buffer = "";

  constructor(private readonly redactor: SecretRedactor) {}

  push(chunk: string): RedactionResult {
    if (!chunk) {
      return { text: "", count: 0, categories: [] };
    }
    this.buffer += chunk;

    // 1. Protect multi-line PEM private keys from being split mid-block
    const lastBegin = this.buffer.lastIndexOf(PEM_BEGIN);
    let hasUnclosedPem = false;
    let limit = this.buffer.length;

    if (lastBegin >= 0) {
      const afterBegin = this.buffer.slice(lastBegin);
      if (!PEM_FULL_BLOCK_RE.test(afterBegin)) {
        const nlIdx = afterBegin.indexOf("\n");
        const isPotentialPrivateKey =
          nlIdx < 0
            ? afterBegin.length < 128
            : PEM_HEADER_COMPLETE_RE.test(afterBegin.slice(0, nlIdx));
        if (isPotentialPrivateKey) {
          hasUnclosedPem = true;
          if (afterBegin.length > MAX_PEM_HOLD_CHARS) {
            const safePrefix = this.redactor.redact(this.buffer.slice(0, lastBegin));
            this.buffer = "";
            const categories = new Set(safePrefix.categories);
            categories.add("private_key");
            return {
              text: `${safePrefix.text}[REDACTED:private_key]`,
              count: safePrefix.count + 1,
              categories: Array.from(categories),
            };
          }
          limit = lastBegin;
        }
      }
    }

    if (!hasUnclosedPem) {
      for (let len = Math.min(PEM_BEGIN.length - 1, this.buffer.length); len >= 1; len--) {
        if (this.buffer.endsWith(PEM_BEGIN.slice(0, len))) {
          limit = this.buffer.length - len;
          break;
        }
      }
    }

    if (limit <= 0) {
      return { text: "", count: 0, categories: [] };
    }

    const exactSecrets = this.redactor.getExactSecrets();
    const maxExactLen = exactSecrets[0]?.length ?? 0;

    // 2. Find latest safe character boundary <= limit
    let cutIdx = 0;
    for (let i = limit - 1; i >= 0; i--) {
      if (isSafeCutChar(this.buffer[i]!)) {
        cutIdx = i + 1;
        break;
      }
    }

    // Safety cap for huge spaceless blobs when not inside an unclosed PEM block
    if (!hasUnclosedPem && limit > MAX_STREAM_BUFFER_CHARS) {
      const holdTail = Math.min(limit, Math.max(256, maxExactLen));
      const minEmit = Math.max(0, limit - holdTail);
      if (cutIdx < minEmit) {
        cutIdx = minEmit;
      }
    }

    // 3. Multi-word rule lookback & exact-secret boundary protection
    let changed = true;
    while (changed && cutIdx > 0) {
      changed = false;
      const head = this.buffer.slice(0, cutIdx);
      const multiMatch = head.match(MULTI_WORD_LOOKBACK_RE);
      if (multiMatch?.index !== undefined && multiMatch.index < cutIdx) {
        cutIdx = multiMatch.index;
        changed = true;
        continue;
      }

      for (const secret of exactSecrets) {
        if (!secret) continue;
        const scanStart = Math.max(0, cutIdx - secret.length + 1);
        for (let start = scanStart; start < cutIdx; start++) {
          const remaining = limit - start;
          if (remaining < secret.length) {
            if (secret.startsWith(this.buffer.slice(start, limit))) {
              cutIdx = start;
              changed = true;
              break;
            }
          } else if (
            start + secret.length > cutIdx &&
            this.buffer.slice(start, start + secret.length) === secret
          ) {
            cutIdx = start;
            changed = true;
            break;
          }
        }
        if (changed) break;
      }
    }

    if (cutIdx <= 0) {
      return { text: "", count: 0, categories: [] };
    }

    const toEmit = this.buffer.slice(0, cutIdx);
    this.buffer = this.buffer.slice(cutIdx);
    return this.redactor.redact(toEmit);
  }

  flush(): RedactionResult {
    if (!this.buffer) {
      return { text: "", count: 0, categories: [] };
    }
    const remaining = this.buffer;
    this.buffer = "";
    return this.redactor.redact(remaining);
  }
}
