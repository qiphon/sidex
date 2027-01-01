import { defineConfig } from 'vite';
import * as path from 'path';
import { execFileSync } from 'node:child_process';
import { nlsPlugin } from './scripts/vite-plugin-nls';
import { version as appVersion } from './package.json';

function sidexBuildRevision() {
  let revision = 'unknown';
  try {
    // Read the actual checked-out commit, rather than GITHUB_SHA (which
    // could refer to a different branch from the one CI is building).
    const sha = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: __dirname,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^[a-f0-9]{40}$/.test(sha)) {
      revision = sha;
    }
  } catch {
    // Source archives need not contain Git metadata.
  }
  return {
    name: 'sidex-build-revision',
    transformIndexHtml(html: string) {
      return html.replace('__SIDEX_BUILD_COMMIT__', revision);
    },
  };
}

// These dynamic entrypoints are always needed. Fetch them while the shared
// runtime loads, but leave evaluation to main.ts after translations are ready.
function preloadWorkbench(): import('vite').Plugin {
  return {
    name: 'sidex-preload-workbench',
    apply: 'build',
    transformIndexHtml(html, { bundle, path }) {
      if (!bundle || path.endsWith('/team-host.html')) { return; }
      const tags: import('vite').HtmlTagDescriptor[] = [];
      const seen = new Set([...html.matchAll(/<link [^>]*href="\/([^"]+)"/g)].map(match => match[1]));
      function preload(fileName: string) {
        const chunk = bundle?.[fileName];
        if (chunk?.type !== 'chunk' || seen.has(fileName)) { return; }
        seen.add(fileName);
        tags.push({
          tag: 'link', attrs: { rel: 'modulepreload', crossorigin: true, href: '/' + fileName },
          injectTo: 'head',
        });
        for (const css of chunk.viteMetadata?.importedCss ?? []) {
          if (seen.has(css)) { continue; }
          seen.add(css);
          tags.push({
            tag: 'link', attrs: { rel: 'preload', as: 'style', crossorigin: true, href: '/' + css },
            injectTo: 'head',
          });
        }
        chunk.imports.forEach(preload);
      }
      const startupEntries = new Set([
        'workbench.core.main', 'workbench.views.main', 'workbench.web.main',
        'web.main', 'web.factory', 'shellCommand.contribution', 'sidexServices',
      ]);
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === 'chunk' && chunk.isDynamicEntry && startupEntries.has(chunk.name)) {
          preload(chunk.fileName);
        }
      }
      return tags;
    },
  };
}

function startupChunks(): import('rollup').GetManualChunk {
  let groups: Map<string, string> | undefined;
  return (id, { getModuleIds, getModuleInfo }) => {
    if (!groups) {
      groups = new Map();
      const all = [...getModuleIds()];
      const closure = (suffix: string) => {
        const root = all.find(module => module.endsWith(suffix));
        const deps = new Set<string>();
        if (root) {
          deps.add(root);
          for (const dep of deps) {
            for (const child of getModuleInfo(dep)?.importedIds ?? []) { deps.add(child); }
          }
        }
        return deps;
      };
      const browser = closure('/vs/workbench/workbench.web.main.ts');
      // Assign only the intersection. In particular the worker registers its
      // own lifecycle service, which must never run in the workbench.
      for (const [suffix, name] of [
        ['/teamHostMain.ts', 'teamHostShared'],
        ['/src/main.ts', 'bootstrap'],
        ['/editorWebWorkerMain.ts', 'editorWorkerShared'],
        ['/textMateTokenizationWorker.workerMain.ts', 'textMateShared'],
        ['/extensionHostWorkerMain.ts', 'extensionShared'],
        ['/outputLinkComputerMain.ts', 'outputShared'],
        ['/vs/editor/editor.all.ts', 'editor'],
        ['/vs/workbench/browser/web.main.ts', 'workbench'],
      ]) {
        for (const module of closure(suffix)) {
          if (browser.delete(module) && !getModuleInfo(module)?.isEntry && !module.endsWith(suffix)) {
            groups.set(module, name);
          }
        }
      }
    }
    return groups.get(id) || undefined;
  };
}

function quietMissingSourceMaps() {
  const skip = [/\/vscode-textmate\/.*\.js\.map$/];
  return {
    name: 'sidex-quiet-missing-source-maps',
    configureServer(server: import('vite').ViteDevServer) {
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? '';
        if (skip.some((re) => re.test(url))) {
          res.statusCode = 204;
          res.end();
          return;
        }
        next();
      });
    },
  };
}

/**
 * Proxy VS Code Gallery API requests to OpenVSX API.
 * Translates Microsoft Marketplace POST queries to OpenVSX GET queries.
 */
function galleryProxy() {
  return {
    name: 'sidex-gallery-proxy',
    configureServer(server: import('vite').ViteDevServer) {
      server.middlewares.use(async (req, res, next) => {
        // Only intercept VS Code Gallery API extensionquery requests
        if (!req.url?.startsWith('/api/gallery/extensionquery')) {
          return next();
        }

        // Collect request body
        let body = '';
        req.on('data', (chunk: string) => (body += chunk));
        req.on('end', async () => {
          try {
            const query = JSON.parse(body);
            const filter = query.filters?.[0];
            const criteria = filter?.criteria || [];
            const searchText = criteria.find((c: any) => c.filterType === 10)?.value || '';
            const category = criteria.find((c: any) => c.filterType === 5)?.value;
            const extensionIds = criteria
              .filter((c: any) => c.filterType === 4)
              .map((c: any) => c.value);
            const pageSize = filter?.pageSize || 20;
            const pageNumber = filter?.pageNumber || 0;
            const sortBy = filter?.sortBy || 0; // 0=relevance, 4=downloads, 6=rating

            let openvsxUrl = 'https://open-vsx.org/api/-/search';
            const params = new URLSearchParams();

            if (extensionIds.length > 0) {
              // Query by extension IDs
              const results: any[] = [];
              for (const extId of extensionIds) {
                const [namespace, name] = extId.split('.');
                try {
                  const resp = await fetch(
                    `https://open-vsx.org/api/${namespace}/${name}/latest`,
                  );
                  if (resp.ok) {
                    const data = await resp.json();
                    results.push(convertOpenVsxToGallery(data));
                  }
                } catch {
                  // Skip unavailable extensions
                }
              }
              const response = {
                results: [
                  {
                    extensions: results,
                    resultMetadata: [
                      {
                        metadataType: 'ResultCount',
                        metadataItems: [{ name: 'TotalCount', count: results.length }],
                      },
                    ],
                  },
                ],
              };
              res.setHeader('Content-Type', 'application/json');
              res.statusCode = 200;
              res.end(JSON.stringify(response));
              return;
            }

            if (searchText) {
              params.set('query', searchText);
            }
            params.set('offset', String(pageNumber * pageSize));
            params.set('size', String(pageSize));

            if (category) {
              params.set('category', category);
            }

            // Map VS Code sort to OpenVSX sort
            const sortMap: Record<number, string> = {
              4: 'downloadCount',
              6: 'averageRating',
              10: 'timestamp',
            };
            const openvsxSort = sortMap[sortBy];
            if (openvsxSort) {
              params.set('sortBy', openvsxSort);
            }

            const fetchUrl = `${openvsxUrl}?${params.toString()}`;
            const openvsxResp = await fetch(fetchUrl);

            if (!openvsxResp.ok) {
              res.statusCode = openvsxResp.status;
              res.end(await openvsxResp.text());
              return;
            }

            const openvsxData = await openvsxResp.json();
            const galleryResults = (openvsxData.extensions || []).map(
              convertOpenVsxToGallery,
            );

            const response = {
              results: [
                {
                  extensions: galleryResults,
                  resultMetadata: [
                    {
                      metadataType: 'ResultCount',
                      metadataItems: [
                        {
                          name: 'TotalCount',
                          count: openvsxData.totalSize || galleryResults.length,
                        },
                      ],
                    },
                  ],
                },
              ],
            };

            res.setHeader('Content-Type', 'application/json');
            res.statusCode = 200;
            res.end(JSON.stringify(response));
          } catch (err: any) {
            console.error('[Gallery Proxy] Error:', err);
            res.statusCode = 500;
            res.end(JSON.stringify({ error: err.message }));
          }
        });
      });
    },
  };
}

/**
 * Convert OpenVSX extension metadata to VS Code Gallery format.
 */
function convertOpenVsxToGallery(openvsx: any) {
  const namespace = openvsx.namespace || openvsx.publisher?.publisherName || 'unknown';
  const name = openvsx.name || 'unknown';
  const version = openvsx.version || '0.0.0';
  const publisher = openvsx.publisher?.displayName || namespace;
  const displayName = openvsx.displayName || name;
  const description = openvsx.shortDescription || openvsx.description || '';
  const downloadCount = openvsx.downloadCount || 0;
  const averageRating = openvsx.averageRating || 0;
  const releaseDate = openvsx.timestamp || new Date().toISOString();
  const lastUpdated = openvsx.timestamp || new Date().toISOString();

  // Extract categories/tags
  const categories = openvsx.categories || [];
  const tags = openvsx.tags || [];

  // Build files/asset URIs using OpenVSX format
  const baseUri = `https://open-vsx.org/api/${namespace}/${name}/${version}`;
  const unpkgBase = `https://open-vsx.org/vscode/unpkg/${namespace}/${name}/${version}`;

  return {
    extensionId: `${namespace}.${name}`,
    extensionName: name,
    displayName,
    flags: 'validated',
    shortDescription: description,
    description,
    versions: [
      {
        version,
        targetPlatform: openvsx.targetPlatform || 'universal',
        properties: [
          { key: 'Microsoft.VisualStudio.Code.Engine', value: openvsx.engines?.vscode || '*' },
          { key: 'Microsoft.VisualStudio.Services.LicenseResult', value: openvsx.license || '' },
        ],
        assetUri: unpkgBase,
        fallbackAssetUri: unpkgBase,
        files: [
          { assetType: 'Manifest', source: `${unpkgBase}/package.json` },
          { assetType: 'Icon', source: openvsx.files?.icon || `${baseUri}/file/icon.png` },
          {
            assetType: 'Details',
            source: openvsx.files?.readme || `${baseUri}/file/README.md`,
          },
          {
            assetType: 'License',
            source: openvsx.files?.license || `${baseUri}/file/LICENSE`,
          },
          {
            assetType: 'Download',
            source: openvsx.files?.download || `${baseUri}/file/${namespace}.${name}-${version}.vsix`,
          },
          {
            assetType: 'Vsix',
            source: openvsx.files?.download || `${baseUri}/file/${namespace}.${name}-${version}.vsix`,
          },
        ],
      },
    ],
    publisher: {
      publisherId: namespace,
      publisherName: namespace,
      displayName: publisher,
      flags: 'verified',
    },
    categories,
    tags,
    installationTargets: [{ targetPlatform: 'universal' }],
    statistics: [
      { statisticName: 'install', value: downloadCount },
      { statisticName: 'averagerating', value: averageRating },
      { statisticName: 'ratingcount', value: openvsx.reviewCount || 0 },
    ],
    releaseDate,
    lastUpdated,
    publishedDate: releaseDate,
  };
}

export default defineConfig({
  clearScreen: false,
  define: {
    __SIDEX_APP_VERSION__: JSON.stringify(appVersion),
  },
  assetsInclude: ['**/*.wasm', '**/*.json', '**/*.tmLanguage.json'],
  publicDir: 'public',
  plugins: [sidexBuildRevision(), preloadWorkbench(), nlsPlugin(), quietMissingSourceMaps(), galleryProxy()],
  server: {
    port: 1420,
    strictPort: true,
    allowedHosts: ['.monkeycode-ai.online'],
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
  envPrefix: ['VITE_', 'TAURI_'],
  resolve: {
    alias: {
      'vs': path.resolve(__dirname, 'src/vs'),
    },
  },
  build: {
    target: ['es2022', 'chrome100', 'safari15'],
    modulePreload: {
      // TextMate loads its grammar and Oniguruma modules inside a Worker.
      // Vite's link-injection helper needs document. Use native import() there.
      resolveDependencies: (_url, deps, { hostId }) => hostId === 'assets/textMateWorker.js' ? [] : deps,
    },
    minify: 'esbuild',
    // Full Rollup source maps retain the entire workbench in memory. Release
    // builds omit them; developers can opt in when diagnosing a bundle.
    sourcemap: process.env.SIDEX_BUILD_SOURCEMAP === '1',
    reportCompressedSize: false,
    cssCodeSplit: true,
    chunkSizeWarningLimit: 5000,
    rollupOptions: {
      input: {
        index: path.resolve(__dirname, 'index.html'),
        teamHost: path.resolve(__dirname, 'team-host.html'),
        textMateWorker: path.resolve(__dirname, 'src/vs/workbench/services/textMate/browser/backgroundTokenization/worker/textMateTokenizationWorker.workerMain.ts'),
        editorWorker: path.resolve(__dirname, 'src/vs/editor/common/services/editorWebWorkerMain.ts'),
        extensionHostWorker: path.resolve(__dirname, 'src/vs/workbench/api/worker/extensionHostWorkerMain.ts'),
        // Force the NLS runtime (localize/localize2) into its own chunk so it
        // loads first and has its global translation tables in place before any
        // module evaluates `localize()` at top-level module scope.
        nls: path.resolve(__dirname, 'src/vs/nls.ts'),
        outputLinkComputerMain: path.resolve(__dirname, 'src/vs/workbench/contrib/output/common/outputLinkComputerMain.ts'),
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name === 'editorWorker') {
            return 'assets/editorWorker.js';
          }
          if (chunkInfo.name === 'textMateWorker') {
            return 'assets/textMateWorker.js';
          }
          if (chunkInfo.name === 'extensionHostWorker') {
            return 'assets/extensionHostWorker.js';
          }
          if (chunkInfo.name === 'nls') {
            return 'assets/nls.js';
          }
          if (chunkInfo.name === 'outputLinkComputerMain') {
            return 'assets/outputLinkComputerMain.js';
          }
          return 'assets/[name]-[hash].js';
        },
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: (assetInfo) => {
          if ((assetInfo.name ?? '').endsWith('.ts')) {
            const base = (assetInfo.name ?? 'asset').slice(0, -3);
            return `assets/${base}-[hash].js`;
          }
          return 'assets/[name]-[hash][extname]';
        },
        // Keep the editor and worker graphs out of the bootstrap. Group only
        // static dependencies; following dynamic imports here would pull in
        // TypeScript (Vue/JSX), xterm and every optional tool on every launch.
        onlyExplicitManualChunks: true,
        manualChunks: startupChunks(),
      },
    },
  },
  optimizeDeps: {
    include: ['vscode-textmate', 'vscode-oniguruma'],
    exclude: ['@tauri-apps/api'],
  },
  worker: {
    format: 'es',
    plugins: () => [],
    // Vite supplies worker inputs. Fixed desktop entries live in build.rollupOptions above.
    rollupOptions: {
      output: {
        entryFileNames: 'assets/outputLinkComputerMain.js',
        chunkFileNames: 'workers/[name]-[hash].js',
      },
    },
  },
});

