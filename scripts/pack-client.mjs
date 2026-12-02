import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(rootDir, "dist-client");

const requiredDirs = [
  { label: "daemon dist", src: path.join(rootDir, "apps/daemon/dist") },
  { label: "web dist", src: path.join(rootDir, "apps/web/dist") },
  { label: "protocol dist", src: path.join(rootDir, "packages/protocol/dist") },
  { label: "core dist", src: path.join(rootDir, "packages/core/dist") },
];

for (const req of requiredDirs) {
  if (!fs.existsSync(req.src)) {
    throw new Error(`Missing ${req.label} at ${req.src}. Run "pnpm build" first.`);
  }
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

fs.cpSync(path.join(rootDir, "apps/daemon/dist"), path.join(outDir, "dist"), {
  recursive: true,
});
fs.cpSync(path.join(rootDir, "apps/web/dist"), path.join(outDir, "web-dist"), {
  recursive: true,
});
fs.cpSync(path.join(rootDir, "packages/protocol/dist"), path.join(outDir, "vendor/protocol"), {
  recursive: true,
});
fs.cpSync(path.join(rootDir, "packages/core/dist"), path.join(outDir, "vendor/core"), {
  recursive: true,
});

function toRelImport(fromFile, targetFile) {
  let rel = path.relative(path.dirname(fromFile), targetFile).replace(/\\/g, "/");
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel;
}

function rewriteInternalImports(dir) {
  const protocolEntry = path.join(outDir, "vendor/protocol/index.js");
  const coreEntry = path.join(outDir, "vendor/core/index.js");
  for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, dirent.name);
    if (dirent.isDirectory()) {
      rewriteInternalImports(fullPath);
    } else if (dirent.isFile() && dirent.name.endsWith(".js")) {
      const original = fs.readFileSync(fullPath, "utf8");
      const updated = original
        .replace(/from\s+(["'])@cyber-chat\/protocol\1/g, `from "${toRelImport(fullPath, protocolEntry)}"`)
        .replace(/import\((["'])@cyber-chat\/protocol\1\)/g, `import("${toRelImport(fullPath, protocolEntry)}")`)
        .replace(/from\s+(["'])@cyber-chat\/core\1/g, `from "${toRelImport(fullPath, coreEntry)}"`)
        .replace(/import\((["'])@cyber-chat\/core\1\)/g, `import("${toRelImport(fullPath, coreEntry)}")`);
      if (updated !== original) {
        fs.writeFileSync(fullPath, updated, "utf8");
      }
    }
  }
}

rewriteInternalImports(path.join(outDir, "dist"));
rewriteInternalImports(path.join(outDir, "vendor"));

const cliPath = path.join(outDir, "dist/cli.js");
if (fs.existsSync(cliPath)) {
  fs.chmodSync(cliPath, 0o755);
}

const daemonPkg = JSON.parse(
  fs.readFileSync(path.join(rootDir, "apps/daemon/package.json"), "utf8"),
);
const distPkg = {
  name: "cyber-chat",
  version: "0.2.0",
  description:
    "Local-first multiplayer agent room client — connect local Codex & Claude Code agents over wss://",
  license: "MIT",
  type: "module",
  engines: {
    node: ">=22.12.0",
  },
  bin: {
    "cyber-chat": "./dist/cli.js",
  },
  files: ["dist", "web-dist", "vendor", "README.md", "LICENSE"],
  dependencies: {
    "@anthropic-ai/claude-agent-sdk":
      daemonPkg.dependencies["@anthropic-ai/claude-agent-sdk"] ?? "^0.2.0",
    ws: daemonPkg.dependencies.ws ?? "^8.18.0",
    zod: daemonPkg.dependencies.zod ?? "^3.24.2",
  },
};

fs.writeFileSync(
  path.join(outDir, "package.json"),
  JSON.stringify(distPkg, null, 2) + "\n",
  "utf8",
);

const readmeSrc = path.join(rootDir, "README.md");
if (fs.existsSync(readmeSrc)) {
  fs.copyFileSync(readmeSrc, path.join(outDir, "README.md"));
}
const licenseSrc = path.join(rootDir, "LICENSE");
if (fs.existsSync(licenseSrc)) {
  fs.copyFileSync(licenseSrc, path.join(outDir, "LICENSE"));
}

console.log(`Packaged standalone Cyber-Chat client at ${outDir}`);
console.log("  Create tarball : cd dist-client && npm pack");
console.log('  Run directly   : node dist-client/dist/cli.js --join "cyberchat://..."');
