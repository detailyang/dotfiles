# Attribution

This extension is a fork of [huggingface/oppi](https://github.com/huggingface/oppi),
revision `75244224628a5881d79fd652ff1b0133a7308c80` (version 0.1.0, 2026-12-28).

The original implementation is Copyright (c) Hugging Face and the oppi authors, and is
provided under the Apache License 2.0 reproduced in [LICENSE](LICENSE).

Local changes split the single upstream file (`extension/oppi.ts`) into this repository's
extension layout: `index.ts` registers the tools and the prompt hook, `tools.ts` holds the
four definitions, and `settings.ts`, `output.ts`, `arguments.ts`, `shell.ts`, and
`prompt.ts` hold the parts upstream keeps inline. The prompt is opt-in through
`OPPI_PROMPT`, tool definitions are rebuilt per working directory, the output window is
bounded on disk and counts every line of the output file, and the upstream launch wrapper,
lockfile, and Harbour integration are not vendored. Tests are reauthored under
`tests/oppi-*.test.ts` with `node:test` instead of upstream's Python and `node --test`
scripts.
