# Passion contract v1 schemas (test fixtures)

`manifest.v1.json`, `summary.v1.json` and `facts.v1.json` are copied from Passion contract v1
(`server/contract/schema/*.v1.json` in the Passion repo), unchanged. Byline's contract tests
(`test/passion-contract.test.js`) validate every `/passion/v1/*` response against them.

`validate.js` is a JavaScript port of Passion's dependency-free validator. It supports exactly the
keywords these schemas use: type, required, properties, items, enum, pattern, const,
additionalProperties, minimum.

When Passion ships a new contract version, copy the new files in; never edit these by hand.
