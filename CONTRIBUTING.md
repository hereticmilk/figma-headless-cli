# Contributing

## Run from a source checkout

In the package directory that contains `package.json`:

```sh
npm ci
npm ci --prefix figdiff --ignore-scripts
export PATH="$PWD/bin:$PATH"
figma-headless-cli help
```

This adds the CLI and the MCP server to the current shell. Keep the checkout in place while you use them.

## Checks

- `npm run check` runs all checks without a browser: types, lint, format, the contract, and the tests.
- `npm run release:check` also runs the browser tests and the package test. It needs Google Chrome and the network for `npm i`.

## The API contract

The contract of the core operations is `spec/main.tsp`. `npm run spec` compiles it to `spec/openapi.yaml`, and writes `src/optable.gen.ts` and the Commands table of `README.md` from it. `npm run spec:check` fails when one of them is not current. Give each operation a `@summary`: it is the text of the Commands table.

## Source export

For a source export, set `FIGMA_PUBLIC_TERMS_FILE` to the path of a JSON file outside the package. The file must contain a nonempty array of private terms without surrounding whitespace. Run `npm run release:check` on the source export before publication.
