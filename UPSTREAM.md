# Upstream Tracking

This repository is the GoodSay Windows client.

## Repositories

- Windows main repository: `https://github.com/zeus1660/good-say.git`
- Upstream functional reference: `https://gitee.com/baobaoshinib/goodsay.git`
- Windows remote name: `origin`
- Existing local remote name: `upstream` (not used for synchronization)

## Current Baseline

- Upstream source baseline: `61a17e0fbd2e24a2552f8ce7b5226a007241b1d7`
- Windows setup commit: `61a13f5`
- Last reviewed upstream commit: `61a17e0fbd2e24a2552f8ce7b5226a007241b1d7`

## Shared Contracts

Windows changes must preserve these shared contracts:

- Server API and protocol
- Updater public key `ECE7BEDA19FDDAB8`
- Subtitle protocol fields
- User-data format

Submit a proposed contract change to the project owner before implementation.

## Alignment Process

1. Before each W0-W5 phase, inspect Gitee commits and diffs directly on the Gitee website, starting after the last reviewed upstream commit. Do not fetch, pull, clone, or merge upstream code into this repository.
2. List changed shared product behavior and record the upstream commit ID.
3. Implement selected behavior independently in the Windows repository; leave Mac-only runtime and platform code on Gitee.
4. Verify each selected behavior on Windows and record its result below.
5. Submit proposed changes to shared contracts to the project owner before implementation.

## Alignment History

| Upstream commit | Windows phase | Result |
|---|---|---|
| `61a17e0fbd2e24a2552f8ce7b5226a007241b1d7` | W0 | Initial Windows source baseline |

## Mac-Only Removal Manifest

The approved final removal list (38 whole files and the Mac-only branches in shared files) is in [build-tools/windows-mac-removal.md](build-tools/windows-mac-removal.md). The manifest also identifies the shared voice, session, subtitle, and PCM code that remains.

Windows cleanup commit: `4bb53f9` (local only; not pushed).

W0-T5 Windows verification: CPU and Vulkan check/release, NSIS bundle, installed-app startup, runtime DLL loading, and data-preserving uninstall. Reports: `build-reports/2026-11-05T04-37-00-247Z-win32-check/`, `2026-11-05T04-38-43-069Z-win32-release/`, `2026-11-05T04-42-31-278Z-win32-check/`, `2026-11-05T04-43-01-194Z-win32-release/`, `2026-11-05T04-46-03-201Z-win32-bundle/`, and `build-reports/manual/W0-T5/`. These pre-commit build reports identify the previous commit and a dirty working tree; they are not a clean-commit build.

Clean-tree verification on Windows commit `1f54b58` (which includes W0-T5): CPU check/release (`build-reports/2026-11-05T05-08-28-390Z-win32-check/`, `2026-11-05T05-09-01-960Z-win32-release/`), default Vulkan check/release (`2026-11-05T05-12-06-637Z-win32-check/`, `2026-11-05T05-12-35-016Z-win32-release/`), and NSIS bundle (`2026-11-05T05-15-33-325Z-win32-bundle/`). All five reports have `result: passed` and `source.worktree_clean: true`.
