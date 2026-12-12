[简体中文](../../zh-CN/engineering/publication.md) · [Documentation](../index.md) · [Releases](releases.md)

# Publication review

Record the release tag, destinations, reviewer, evidence and open decisions for each channel. Keep contracts, credentials and personal information outside the public repository.

## Public source

- Verify the right to publish each contribution, imported asset, screenshot and sample. Check employer and contractor agreements. Review public branch and tag history, large files, ignored build inputs and attached release archives for confidential data.
- CI runs `bash scripts/scan-release-history.sh` on Linux x64 with full history reachable from HEAD. Inspect other refs separately before publishing them. The first commit cannot contain its own hash. The scan resolves each reviewed `# root-blob` entry in `.gitleaksignore` only for that commit and only if the file matches its recorded Git blob. For subsequent false positives, record the exact commit, path, rule and line fingerprint. Revoke exposed credentials immediately and coordinate remediation with maintainers.
- Preserve [Apache-2.0](../../../LICENSE), the [driver MIT license](../../../native/computer/LICENSE.md), [third-party notices](../../../THIRD_PARTY_NOTICES.md) and [brand policy](../../../TRADEMARKS.md). Check the Ramulus name and logo in each target market for the actual software and services offered.
- Keep Agent icons intact during attribution work. Record the asset source and applicable brand terms for the integration picker, website, screenshots and store listing separately. Identify compatible services accurately and avoid suggesting endorsement. See [OpenAI’s usage guidelines](https://openai.com/brand/) for one example.
- [Anthropic’s product integration terms](https://code.claude.com/docs/en/legal-and-compliance) allow an accurate plain-text statement that a product runs Claude Code. They require written permission for other uses of Anthropic names or logos. The [inventory](../../../scripts/integration-icons.tsv) matches the two Claude SVGs to Lobe Icons. That comparison provides no evidence of Anthropic approval. Under the [trademark guidelines](https://www.anthropic.com/legal/trademark-guidelines), obtain approval for the specific materials in advance and check the unaltered artwork supplied by Anthropic, sizing, spacing and background. Record the approval reference, covered placements, date and any restrictions privately. If the permission does not cover a placement, hold that use for review.

## Independent builds

Internal use, testing and contribution forks can keep the original brand. A commercial product or hosted service under your own brand needs no separate code license. See the [brand policy](../../../TRADEMARKS.md).

- For public distribution, check the product name, icons, signing identity and update source in `apps/desktop/electron-builder.yml`. Inspect `design/assets/brand/`, `packages/workbench-ui/src/assets/brand/`, both Web and Mobile `public/` directories, iOS AppIcon and Android launcher resources.
- Use your own application IDs, app group, entitlements, links, push configuration and signing keys. Verify the installed product, updater, browser manifest, store listing and hosted domain identify your distribution. Preserve references needed for compatibility and attribution.
- Include applicable licenses and notices. Mark modified Apache-licensed files prominently and preserve relevant attribution, including applicable NOTICE content. Keep the upstream license for third-party components. Check the terms of each external Agent separately before bundling or providing managed access.

## Downloads and stores

- Run `pnpm check:licenses` and `pnpm computer:check-licenses`. Follow the [release guide](releases.md) to inspect shipped notices and corresponding source. Review third-party executables, native SDKs, browser assets and model downloads against the exact versions distributed. Preserve supporting records for each target.
- Compare store declarations with permissions, privacy manifests, export classification, bundled SDKs and actual network traffic. Exercise disclosure, consent, refusal and account deletion on the submitted build. Check [Apple review guidelines](https://developer.apple.com/app-store/review/guidelines/) and [Google Play deletion requirements](https://support.google.com/googleplay/android-developer/answer/13327111) for the release channel.

## Website, Cloud and paid features

- Confirm the operator’s legal identity, contact details and markets. Reconcile each localized privacy notice and service agreement with production data flows, processing purposes, applicable legal bases, recipients, transfers, retention and backup deletion. Verify the contact mailbox, waitlist withdrawal and deletion across all configured destinations.
- Check each Agent’s current terms for local use, hosting and resale. Keep sign-in in the original runtime. For [Claude Code](https://code.claude.com/docs/en/legal-and-compliance), keep subscription credentials with the user and check the approved authentication route for commercial integrations.
- Before taking payment, confirm the seller, plan limits, taxes, renewal, cancellation, refunds and store billing rules for each market. Test purchase, withdrawal and entitlement changes in a sandbox. Keep checkout disabled until those decisions are reflected in the service and its terms.
