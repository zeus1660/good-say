# Upstream Tracking

This repository is the GoodSay Windows client.

## Repositories

- Windows main repository: `https://github.com/zeus1660/good-say.git`
- Upstream functional reference: `https://gitee.com/baobaoshinib/goodsay.git`
- Windows remote name: `origin`
- Upstream remote name: `upstream`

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

1. Fetch `upstream` before each W0-W5 phase.
2. Review commits after the last reviewed upstream commit.
3. Port shared product behavior to the Windows implementation.
4. Do not copy Mac-only runtime or platform code.
5. Run the relevant Windows verification tasks.
6. Record the reviewed commit and the ported behavior below.

## Alignment History

| Upstream commit | Windows phase | Result |
|---|---|---|
| `61a17e0fbd2e24a2552f8ce7b5226a007241b1d7` | W0 | Initial Windows source baseline |

## Mac-Only Removal Manifest

Pending W0-T5 review.
