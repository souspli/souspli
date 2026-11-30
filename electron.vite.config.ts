import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

// electron-vite splits the build into main, preload, and renderer bundles.
//
// This repo now builds TWO apps from shared modules:
//   out/main/index.js         — the cage test harness (the escape suite runs it)
//   out/main/shell/main.js     — the shell (trusted client)
//   out/main/shell/admission-worker.js — the isolated structural-decode worker
//   out/main/shell/credential-worker.js — the isolated passport/proof checker
//   out/main/shell/prove-worker.js — the isolated passport proof maker
//
// The format code lives in this repo (src/format) and is bundled as source.
// @noble/* and zod are BUNDLED (not externalized) so the CJS main can use these
// ESM packages without runtime interop issues. `electron` and the native
// `better-sqlite3` stay external.
const BUNDLED = ['@noble/curves', '@noble/hashes', '@noble/ciphers', 'zod', '@scure/bip39', '@scure/bip32', '@scure/base']
// `webtorrent` is an OPTIONAL, lazily-imported transport (magnet:); keep it
// external so the build never tries to bundle it when it is not installed.
// `electron-updater` loads lazily, on the first update check, from node_modules.
// `@aztec-foundation/bb.js` is the zero-knowledge proof verifier: megabytes of
// WebAssembly, loaded only by the credential worker and only for a letter that
// carries proofs.
//
// The prove worker adds two more. `@noir-lang/noir_js` (with acvm_js and
// noirc_abi, both WebAssembly) runs a circuit to get its witness: external,
// loaded from node_modules like bb.js. `@zkpassport/utils` builds the circuit
// inputs from a passport; it is a devDependency ON PURPOSE, so that it is
// bundled into the worker, tree-shaken, and its large dependency tree (date
// and country tables in every language) does not ship in node_modules.
const EXTERNAL = ['electron', 'better-sqlite3', 'webtorrent', 'electron-updater', '@aztec-foundation/bb.js', '@noir-lang/noir_js']

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: BUNDLED })],
    build: {
      outDir: 'out/main',
      rollupOptions: {
        external: EXTERNAL,
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          'shell/main': resolve(__dirname, 'src/shell/main.ts'),
          'shell/admission-worker': resolve(__dirname, 'src/shell/admission/worker.ts'),
          // The isolated passport/proof checker (credential/worker.ts).
          'shell/credential-worker': resolve(__dirname, 'src/shell/credential/worker.ts'),
          // The isolated passport proof maker (credential/prove-worker.ts).
          'shell/prove-worker': resolve(__dirname, 'src/shell/credential/prove-worker.ts'),
          // The command line without the app, for souspli.cmd (cli-entry.ts).
          'shell/cli': resolve(__dirname, 'src/shell/cli-entry.ts')
        },
        // CommonJS output. Electron loads a CJS main reliably.
        output: { format: 'cjs', entryFileNames: '[name].js' }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin({ include: ['electron'] })],
    build: {
      outDir: 'out/preload',
      rollupOptions: {
        external: ['electron'],
        // The cage preload (index) is the untrusted thing's surface; the shell
        // chrome preload is the TRUSTED chrome↔main bridge — distinct files.
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          'shell/chrome': resolve(__dirname, 'src/shell/chrome/preload.ts')
        },
        output: { format: 'cjs', entryFileNames: '[name].js' }
      }
    }
  },
  renderer: {
    // root is `src` so both the cage chrome (renderer/) and the shell chrome
    // (shell/chrome/) are under it. Emitted paths preserve the structure:
    //   out/renderer/renderer/index.html      (cage chrome)
    //   out/renderer/shell/chrome/index.html  (shell chrome)
    root: resolve(__dirname, 'src'),
    build: {
      outDir: 'out/renderer',
      rollupOptions: {
        input: {
          cage: resolve(__dirname, 'src/renderer/index.html'),
          shell: resolve(__dirname, 'src/shell/chrome/index.html')
        }
      }
    }
  }
})
