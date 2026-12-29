import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, transformWithEsbuild, type UserConfig } from "vite";
import react from "@vitejs/plugin-react";
import {
  generateMacroPilotValidators,
  macroPilotSchemaPaths,
} from "./dev/generate-macro-pilot-validators";

const host = process.env.TAURI_DEV_HOST;
const projectRoot = dirname(fileURLToPath(import.meta.url));
const ALLOWED_PUBLIC_SECRET_FILES = new Set(["ai-keys.local.example.json"]);
const MERMAID_PARSER_VIRTUAL_PREFIX = "\0macro-mermaid-parser-source:";
const MACRO_PILOT_VALIDATORS_VIRTUAL_ID = "\0macro-pilot-schema-validators";

export const isMacroPilotValidatorsImport = (
  source: string,
  importer: string | undefined,
  rootDir: string = projectRoot
): boolean => {
  const importerPath = importer?.split(/[?#]/, 1)[0].replace(/\\/g, "/");
  const protocolPath = resolve(rootDir, "src/services/macroPilot/protocol.ts").replace(/\\/g, "/");
  return source === "./schemaValidators" && importerPath === protocolPath;
};

const createMacroPilotValidatorsPlugin = () => {
  return {
    name: "macro-pilot-schema-validators",
    enforce: "pre" as const,
    resolveId(source: string, importer?: string) {
      if (isMacroPilotValidatorsImport(source, importer)) {
        return MACRO_PILOT_VALIDATORS_VIRTUAL_ID;
      }
      return null;
    },
    async load(id: string) {
      if (id !== MACRO_PILOT_VALIDATORS_VIRTUAL_ID) return null;
      for (const schemaPath of macroPilotSchemaPaths(projectRoot)) {
        this.addWatchFile(schemaPath);
      }
      return generateMacroPilotValidators(projectRoot);
    },
  };
};

export const isPathInside = (parentPath: string, candidatePath: string): boolean => {
  const relativePath = relative(parentPath, candidatePath);
  return (
    relativePath !== "" &&
    relativePath !== ".." &&
    !relativePath.startsWith(`..${sep}`) &&
    !isAbsolute(relativePath)
  );
};

const createMermaidParserSourcePlugin = () => {
  // The recovered sources import langium and chevrotain directly. Keep both
  // in Macro's dependencies even though the published parser bundles them.
  const parserPackageRoot = resolve(projectRoot, "node_modules/@mermaid-js/parser");
  const parserDistRoot = resolve(parserPackageRoot, "dist");
  const parserSourceRoot = resolve(parserPackageRoot, "src");
  const sourceByAbsolutePath = new Map<string, string>();

  const visitSourceMaps = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        visitSourceMaps(entryPath);
        continue;
      }
      if (!entry.name.endsWith(".mjs.map")) continue;

      const sourceMap = JSON.parse(readFileSync(entryPath, "utf8")) as {
        sources?: string[];
        sourcesContent?: Array<string | null>;
      };
      sourceMap.sources?.forEach((sourcePath, index) => {
        const absoluteSourcePath = resolve(dirname(entryPath), sourcePath);
        const source = sourceMap.sourcesContent?.[index];
        if (
          isPathInside(parserSourceRoot, absoluteSourcePath) &&
          typeof source === "string"
        ) {
          sourceByAbsolutePath.set(absoluteSourcePath, source);
        }
      });
    }
  };

  visitSourceMaps(parserDistRoot);

  const parserLanguageEntrypoints: Record<string, string[]> = {
    info: ["InfoModule", "createInfoServices"],
    packet: ["PacketModule", "createPacketServices"],
    pie: ["PieModule", "createPieServices"],
    architecture: ["ArchitectureModule", "createArchitectureServices"],
    gitGraph: ["GitGraphModule", "createGitGraphServices"],
    eventmodeling: ["EventModelingModule", "createEventModelingServices"],
    radar: ["RadarModule", "createRadarServices"],
    railroad: ["RailroadModule", "createRailroadServices"],
    "railroad-abnf": ["RailroadAbnfModule", "createRailroadAbnfServices"],
    "railroad-ebnf": ["RailroadEbnfModule", "createRailroadEbnfServices"],
    "railroad-peg": ["RailroadPegModule", "createRailroadPegServices"],
    treemap: ["TreemapModule", "createTreemapServices"],
    treeView: ["TreeViewModule", "createTreeViewServices"],
    wardley: ["WardleyModule", "createWardleyServices"],
    cynefin: ["CynefinModule", "createCynefinServices"],
  };
  Object.entries(parserLanguageEntrypoints).forEach(([directory, exports]) => {
    sourceByAbsolutePath.set(
      resolve(parserSourceRoot, "language", directory, "index.ts"),
      `export { ${exports.join(", ")} } from "./module.js";`
    );
  });
  sourceByAbsolutePath.set(
    resolve(parserSourceRoot, "language/common/index.ts"),
    [
      'export * from "./matcher.js";',
      'export * from "./tokenBuilder.js";',
      'export * from "./valueConverter.js";',
    ].join("\n")
  );
  sourceByAbsolutePath.set(
    resolve(parserSourceRoot, "index.ts"),
    [
      'export { MermaidParseError, parse } from "./parse.js";',
      'export { isEmResetFrame } from "./language/generated/ast.js";',
      'export { createRailroadServices } from "./language/railroad/index.js";',
      'export { createRailroadAbnfServices } from "./language/railroad-abnf/index.js";',
      'export { createRailroadEbnfServices } from "./language/railroad-ebnf/index.js";',
      'export { createRailroadPegServices } from "./language/railroad-peg/index.js";',
    ].join("\n")
  );

  const resolveVirtualSource = (absolutePath: string): string | null => {
    const candidates = [
      absolutePath,
      absolutePath.replace(/\.js$/, ".ts"),
      resolve(absolutePath, "index.ts"),
    ];
    const match = candidates.find((candidate) => sourceByAbsolutePath.has(candidate));
    return match ? `${MERMAID_PARSER_VIRTUAL_PREFIX}${match}` : null;
  };

  const parserEntry = resolveVirtualSource(resolve(parserSourceRoot, "index.ts"));
  if (!parserEntry) {
    throw new Error(
      "Unable to recover @mermaid-js/parser sources for bundle-safe code splitting."
    );
  }

  return {
    name: "macro-mermaid-parser-source-split",
    enforce: "pre" as const,
    resolveId(source: string, importer?: string) {
      if (source === "@mermaid-js/parser") return parserEntry;
      if (!importer?.startsWith(MERMAID_PARSER_VIRTUAL_PREFIX) || !source.startsWith(".")) {
        return null;
      }
      const importerPath = importer.slice(MERMAID_PARSER_VIRTUAL_PREFIX.length);
      return resolveVirtualSource(resolve(dirname(importerPath), source));
    },
    load(id: string) {
      if (!id.startsWith(MERMAID_PARSER_VIRTUAL_PREFIX)) return null;
      return sourceByAbsolutePath.get(id.slice(MERMAID_PARSER_VIRTUAL_PREFIX.length)) ?? null;
    },
    async transform(code: string, id: string) {
      if (!id.startsWith(MERMAID_PARSER_VIRTUAL_PREFIX)) return null;
      return transformWithEsbuild(
        code,
        id.slice(MERMAID_PARSER_VIRTUAL_PREFIX.length),
        { loader: "ts", target: "esnext", sourcemap: false }
      );
    },
  };
};

const readPackageVersion = (rootDir: string = projectRoot): string => {
  const packageJsonPath = resolve(rootDir, "package.json");
  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
    version?: unknown;
  };

  if (typeof packageJson.version !== "string" || packageJson.version.trim().length === 0) {
    throw new Error(`Missing package.json version in ${packageJsonPath}`);
  }

  return packageJson.version.trim();
};

const hasNodePackage = (moduleId: string, packageName: string): boolean =>
  moduleId.includes(`/node_modules/${packageName}/`);

const sanitizeChunkName = (name: string): string =>
  name.replace(/[^a-zA-Z0-9_-]/g, '_');

const manualVendorChunk = (moduleId: string): string | undefined => {
  // Vite shares this helper across dynamic imports. Keeping it with Mermaid
  // makes every dynamic caller statically load the diagram runtime.
  if (moduleId === "\0vite/preload-helper.js") return "utils-vendor";

  // Retiring the 0.2 compiler removes Rollup's former shared dependency spine.
  // Keep workflow inspection and Macro tool policy in their own shared chunks
  // rather than folding their dependencies into the application entry.
  if (moduleId.endsWith("/src/services/workflowAgentTasks.ts")) {
    return "workflow-runtime";
  }
  if (moduleId.endsWith("/src/services/toolSecurityPolicy.ts")) {
    return "tool-policy";
  }

  if (!moduleId.includes("/node_modules/")) {
    return undefined;
  }

  if (
    hasNodePackage(moduleId, "react") ||
    hasNodePackage(moduleId, "react-dom")
  ) {
    return "react-vendor";
  }

  if (hasNodePackage(moduleId, "zustand")) {
    return "state-vendor";
  }

  if (hasNodePackage(moduleId, "@xyflow/react")) {
    return "graph-vendor";
  }

  if (
    hasNodePackage(moduleId, "@dnd-kit/core") ||
    hasNodePackage(moduleId, "@dnd-kit/utilities")
  ) {
    return "dnd-vendor";
  }

  if (
    hasNodePackage(moduleId, "codemirror") ||
    hasNodePackage(moduleId, "@codemirror/autocomplete") ||
    hasNodePackage(moduleId, "@codemirror/commands") ||
    hasNodePackage(moduleId, "@codemirror/lang-javascript") ||
    hasNodePackage(moduleId, "@codemirror/lang-rust") ||
    hasNodePackage(moduleId, "@codemirror/language") ||
    hasNodePackage(moduleId, "@codemirror/lint") ||
    hasNodePackage(moduleId, "@codemirror/search") ||
    hasNodePackage(moduleId, "@codemirror/theme-one-dark") ||
    hasNodePackage(moduleId, "@lezer/common") ||
    hasNodePackage(moduleId, "@lezer/highlight") ||
    hasNodePackage(moduleId, "@lezer/javascript") ||
    hasNodePackage(moduleId, "@lezer/lr")
  ) {
    return "editor-extensions";
  }

  if (
    hasNodePackage(moduleId, "@codemirror/state") ||
    hasNodePackage(moduleId, "@codemirror/view")
  ) {
    return "editor-core";
  }

  if (
    hasNodePackage(moduleId, "lexical") ||
    hasNodePackage(moduleId, "@lexical/clipboard") ||
    hasNodePackage(moduleId, "@lexical/react") ||
    hasNodePackage(moduleId, "@lexical/selection") ||
    hasNodePackage(moduleId, "@lexical/utils")
  ) {
    return "composer-lexical";
  }

  if (hasNodePackage(moduleId, "katex")) {
    return "markdown-math-vendor";
  }

  if (hasNodePackage(moduleId, "highlight.js")) {
    return "markdown-highlight-vendor";
  }

  if (
    hasNodePackage(moduleId, "react-markdown") ||
    hasNodePackage(moduleId, "rehype-katex") ||
    hasNodePackage(moduleId, "remark-gfm") ||
    hasNodePackage(moduleId, "remark-math") ||
    hasNodePackage(moduleId, "remark-parse") ||
    hasNodePackage(moduleId, "remark-rehype") ||
    hasNodePackage(moduleId, "unified") ||
    hasNodePackage(moduleId, "micromark") ||
    hasNodePackage(moduleId, "mdast-util-from-markdown") ||
    hasNodePackage(moduleId, "mdast-util-gfm") ||
    hasNodePackage(moduleId, "mdast-util-math") ||
    hasNodePackage(moduleId, "mdast-util-to-hast") ||
    hasNodePackage(moduleId, "hast-util-to-jsx-runtime") ||
    hasNodePackage(moduleId, "hast-util-whitespace") ||
    hasNodePackage(moduleId, "hast-util-to-text") ||
    hasNodePackage(moduleId, "unist-util-is") ||
    hasNodePackage(moduleId, "unist-util-position") ||
    hasNodePackage(moduleId, "unist-util-stringify-position") ||
    hasNodePackage(moduleId, "unist-util-visit") ||
    hasNodePackage(moduleId, "unist-util-visit-parents") ||
    hasNodePackage(moduleId, "vfile") ||
    hasNodePackage(moduleId, "vfile-message")
  ) {
    return "markdown-parser-vendor";
  }

  if (
    hasNodePackage(moduleId, "cose-base") ||
    hasNodePackage(moduleId, "layout-base")
  ) {
    return "diagram-cytoscape-layout-vendor";
  }

  if (hasNodePackage(moduleId, "cytoscape")) {
    return "diagram-cytoscape-core-vendor";
  }

  if (
    hasNodePackage(moduleId, "cytoscape-cose-bilkent") ||
    hasNodePackage(moduleId, "cytoscape-fcose")
  ) {
    return "diagram-cytoscape-extensions-vendor";
  }

  if (
    hasNodePackage(moduleId, "d3") ||
    moduleId.includes("/node_modules/d3-")
  ) {
    return "diagram-d3-vendor";
  }

  if (hasNodePackage(moduleId, "dagre-d3-es")) {
    return "diagram-layout-vendor";
  }

  if (hasNodePackage(moduleId, "roughjs")) {
    return "diagram-render-vendor";
  }

  if (hasNodePackage(moduleId, "lodash-es")) {
    return "diagram-utility-vendor";
  }

  if (
    hasNodePackage(moduleId, "@braintree/sanitize-url") ||
    hasNodePackage(moduleId, "@iconify/utils") ||
    hasNodePackage(moduleId, "dayjs") ||
    hasNodePackage(moduleId, "dompurify") ||
    hasNodePackage(moduleId, "khroma") ||
    hasNodePackage(moduleId, "marked") ||
    hasNodePackage(moduleId, "stylis") ||
    hasNodePackage(moduleId, "ts-dedent") ||
    hasNodePackage(moduleId, "uuid")
  ) {
    return "diagram-support-vendor";
  }

  if (
    moduleId.includes("/node_modules/mermaid/dist/diagram-api/") ||
    moduleId.includes("/node_modules/mermaid/dist/rendering-util/") ||
    moduleId.includes("/node_modules/mermaid/dist/themes/") ||
    moduleId.includes("/node_modules/mermaid/dist/utils/")
  ) {
    return "diagram-mermaid-runtime";
  }

  if (
    moduleId.includes("/node_modules/mermaid/dist/mermaid") ||
    moduleId.includes("/node_modules/mermaid/dist/defaultConfig") ||
    moduleId.includes("/node_modules/mermaid/dist/config") ||
    moduleId.includes("/node_modules/mermaid/dist/Diagram")
  ) {
    return "diagram-vendor";
  }

  if (
    hasNodePackage(moduleId, "@tauri-apps/api") ||
    hasNodePackage(moduleId, "@tauri-apps/plugin-dialog") ||
    hasNodePackage(moduleId, "@tauri-apps/plugin-http") ||
    hasNodePackage(moduleId, "@tauri-apps/plugin-notification") ||
    hasNodePackage(moduleId, "@tauri-apps/plugin-opener")
  ) {
    return "desktop-vendor";
  }

  if (hasNodePackage(moduleId, "sonner")) {
    return "notifications-vendor";
  }

  if (
    hasNodePackage(moduleId, "i18next") ||
    hasNodePackage(moduleId, "react-i18next") ||
    hasNodePackage(moduleId, "lucide-react") ||
    hasNodePackage(moduleId, "clsx") ||
    hasNodePackage(moduleId, "tailwind-merge")
  ) {
    return "utils-vendor";
  }

  return undefined;
};

const manualChunk = (id: string): string | undefined => {
  if (id === MACRO_PILOT_VALIDATORS_VIRTUAL_ID) return "pilot-schema-validators";
  const moduleId = id.replace(/\\/g, "/");
  if (moduleId.endsWith("/src/services/macroPilot/macroServerShape.generated.mjs")) {
    return "macro-server-schema";
  }
  // Keep the shared document readers separate from the desktop shell. Locale
  // segments are still imported together by the deferred AgSDL namespace.
  if (moduleId.includes("/src/vendor/agsdl/")) return "agsdl-reader";
  const locale = moduleId.match(/\/src\/i18n\/locales\/segments\/agsdl-([a-z-]+)\.json$/);
  if (locale) return `agsdl-locale-${locale[1]}`;
  // Keep content validation within the existing native-client transport budget,
  // independently of the account and vault orchestration that imports it.
  if (moduleId.endsWith("/src/services/macroPilot/contentValidators.generated.js")) {
    return "nativeClient-content-validation";
  }
  if (moduleId.endsWith("/src/services/markdownRenderProjection.ts")) {
    return "markdown-render-projection";
  }
  // The desktop shell and task workflows share these plan services.
  if (/\/src\/services\/(?:architectGitFlowService|architectPlanArtifactService|architectPlanService)\.ts$/.test(moduleId)) {
    return "architect-plan";
  }
  return manualVendorChunk(moduleId);
};

const collectProhibitedPublicSecretFiles = (dir: string, root: string): string[] => {
  if (!existsSync(dir)) {
    return [];
  }

  const prohibited: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      prohibited.push(...collectProhibitedPublicSecretFiles(entryPath, root));
      continue;
    }

    const isSecretJson = /^ai-keys.*\.json$/i.test(entry.name);
    if (isSecretJson && !ALLOWED_PUBLIC_SECRET_FILES.has(entry.name)) {
      prohibited.push(entryPath.slice(root.length + 1).replace(/\\/g, "/"));
    }
  }

  return prohibited;
};

export const validatePublicSecretFiles = (rootDir: string = projectRoot): void => {
  const publicDir = resolve(rootDir, "public");
  const prohibitedFiles = collectProhibitedPublicSecretFiles(publicDir, rootDir);

  if (prohibitedFiles.length === 0) {
    return;
  }

  throw new Error(
    [
      "Secret provider files are forbidden in public/ because Vite copies them into dist/.",
      `Move them to dev/${prohibitedFiles[0].split("/").pop() ?? "ai-keys.local.json"} and load them via Tauri dev overrides instead.`,
      `Blocked file${prohibitedFiles.length > 1 ? "s" : ""}: ${prohibitedFiles.join(", ")}`,
    ].join(" ")
  );
};

// https://vitejs.dev/config/
// Optimized for Bun runtime - Maximum Performance Configuration
const PUBLIC_VITE_ENV_KEYS = [
  'VITE_BACKEND_TRANSPORT',
  'VITE_REMOTE_API_BASE_URL',
  'VITE_REMOTE_API_PREFIX',
  'VITE_REMOTE_BACKEND_URL',
  'VITE_REMOTE_TIMEOUT_MS',
  'VITE_REMOTE_WORKSPACE_ID',
] as const;

// An explicit build mode keeps staging out of releases, including on machines
// that also build the test client. The address never comes from a link.
export function connectPreproductionOrigin(mode: string, value: string | undefined): string {
  if (mode !== 'macro-preproduction') return '';
  const url = value && URL.canParse(value) ? new URL(value) : null;
  const labels = url?.hostname.split('.') ?? [];
  if (!url || url.protocol !== 'https:' || value !== url.origin || url.port
    || url.hostname.length > 253 || labels.length < 2 || /^\d+$/.test(labels.at(-1)!)
    || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error('Set MACRO_CONNECT_PREPRODUCTION_ORIGIN to an HTTPS origin with a DNS name and no port or path.');
  }
  return url.origin;
}

export default defineConfig(({ command, mode }): UserConfig => {
  const appVersion = readPackageVersion(projectRoot);
  const loadedEnv = loadEnv(mode, projectRoot, '');
  const publicDefines = Object.fromEntries(PUBLIC_VITE_ENV_KEYS.map((key) => [
    `import.meta.env.${key}`,
    JSON.stringify(loadedEnv[key] ?? ''),
  ]));

  if (command === "build") {
    validatePublicSecretFiles(projectRoot);
  }

  return {
    cacheDir: process.env.VITE_MACRO_DEMO === 'architect' ? '.demo-vite-cache/architect' : 'node_modules/.vite',
    base: command === "build" ? "./" : "/",
    // Vite's prefix matching would expose arbitrary VITE_* secrets. Publish
    // exact non-secret keys below instead of opening a broad prefix.
    envPrefix: '__MACRO_NO_PUBLIC_ENV__',
    define: {
      'import.meta.env.VITE_APP_VERSION': JSON.stringify(appVersion),
      'import.meta.env.VITE_MACRO_CONNECT_PREPRODUCTION_ORIGIN': JSON.stringify(
        connectPreproductionOrigin(mode, process.env.MACRO_CONNECT_PREPRODUCTION_ORIGIN),
      ),
      ...publicDefines,
      'import.meta.env.VITE_MACRO_TASK_AGENT': JSON.stringify(
        (command === 'serve' || mode === 'macro-preproduction') && loadedEnv.VITE_MACRO_TASK_AGENT === '1' ? '1' : '',
      ),
      'import.meta.env.VITE_MACRO_DEMO': JSON.stringify(
        command === 'build' ? '' : loadedEnv.VITE_MACRO_DEMO ?? '',
      ),
      'import.meta.env.VITE_TAURI_BROWSER_BRIDGE_PORT': JSON.stringify(
        command === 'build' ? undefined : loadedEnv.VITE_TAURI_BROWSER_BRIDGE_PORT,
      ) ?? 'undefined',
      'import.meta.env.VITE_TAURI_BROWSER_BRIDGE': JSON.stringify(
        command === 'build' ? '' : loadedEnv.VITE_TAURI_BROWSER_BRIDGE ?? '',
      ),
      'import.meta.env.VITE_TAURI_BROWSER_BRIDGE_TOKEN': JSON.stringify(
        command === 'build' ? '' : loadedEnv.VITE_TAURI_BROWSER_BRIDGE_TOKEN ?? '',
      ),
    },
    // Local JSON is consumed through default exports; emit object literals so
    // large locale objects do not gain an escaped JSON.parse string wrapper.
    json: { namedExports: false, stringify: false },
    plugins: [
      createMacroPilotValidatorsPlugin(),
      createMermaidParserSourcePlugin(),
      react({
        // Use automatic JSX runtime for smaller bundle
        jsxRuntime: 'automatic',
      }),
    ],

    esbuild: { legalComments: 'none' },

    // =============================================================================
    // BUILD OPTIMIZATIONS - Code Splitting & Chunking
    // =============================================================================
    build: {
      // Target modern browsers for smaller bundles (Tauri uses WebView2/WebKit)
      target: "esnext",

      // Terser keeps the generated Mermaid parser below the existing release budget.
      minify: "terser",

      terserOptions: {
        compress: {
          passes: 2,
          // Keep console.error/warn in release builds for crash diagnostics.
          pure_funcs: process.env.NODE_ENV === 'production'
            ? ['console.log', 'console.info', 'console.debug', 'console.trace']
            : [],
          drop_debugger: process.env.NODE_ENV === 'production',
        },
        format: {
          comments: false,
        },
      },

      // Code splitting configuration
      rollupOptions: {
        input: { main: resolve(projectRoot, "index.html") },
        output: {
          // Manual chunks for optimal code splitting
          manualChunks: manualChunk,

          // Chunk naming strategy
          chunkFileNames: (chunkInfo) => {
            const chunkName = chunkInfo.name || (
              chunkInfo.facadeModuleId
                ? chunkInfo.facadeModuleId.split('/').pop()?.replace(/\.[^/.]+$/, '')
                : undefined
            );
            return `assets/${sanitizeChunkName(chunkName || 'chunk')}-[hash].js`;
          },

          // Entry file naming
          entryFileNames: "assets/[name]-[hash].js",

          // Asset file naming
          assetFileNames: (assetInfo) => {
            const info = assetInfo.name ? assetInfo.name.split('.') : [];
            const ext = info[info.length - 1];
            if (/\.(png|jpe?g|gif|svg|webp|ico)$/.test(assetInfo.name || '')) {
              return `assets/images/[name]-[hash][extname]`;
            }
            if (/\.(woff2?|ttf|otf|eot)$/.test(assetInfo.name || '')) {
              return `assets/fonts/[name]-[hash][extname]`;
            }
            return `assets/[name]-[hash][extname]`;
          },
        },
      },

      // Split CSS into separate files
      cssCodeSplit: true,

      // Modern CSS minification
      cssMinify: 'esbuild',

      // The bundle size check enforces this limit for the app entry bundles.
      chunkSizeWarningLimit: 1200,

      // Disable source maps in production for smaller builds
      sourcemap: false,

      // Report compressed size for better analysis
      reportCompressedSize: true,

      // Inline assets under 4kb as base64
      assetsInlineLimit: 4096,
    },

    // =============================================================================
    // DEPENDENCY OPTIMIZATION - Pre-bundling
    // =============================================================================
    optimizeDeps: {
      // Dependencies to pre-bundle
      include: [
        "react",
        "react-dom",
        "react-dom/client",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "sonner",
        "zustand",
        // Pre-bundle React Flow for its CommonJS selector dependencies.
        // The Architect panel still imports it lazily at runtime.
        "@xyflow/react",
        "i18next",
        "react-i18next",
        "lucide-react",
        "clsx",
        "tailwind-merge",
      ],

      // Exclude heavy dependencies that should be lazy loaded
      exclude: [
        "@codemirror/view",
        "@codemirror/state",
        "codemirror",
      ],

      // Force re-optimization when these change
      force: false,
    },

    // =============================================================================
    // SERVER CONFIGURATION - Tauri Development
    // =============================================================================
    server: {
      port: Number(process.env.MACRO_TAURI_BROWSER_UI_PORT || 1422),
      strictPort: true,
      host: host || false,
      hmr: host
        ? {
          protocol: "ws",
          host,
          port: 1423,
        }
        : undefined,
      watch: {
        // Ignore src-tauri to prevent rebuild loops
        ignored: ["**/src-tauri/**"],
      },
    },

    // =============================================================================
    // PERFORMANCE OPTIMIZATIONS
    // =============================================================================

    // Prevent Vite from clearing screen (keeps Rust errors visible)
    clearScreen: false,

    // Resolve aliases for cleaner imports
    resolve: {
      dedupe: [
        "react",
        "react-dom",
        "@codemirror/autocomplete",
        "@codemirror/commands",
        "@codemirror/language",
        "@codemirror/lint",
        "@codemirror/search",
        "@codemirror/state",
        "@codemirror/view",
      ],
      alias: {
        "@": "/src",
        "@components": "/src/components",
        "@stores": "/src/stores",
        "@services": "/src/services",
        "@utils": "/src/utils",
        "@types": "/src/types",
        "@hooks": "/src/hooks",
      },
    },

    // CSS configuration
    css: {
      devSourcemap: true,
      modules: {
        localsConvention: "camelCase",
      },
    },

    // Preview server configuration
    preview: {
      port: 1422,
      strictPort: true,
    },
  };
});
