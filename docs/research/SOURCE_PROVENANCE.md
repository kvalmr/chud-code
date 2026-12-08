# Source provenance and architectural inspiration

Chud Code derives from [OpenCode](https://github.com/anomalyco/opencode) at `ebb8e752bbd471383cacfaba3c6f9a8ed9e2bb39` (v2.4.4, MIT). This repository's history begins with a new root commit. Original copyrights, applicable licenses and contributor attribution remain in [NOTICE](../../NOTICE), [LICENSE](../../LICENSE) and [CONTRIBUTORS.md](../../CONTRIBUTORS.md).

Chud Runtime adds profile-based context handling against the inherited OpenCode APIs. Its implementation adapted architectural ideas from the following inspected revisions; no code, prompts, assets or dependencies from Pi or DeepSeek Harness were incorporated.

| Reference | Revision | Ideas adapted |
| --- | --- | --- |
| [Pi](https://github.com/earendil-works/pi) | `203feefb97725c489576acdab3669b173778442d` | Small default tool set, deferred tool discovery, pure context transforms |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | `841f76d3c51966375ebed9b25512ebce4ac02079` | Named profiles, event-based measurement, typed lifecycle phases |
| OpenCode | `ebb8e752bbd471383cacfaba3c6f9a8ed9e2bb39` | Existing permission/model policies and image elision patterns |

Chud uses exact-name tool activation derived from the transcript, all-or-nothing context transforms with Classic fallback, and marked elision of large non-error tool results. These choices preserve the existing agent runtime and permission checks. See [runtime profiles](../architecture/RUNTIME_PROFILES.md).

Chud Runtime adds observability attributes for profiles, payload estimates and tool counts through the existing opt-in OTLP exporter. It does not incorporate the session-log upload modules of other harnesses. Inference requests still send their configured context to the selected provider; see [the threat model](../security/THREAT_MODEL.md).

Artwork provenance is separate from source-code licensing and is disclosed in [NOTICE](../../NOTICE).
