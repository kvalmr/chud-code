# Importing upstream improvements

Chud Code derives from OpenCode at `ebb8e752bbd471383cacfaba3c6f9a8ed9e2bb39` (v2.4.4). This repository begins with an independent source snapshot; it does not contain upstream Git history.

Review upstream changes in a separate checkout of `https://github.com/anomalyco/opencode`. Record the upstream commit and license context in the imported change. Apply a focused patch or port the change manually, adapt it to the retained package boundaries, and run Chud's checks and relevant runtime/security regressions.

Do not merge unrelated production infrastructure or replace Chud branding, provider defaults, storage isolation, trust controls, permission policy, credential protections, or runtime profiles. Upstream compatibility is useful; upstream product architecture is not a design constraint. Keep source attribution in commit descriptions and preserve applicable notices.
