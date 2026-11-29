# @hyperbolictonic/hypagon-memory

Optional local memory for the Hypagon browser SDK: page history, bookmarks and a
script vault over LanceDB, with a deterministic local embedding provider.

```sh
npm install @hyperbolictonic/hypagon-memory
```

This package is native (`@lancedb/lancedb`), so it is a separate install from
the pure browser and research packages. The host passes the storage directory;
nothing here reads app settings.

## Pieces

- `chunkMarkdown` / `extractDomain` — page Markdown to overlapping, indexable
  chunks.
- `embedText` / `generateEmbedding` — the `hash-128` provider (pluggable).
- `scriptId` / `domainMatches` — stable script identity and host-boundary
  matching.
- `CortexConnection` — one LanceDB database with the history, bookmark and
  script tables.
- `CortexDB` — the three stores over one connection.

## Status

`0.1.0`, published on npm. Extracted from the Hypagon Gateway app; the app adapter passes
`dataPath('cortex')` and keeps the app-wide singleton.

The publishable build is `dist` + `.d.ts`; run `npm run build:sdk` from the repository root when
building from source.

For a complete host guide, including the storage directory rule and the embedding provider, see
[`docs/SDK.md`](../../docs/SDK.md).

## Scripts

```sh
npm run typecheck:memory
npm run test:sdk
```
