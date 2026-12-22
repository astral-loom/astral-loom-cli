/**
 * Version metadata for the `--json` output contracts documented in
 * `docs/JSON_OUTPUT.md`. Schema files live in `schemas/` and are validated
 * against live command output by `src/__tests__/json-schemas.test.ts`.
 */
export const JSON_SCHEMA_DRAFT = 'https://json-schema.org/draft/2020-12/schema';

/** Version of the schema set. Bumped on any breaking or additive schema change. */
export const JSON_SCHEMA_VERSION = '1.1.0';

/** Stability contract version documented in docs/JSON_OUTPUT.md. */
export const JSON_OUTPUT_CONTRACT_VERSION = '1.0';

export const JSON_OUTPUT_SCHEMA_NAMES = [
  'account-generate',
  'xdr-decode',
  'soroban-invoke',
  'balance',
  'submit',
] as const;

export type JsonOutputSchemaName = (typeof JSON_OUTPUT_SCHEMA_NAMES)[number];

export interface JsonOutputSchemaMetadata {
  readonly file: string;
  readonly id: string;
  readonly version: string;
  readonly stability: 'stable';
}

export const JSON_OUTPUT_SCHEMA_METADATA: Readonly<
  Record<JsonOutputSchemaName, JsonOutputSchemaMetadata>
> = {
  'account-generate': {
    file: 'schemas/account-generate.schema.json',
    id: 'https://astral-loom.dev/schemas/account-generate.schema.json',
    version: '1.1.0',
    stability: 'stable',
  },
  'xdr-decode': {
    file: 'schemas/xdr-decode.schema.json',
    id: 'https://astral-loom.dev/schemas/xdr-decode.schema.json',
    version: '1.1.0',
    stability: 'stable',
  },
  'soroban-invoke': {
    file: 'schemas/soroban-invoke.schema.json',
    id: 'https://astral-loom.dev/schemas/soroban-invoke.schema.json',
    version: '1.1.0',
    stability: 'stable',
  },
  balance: {
    file: 'schemas/balance.schema.json',
    id: 'https://astral-loom.dev/schemas/balance.schema.json',
    version: '1.1.0',
    stability: 'stable',
  },
  submit: {
    file: 'schemas/submit.schema.json',
    id: 'https://astral-loom.dev/schemas/submit.schema.json',
    version: '1.1.0',
    stability: 'stable',
  },
};
