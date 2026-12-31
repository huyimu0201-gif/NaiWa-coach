import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const backendPort = process.env.NAIWA_COACH_PORT || process.env.CRAM_COACH_PORT || '8765';
const backendTarget = `http://127.0.0.1:${backendPort}`;

// Group small icons that are shared across lazy routes. Keep desktop-only
// icons out of the pocket shell, and keep editor-only tools off both entries.
const pocketIcons = new Set([
  'arrow-left', 'arrow-right', 'book-open', 'check', 'chevron-down', 'circle-check', 'clock-3',
  'copy', 'download', 'ellipsis', 'eye', 'file-text', 'layers', 'monitor', 'network',
  'shield-alert', 'shield-check', 'smartphone', 'undo-2', 'x',
]);
const deskIcons = new Set([
  'archive', 'arrow-up', 'arrow-up-right', 'brain', 'calendar-days', 'chevron-right', 'circle-help',
  'clipboard-check', 'clipboard-plus', 'flag', 'folder-plus', 'library-big', 'list-ordered',
  'loader-circle', 'lock', 'maximize-2', 'minimize-2', 'play', 'search', 'settings-2',
  'sliders-horizontal', 'sparkles', 'square', 'target', 'zap',
]);

export default defineConfig({
  base: '/',
  // Keep each distinct dependency notice once per chunk, including offline assets.
  esbuild: { legalComments: 'eof' },
  plugins: [react(), tailwindcss(), {
    name: 'naiwa-coach-offline-shell',
    apply: 'build',
    writeBundle({ dir }, bundle) {
      // Precache exactly the pocket entry, its static dependencies and offline
      // math renderer. Desktop-only tools (notably Konva) stay on demand.
      const pocket = new Set<string>();
      function include(name: string) {
        if (pocket.has(name)) return;
        pocket.add(name);
        const chunk = bundle[name];
        if (chunk?.type === 'chunk') {
          chunk.imports.forEach(include);
          chunk.viteMetadata?.importedCss.forEach(file => pocket.add(file));
        }
      }
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === 'chunk' && (chunk.isEntry || ['MobilePocketShell', 'katex'].includes(chunk.name))) {
          include(chunk.fileName);
        }
      }
      if (![...pocket].some(file => file.includes('MobilePocketShell')) ||
        [...pocket].some(file => /konva|canvas|DesktopWorkspace|Occlusion|Scratchpad/i.test(file))) {
        throw new Error('Invalid pocket shell dependency graph');
      }
      const files = [...pocket].sort().map(name => '/' + name);
      const mathFiles = ['vendor/katex/katex.min.css', ...readdirSync(path.join(dir!, 'vendor/katex/fonts'))
        .filter(name => name.endsWith('.woff2')).sort().map(name => 'vendor/katex/fonts/' + name)];
      files.push(...mathFiles.map(name => '/' + name));
      const worker = path.join(dir!, 'sw.js');
      const source = readFileSync(worker, 'utf8').replace('/* chunks */', JSON.stringify(files).slice(1, -1));
      const version = createHash('sha256').update(source);
      // Hashed chunk names are already in source. Fingerprint the contents
      // of every unversioned asset served by the pocket shell as well.
      for (const name of ['index.html', 'manifest.webmanifest', 'theme.js', 'favicon.ico',
        'assets/app-icon.png', 'assets/app-icon-192.png', 'assets/mascot-welcome.webp', ...mathFiles]) {
        version.update(readFileSync(path.join(dir!, name)));
      }
      writeFileSync(worker, source.replace('SHELL_VERSION', version.digest('hex').slice(0, 16)));
    },
  }],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: backendTarget,
        changeOrigin: true,
        headers: {
          Origin: backendTarget,
        },
      },
      '/events': {
        target: backendTarget,
        changeOrigin: true,
        headers: {
          Origin: backendTarget,
        },
      },
      '/export': {
        target: backendTarget,
        changeOrigin: true,
        headers: {
          Origin: backendTarget,
        },
      },
      '/upload': {
        target: backendTarget,
        changeOrigin: true,
        headers: {
          Origin: backendTarget,
        },
      },
      '/media': {
        target: backendTarget,
        changeOrigin: true,
        headers: {
          Origin: backendTarget,
        },
      },
      '/restore': {
        target: backendTarget,
        changeOrigin: true,
        headers: {
          Origin: backendTarget,
        },
      },
    },
  },
  build: {
    outDir: path.resolve(__dirname, '../cram_coach/static'),
    emptyOutDir: true,
    assetsInlineLimit: 0,
    sourcemap: false,
    rollupOptions: {
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash].[ext]',
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          const pkg = id.split('/node_modules/').pop();
          if (!pkg || pkg === id) return;
          if (/^(react|react-dom|scheduler)\//.test(pkg)) return 'react-vendor';
          if (pkg.startsWith('lucide-react/')) {
            const icon = path.basename(pkg, '.js');
            if (pocketIcons.has(icon)) return 'icons-pocket';
            if (deskIcons.has(icon)) return 'icons-desk';
          }
          if (pkg.startsWith('konva/')) return 'konva';
          if (/^(react-konva|react-reconciler|its-fine)\//.test(pkg)) return 'react-konva';
          if (pkg.startsWith('@floating-ui/')) return 'floating-ui';
          if (/^(motion|motion-dom|motion-utils|framer-motion)\//.test(pkg)) return 'motion';
          if (/^(@xyflow|d3-[^/]+|zustand)\//.test(pkg)) return 'flow';
          if (pkg.startsWith('katex/')) return 'katex';
          if (pkg.startsWith('@tanstack/')) return 'table';
          if (pkg.startsWith('@dnd-kit/')) return 'dnd';
          if (/^(cmdk|@radix-ui)\//.test(pkg)) return 'cmdk';
        },
      },
    },
  },
});
