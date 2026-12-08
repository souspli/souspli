# Building from source

Requirements: Node 22, [pnpm](https://pnpm.io), and a C++ toolchain (one native
module, `better-sqlite3`, is compiled at install).

```bash
git clone https://github.com/souspli/souspli.git
cd souspli
pnpm install
pnpm dev            # launch Souspli with hot reload
```

| Command | Does |
|---|---|
| `pnpm dev` | Launch the app with HMR (electron-vite dev server). |
| `pnpm build` | Compile main / preload / renderer into `out/`. |
| `pnpm start` | Launch the built app from `out/`. |
| `pnpm dev:cage` | Launch the bare container harness: one benign letter in a cage, no client. |
| `pnpm typecheck` | Both TypeScript projects. |
| `pnpm test:unit` | Fast pure-logic tests (Vitest). |
| `pnpm test:cage` | Build, then the full Playwright run: escape battery + client specs. |
| `pnpm world …` | The [30-account world](world.md). |
| `pnpm gen:vectors` | Regenerate [conformance vectors](../protocol/conformance.md). |
| `pnpm welcome:forum <file.thing>` | Bundle the welcome forum's roster (made by its keeper in the app) after checking it is a first-version public group. |
| `pnpm gen:welcome` | Regenerate the bundled welcome letter. Frozen: needs `FORCE=1`, and changes its hash. |
| `pnpm dist` | Installers for the current platform → `release/`. |

## Toolchain notes

- **Windows:** install the Visual Studio Build Tools (VC++ workload) *before*
  `pnpm install`:
  ```powershell
  winget install Microsoft.VisualStudio.2022.BuildTools --override "--quiet --wait --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
  ```
- **macOS:** Xcode Command Line Tools. **Linux:** `build-essential`, `python3`.
- Packaged installers ship the compiled module; end users need none of this.
- `better-sqlite3` must match Electron's ABI, not Node's. `postinstall` runs
  `pnpm rebuild:native`; run it by hand if you see a module-version error.
- Packing for an architecture other than your machine's: `better-sqlite3` is
  compiled for the target by electron-builder, and `scripts/after-pack.cjs`
  swaps `node-datachannel` (webtorrent's WebRTC library, a downloaded prebuilt
  binary) for the target's. The hook stops the build if either is still for
  the wrong architecture, and lists optional native speed-ups that are.
- The build emits CommonJS for the main and preload scripts on purpose (see
  `electron.vite.config.ts`).

## Linux: the OS sandbox on dev machines and CI

On a normal Linux desktop Chromium's sandbox initialises by itself. In a locked-down
container (unprivileged user namespaces disabled by AppArmor, setuid helper not
root-owned) Electron aborts on launch. Either enable it once:

```bash
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
# or make the setuid helper root-owned:
# sudo chown root:root node_modules/electron/dist/chrome-sandbox
# sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
```

or, for a throwaway dev container, `pnpm dev:nosandbox`
(`ELECTRON_DISABLE_SANDBOX=1`, read by the binary before any JavaScript runs). That
turns the OS process sandbox **off** — a dev-only accommodation; every other layer
still applies. Headless: `ELECTRON_DISABLE_SANDBOX=1 xvfb-run -a pnpm start`.

What this does and does not affect is explained on the
[security page](../architecture/security.md).

## Packaging

`electron-builder` (`electron-builder.yml`) packages the app.

```bash
pnpm dist          # current platform → release/
pnpm dist:linux    # AppImage + deb
pnpm dist:mac      # dmg + zip   (must run on macOS)
pnpm dist:win      # nsis .exe   (best run on Windows)
pnpm pack:dir      # unpacked app, no installer — quick local check
```

### The proving files

The app makes passport proofs itself, and for that it reads 46 MB of files that are
not in this repository: zkPassport's circuits, part of the BN254 reference string,
and the certificate registries. They belong in `proving-assets/` and are packaged
beside the app. Their SHA-256 hashes are in the repository
(`src/shell/credential/proving-assets.json`) and the app checks each file against
them before use, so where the bytes come from needs no trust.

```bash
pnpm proving:check   # verify what is in proving-assets/
pnpm proving:fetch   # fetch what is missing, then verify
```

They are made by `zk/app-assets.sh` in the
[NFC ID tools](https://github.com/souspli/nfcid) and published as a release of that
repository, which is where `proving:fetch` gets them (`SOUSPLI_PROVING_ASSETS_URL`
names another address). Every `dist` script checks them first and stops if any is
missing or wrong, and CI fetches them before testing. Without them the app still
builds and runs, the proving tests skip themselves, and proving says it was built
without its files. When the circuits or the trust set change: run
`zk/app-assets.sh` again, publish the result as a new release, copy its
`manifest.json` (without `vkeys`) over `proving-assets.json`, and name the new
release in `scripts/proving-assets.mjs`.

Cross-platform builds happen in CI: pushing a `v*` tag runs
`.github/workflows/release.yml` on macOS, Windows and Linux runners and drafts a
GitHub Release with the installers attached.

```bash
git tag vX.Y.Z && git push origin vX.Y.Z
```

`appId` (`org.souspli.app`) is the update and signing identity. Do not change it.

## Releasing, signing and updates

Installed copies update from GitHub Releases through `electron-updater`
(`src/shell/update/`), and only with the user's consent. `electron-builder.yml`'s
`publish` block makes each build write the feed: `latest.yml`, `latest-mac.yml`,
`latest-linux.yml` and `.blockmap` files. A copy sees a release only once it is
**published**, never while it is a draft, so publishing is the go button.

**macOS** is signed and notarized in CI. The workflow's `release` environment holds
the secrets and must require your approval:

| Secret | What |
|---|---|
| `MAC_CSC_LINK` | Developer ID Application certificate, `.p12`, base64 |
| `MAC_CSC_KEY_PASSWORD` | its password |
| `APPLE_API_KEY_P8` | App Store Connect API key, the `.p8` file's contents |
| `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` | that key's ID and issuer ID |

**Windows** is signed on your own machine. The Certum certificate lives in
SimplySign's cloud HSM behind the one-time code from the SimplySign phone app, so it
cannot sit in CI. Signing must happen inside `electron-builder`: `latest.yml` holds
the installer's sha512, and signing it afterwards would make every installed copy
reject the update.

One-time setup of the signing machine (a Windows VM is fine): Git, Node 22, pnpm 11,
Visual Studio Build Tools with *Desktop development with C++* (better-sqlite3
compiles during packaging), the GitHub CLI, and SimplySign Desktop. Use it for
nothing else. Set `win.signtoolOptions.publisherName` in `electron-builder.yml` to
the certificate's subject CN: installed copies accept an update only when it is signed
by that name.

### Cutting a release

1. Bump `version` in `package.json` (plain `x.y.z`: a prerelease tag like `-alpha.1`
   would switch those users onto prereleases), merge, then
   `git tag vX.Y.Z && git push origin vX.Y.Z`.
2. Approve the `release` environment. CI signs and notarizes macOS (arm64 and x64;
   notarizing arm64 can take hours), builds Linux, and drafts a Release with the
   installers and feed files. Its Windows build is an unsigned check and is not
   attached.
3. On the signing machine, in a fresh clone at the tag after
   `pnpm install --frozen-lockfile`: log in to SimplySign Desktop, set
   `$env:SOUSPLI_WIN_CERT_SHA1` to the certificate's thumbprint, and run
   `pnpm dist:win:signed`. It refuses to build without a publisher name and
   thumbprint, verifies the signature and timestamp, and prints the
   `gh release upload` command for the installer, its blockmap and `latest.yml`.
4. Download the draft's installers and smoke-test them on each OS.
5. Publish. For a staged rollout, add `stagingPercentage: 10` (say) to the `latest*.yml`
   files first and raise it later.

To pull a bad release, unpublish it and ship a higher version. Installed copies
never downgrade.

### Certificate calendar

- **Certum** (Windows): one year. Renew about a month early and keep the same subject
  CN. If the CN has to change, first ship a release whose `publisherName` lists both
  names, or installed copies will reject the next update. Signatures are timestamped,
  so installers already out keep verifying after the certificate expires.
- **Apple Developer Program**: yearly membership. If it lapses, builds already
  notarized keep working, but new ones cannot be notarized.

## Command line

`src/shell/cli.ts` reads the arguments, for both entry points:

- **`main.ts`**, at the very top (Linux, macOS, and `souspli.exe` run directly). A
  command prints and exits *before* the single-instance lock, so it never wakes a
  running window. `--profile <name>` moves `userData` to the profile's folder before
  the lock is taken; the lock is keyed on that folder, so profiles run side by side
  while a second launch of the same one still just brings its window forward.
- **`cli-entry.ts`**, built to `out/main/shell/cli.js` and run by
  `build/win/souspli.cmd` under `ELECTRON_RUN_AS_NODE`, which is how output reaches a
  Windows console. With no command it exits 100 and the wrapper starts the app with
  the same arguments, so there is one parser for every platform.

Commands read public keys from `identity.pub.json`, which the keyring writes beside
`identity.key.enc`; they never touch the keychain. An identity made before that file
existed gets one the next time its profile is opened. Flags the parser does not know
are ignored rather than refused: Chromium switches, an AppImage's `--no-sandbox`, a
test harness's `--inspect` and macOS's `-psn_…` all arrive in argv.

## Environment variables

| Variable | Effect |
|---|---|
| `SHELL_USER_DATA_DIR` | Use this directory as the whole profile. For people, `--profile` does this. |
| `SHELL_PROFILES_DIR` | Where `--profile` keeps profiles (default: `profiles` in the app's data folder). Tests point it at a temp dir. |
| `SHELL_ALLOW_MULTI=1` | Skip the single-instance lock. Not needed for profiles, which each have their own. |
| `SHELL_SCALE` | Force the device scale factor (Linux defaults to 2). |
| `SHELL_FORCE_SOFTWARE_KEYS=1` | Ignore the OS keychain. |
| `SHELL_TORRENT_OFFLINE=1` | No DHT, trackers or local discovery. |
| `SHELL_SUGGESTED_RELAY` | The relay the app suggests (default `wss://relay.souspli.org`). Tests point it at an in-process relay; a fork points it at its own. |
| `SHELL_WELCOME_FORUM_B64` | Stand-in for the bundled welcome-forum letter (base64; empty = none). |
| `SHELL_NO_WELCOME=1` | Do not offer the first-run welcome letter (tests and scripted launches). |
| `SHELL_NO_UPDATE_PROMPT=1` | Do not ask about update checks on first launch; checks stay off (tests). |
| `SHELL_NO_JOIN_PROMPT=1` | Do not offer the community forum's join card on first launch (tests). |
| `SHELL_UPDATE_FEED` | Check this URL (an electron-updater generic feed) instead of GitHub Releases; also lets an unpackaged build check. |
| `SHELL_UPDATE_FIRST_CHECK_MS` | Delay before the first background check once checks are on (default 30 s). |
| `SHELL_PROVING_DIR` | Where the proving files are (default: `proving-assets/` unpackaged, the app's resources when packaged). |
| `SHELL_PROVING_TEST_REGISTRY` | TEST-ONLY: a file holding one more certificate registry the prover may use (a made-up state's). |
| `SHELL_ENS_RPC` | Ethereum RPC endpoint for ENS (requires `viem`, which is not a dependency). |

The `SHELL_` prefix is the code's name for the client; see the
[glossary](../../glossary.md).
