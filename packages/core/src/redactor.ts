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
];

const ENV_FILENAMES = [".env", ".env.local", ".env.development", ".env.production"];
const SAFE_LITERAL_RE = /^(?:true|false|null|undefined|localhost|127\.0\.0\.1|\d+)$/i;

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
  for (const filename of ENV_FILENAMES) {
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
      text = text.replace(rule.pattern, (match) => {
        count += 1;
        categories.add(rule.category);
        if (rule.category === "bearer_token") {
          return "Bearer [REDACTED:bearer_token]";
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
