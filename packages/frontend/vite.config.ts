//-----------------------------------------------------------------------
// <copyright company="Microsoft Corporation">
//        Copyright (c) Microsoft Corporation.  All rights reserved.
//        Licensed under the MIT license. See LICENSE file in the project root for full license information.
// </copyright>
//-----------------------------------------------------------------------

import react from '@vitejs/plugin-react-swc';
import { rayfinLocalDev } from '@microsoft/rayfin-local-dev/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type PluginOption } from 'vite';
import license from 'rollup-plugin-license';

import { resolve } from 'path';
import { readFileSync } from 'fs';
import { createRequire } from 'module';

const projectRoot = process.env.PROJECT_ROOT || import.meta.dirname;

// Fonts are CSS and font files, and rollup-plugin-license lists only the modules that render JavaScript, so it never sees them. The Open Font License asks for its text to go with the
// fonts, so the notices add every @fontsource package that the app depends on (a font package that ships no LICENSE fails the build).
function fontDependencies() {
  const manifest = resolve(projectRoot, 'package.json');
  const { dependencies = {} } = JSON.parse(readFileSync(manifest, 'utf8'));
  const fromApp = createRequire(manifest);
  return Object.keys(dependencies)
    .filter((name) => name.startsWith('@fontsource/'))
    .map((name) => {
      const pkg = JSON.parse(readFileSync(fromApp.resolve(`${name}/package.json`), 'utf8'));
      return { name, version: pkg.version, license: pkg.license, author: pkg.author, noticeText: '', licenseText: readFileSync(fromApp.resolve(`${name}/LICENSE`), 'utf8') };
    });
}

// Dev-only middleware: makes the local Vite server compatible with browsers that
// enforce Local Network Access (LNA) checks when a public origin (the Fabric portal)
// embeds an iframe pointing at http://localhost. Sets the LNA opt-in response header
// on every response and short-circuits the corresponding preflight OPTIONS request.
// This is required for fetch/XHR subresources from the embedded app — top-level
// iframe navigations additionally require launching Chromium with the
// `--disable-features=...LocalNetworkAccessChecks` flag (a browser flag your test tooling must set).
const localNetworkAccessPlugin: PluginOption = {
  name: 'local-network-access-headers',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      if (
        req.method === 'OPTIONS' &&
        req.headers['access-control-request-private-network']
      ) {
        const origin = req.headers.origin || '*';
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
        res.setHeader(
          'Access-Control-Allow-Headers',
          req.headers['access-control-request-headers'] || '*'
        );
        res.statusCode = 204;
        res.end();
        return;
      }
      next();
    });
  },
};

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    rayfinLocalDev({ autoLogin: true }),
    localNetworkAccessPlugin,
  ],
  define: {
    // The short commit of the build, when the deployment gives it (APP_COMMIT): the UI shows it beside the version.
    // Empty means the commit that packages/shared/src/build-info.ts holds, which a downloaded archive carries.
    __APP_COMMIT__: JSON.stringify(process.env.APP_COMMIT ?? ''),
  },
  resolve: {
    alias: {
      // Read the shared package from its source, so tests and the build never wait for its compiled output.
      '@rayfin-app/shared': resolve(projectRoot, '../shared/src/index.ts'),
      '@': resolve(projectRoot, 'src'),
    },
    // Capability packages are linked during monorepo development. Force their
    // React imports onto the app's instance so production builds cannot bundle
    // a second dispatcher and fail hooks at runtime.
    dedupe: ['react', 'react-dom'],
  },
  build: {
    commonjsOptions: {
      include: [/node_modules/],
    },
    rollupOptions: {
      plugins: [
        license({
          thirdParty: {
            multipleVersions: true,
            output: {
              file: resolve(projectRoot, 'dist', 'THIRD_PARTY_NOTICES.txt'),
              template(dependencies) {
                const listed = [...dependencies, ...fontDependencies()];
                if (listed.length === 0) {
                  return 'No third-party dependencies.';
                }
                return (
                  'This file was auto-generated at build time.\n\n' +
                  listed
                    .map((dep) => {
                      const lines = [
                        `${dep.name}@${dep.version}`,
                        `License: ${dep.license || 'UNKNOWN'}`,
                      ];
                      if (dep.author) {
                        lines.push(
                          `Author: ${typeof dep.author === 'string' ? dep.author : dep.author.text()}`
                        );
                      }
                      if (dep.noticeText) {
                        lines.push('', 'NOTICE:', dep.noticeText.trim());
                      }
                      if (dep.licenseText) {
                        lines.push('', dep.licenseText.trim());
                      }
                      return lines.join('\n');
                    })
                    .join('\n\n' + '='.repeat(60) + '\n\n')
                );
              },
            },
          },
        }),
      ],
    },
  },
});
