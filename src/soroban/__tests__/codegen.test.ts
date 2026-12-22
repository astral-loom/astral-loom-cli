import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { xdr } from '@stellar/stellar-sdk';
import { generateBindings, mapScSpecType, sanitizeIdentifier, typeDescriptor } from '../codegen.js';

const addr = xdr.ScSpecTypeDef.scSpecTypeAddress();
const i128 = xdr.ScSpecTypeDef.scSpecTypeI128();
const u32 = xdr.ScSpecTypeDef.scSpecTypeU32();
const i32 = xdr.ScSpecTypeDef.scSpecTypeI32();
const u64 = xdr.ScSpecTypeDef.scSpecTypeU64();
const i64 = xdr.ScSpecTypeDef.scSpecTypeI64();
const u128 = xdr.ScSpecTypeDef.scSpecTypeU128();
const u256 = xdr.ScSpecTypeDef.scSpecTypeU256();
const i256 = xdr.ScSpecTypeDef.scSpecTypeI256();
const boolType = xdr.ScSpecTypeDef.scSpecTypeBool();
const voidType = xdr.ScSpecTypeDef.scSpecTypeVoid();
const stringType = xdr.ScSpecTypeDef.scSpecTypeString();
const symbolType = xdr.ScSpecTypeDef.scSpecTypeSymbol();
const bytesType = xdr.ScSpecTypeDef.scSpecTypeBytes();
const bytesNType = xdr.ScSpecTypeDef.scSpecTypeBytesN(new xdr.ScSpecTypeBytesN({ n: 32 }));
const muxed = xdr.ScSpecTypeDef.scSpecTypeMuxedAddress();
const timepoint = xdr.ScSpecTypeDef.scSpecTypeTimepoint();
const duration = xdr.ScSpecTypeDef.scSpecTypeDuration();
const valType = xdr.ScSpecTypeDef.scSpecTypeVal();
const errorType = xdr.ScSpecTypeDef.scSpecTypeError();

const optionOf = (valueType: xdr.ScSpecTypeDef) =>
  xdr.ScSpecTypeDef.scSpecTypeOption(new xdr.ScSpecTypeOption({ valueType }));
const vecOf = (elementType: xdr.ScSpecTypeDef) =>
  xdr.ScSpecTypeDef.scSpecTypeVec(new xdr.ScSpecTypeVec({ elementType }));
const mapOf = (keyType: xdr.ScSpecTypeDef, valueType: xdr.ScSpecTypeDef) =>
  xdr.ScSpecTypeDef.scSpecTypeMap(new xdr.ScSpecTypeMap({ keyType, valueType }));
const udtOf = (name: string) => xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name }));

const swapParamsEntry = xdr.ScSpecEntry.scSpecEntryUdtStructV0(
  new xdr.ScSpecUdtStructV0({
    doc: 'Swap parameters',
    lib: '',
    name: 'SwapParams',
    fields: [
      new xdr.ScSpecUdtStructFieldV0({ doc: '', name: 'amount', type: i128 }),
      new xdr.ScSpecUdtStructFieldV0({
        doc: '',
        name: 'path',
        type: vecOf(addr),
      }),
    ],
  }),
);

const statusEntry = xdr.ScSpecEntry.scSpecEntryUdtEnumV0(
  new xdr.ScSpecUdtEnumV0({
    doc: '',
    lib: '',
    name: 'Status',
    cases: [
      new xdr.ScSpecUdtEnumCaseV0({ doc: '', name: 'Active', value: 0 }),
      new xdr.ScSpecUdtEnumCaseV0({ doc: '', name: 'Paused', value: 1 }),
    ],
  }),
);

const errorEntry = xdr.ScSpecEntry.scSpecEntryUdtErrorEnumV0(
  new xdr.ScSpecUdtErrorEnumV0({
    doc: '',
    lib: '',
    name: 'ContractError',
    cases: [
      new xdr.ScSpecUdtErrorEnumCaseV0({ doc: '', name: 'Unauthorized', value: 1 }),
      new xdr.ScSpecUdtErrorEnumCaseV0({ doc: '', name: 'InvalidAmount', value: 2 }),
    ],
  }),
);

const unionEntry = xdr.ScSpecEntry.scSpecEntryUdtUnionV0(
  new xdr.ScSpecUdtUnionV0({ doc: '', lib: '', name: 'Choice', cases: [] }),
);

const eventEntry = xdr.ScSpecEntry.scSpecEntryEventV0(
  new xdr.ScSpecEventV0({
    doc: '',
    lib: '',
    name: 'Swap',
    prefixTopics: [],
    params: [],
    dataFormat: xdr.ScSpecEventDataFormat.scSpecEventDataFormatSingleValue,
  }),
);

const swapEntry = xdr.ScSpecEntry.scSpecEntryFunctionV0(
  new xdr.ScSpecFunctionV0({
    doc: 'Swap tokens',
    name: 'swap',
    inputs: [
      new xdr.ScSpecFunctionInputV0({ doc: '', name: 'params', type: udtOf('SwapParams') }),
      new xdr.ScSpecFunctionInputV0({
        doc: '',
        name: 'options',
        type: optionOf(vecOf(udtOf('SwapParams'))),
      }),
      new xdr.ScSpecFunctionInputV0({
        doc: '',
        name: 'rates',
        type: mapOf(addr, i128),
      }),
      new xdr.ScSpecFunctionInputV0({
        doc: '',
        name: 'limits',
        type: mapOf(u32, optionOf(i128)),
      }),
      new xdr.ScSpecFunctionInputV0({
        doc: '',
        name: 'tag',
        type: xdr.ScSpecTypeDef.scSpecTypeTuple(
          new xdr.ScSpecTypeTuple({ valueTypes: [symbolType, bytesType] }),
        ),
      }),
      new xdr.ScSpecFunctionInputV0({ doc: '', name: 'flag', type: boolType }),
      new xdr.ScSpecFunctionInputV0({ doc: '', name: 'raw', type: bytesNType }),
    ],
    outputs: [i128],
  }),
);

const getBalanceEntry = xdr.ScSpecEntry.scSpecEntryFunctionV0(
  new xdr.ScSpecFunctionV0({
    doc: '',
    name: 'get_balance',
    inputs: [
      new xdr.ScSpecFunctionInputV0({ doc: '', name: 'owner', type: addr }),
      new xdr.ScSpecFunctionInputV0({ doc: '', name: 'ids', type: vecOf(optionOf(u32)) }),
    ],
    outputs: [i128],
  }),
);

const initEntry = xdr.ScSpecEntry.scSpecEntryFunctionV0(
  new xdr.ScSpecFunctionV0({
    doc: 'Initialize contract',
    name: 'init',
    inputs: [new xdr.ScSpecFunctionInputV0({ doc: '', name: 'admin', type: muxed })],
    outputs: [voidType],
  }),
);

const allEntries = [
  swapParamsEntry,
  statusEntry,
  errorEntry,
  unionEntry,
  eventEntry,
  swapEntry,
  getBalanceEntry,
  initEntry,
];

describe('soroban codegen', () => {
  it('sanitizes identifiers safely', () => {
    expect(sanitizeIdentifier('transfer_from')).toBe('transfer_from');
    expect(sanitizeIdentifier('1st')).toBe('_1st');
    expect(sanitizeIdentifier('has-dash')).toBe('has_dash');
    expect(sanitizeIdentifier('class')).toBe('class_');
    expect(sanitizeIdentifier('')).toBe('value');
    expect(sanitizeIdentifier('', 'fallback')).toBe('fallback');
  });

  it('maps every primitive and nested generic type accurately', () => {
    expect(mapScSpecType(valType)).toBe('unknown');
    expect(mapScSpecType(errorType)).toBe('unknown');
    expect(mapScSpecType(boolType)).toBe('boolean');
    expect(mapScSpecType(voidType)).toBe('void');
    expect(mapScSpecType(u32)).toBe('number');
    expect(mapScSpecType(i32)).toBe('number');
    expect(mapScSpecType(u64)).toBe('bigint');
    expect(mapScSpecType(i64)).toBe('bigint');
    expect(mapScSpecType(u128)).toBe('bigint');
    expect(mapScSpecType(i128)).toBe('bigint');
    expect(mapScSpecType(u256)).toBe('bigint');
    expect(mapScSpecType(i256)).toBe('bigint');
    expect(mapScSpecType(timepoint)).toBe('bigint');
    expect(mapScSpecType(duration)).toBe('bigint');
    expect(mapScSpecType(bytesType)).toBe('Uint8Array');
    expect(mapScSpecType(bytesNType)).toBe('Uint8Array');
    expect(mapScSpecType(stringType)).toBe('string');
    expect(mapScSpecType(symbolType)).toBe('string');
    expect(mapScSpecType(addr)).toBe('string');
    expect(mapScSpecType(muxed)).toBe('string');
    expect(mapScSpecType(optionOf(vecOf(udtOf('SwapParams'))))).toBe('SwapParams[] | null');
    expect(mapScSpecType(vecOf(optionOf(u32)))).toBe('(number | null)[]');
    expect(mapScSpecType(mapOf(addr, i128))).toBe('Record<string, bigint>');
    expect(mapScSpecType(mapOf(u32, optionOf(i128)))).toBe('Map<number, bigint | null>');
    expect(
      mapScSpecType(
        xdr.ScSpecTypeDef.scSpecTypeResult(
          new xdr.ScSpecTypeResult({ okType: i128, errorType: u32 }),
        ),
      ),
    ).toBe('{ ok: bigint } | { error: number }');
    expect(
      mapScSpecType(
        xdr.ScSpecTypeDef.scSpecTypeTuple(new xdr.ScSpecTypeTuple({ valueTypes: [addr, i128] })),
      ),
    ).toBe('[string, bigint]');
    expect(mapScSpecType(udtOf('SwapParams'))).toBe('SwapParams');
  });

  it('builds runtime descriptors for all supported shapes', () => {
    expect(typeDescriptor(boolType)).toContain("type: 'bool'");
    expect(typeDescriptor(u32)).toContain("type: 'u32'");
    expect(typeDescriptor(i32)).toContain("type: 'i32'");
    expect(typeDescriptor(u64)).toContain("type: 'u64'");
    expect(typeDescriptor(i64)).toContain("type: 'i64'");
    expect(typeDescriptor(u128)).toContain("type: 'u128'");
    expect(typeDescriptor(i128)).toContain("type: 'i128'");
    expect(typeDescriptor(u256)).toContain("type: 'u256'");
    expect(typeDescriptor(i256)).toContain("type: 'i256'");
    expect(typeDescriptor(timepoint)).toContain("type: 'timepoint'");
    expect(typeDescriptor(duration)).toContain("type: 'duration'");
    expect(typeDescriptor(bytesType)).toContain("type: 'bytes'");
    expect(typeDescriptor(bytesNType)).toContain("type: 'bytesN'");
    expect(typeDescriptor(stringType)).toContain("type: 'string'");
    expect(typeDescriptor(symbolType)).toContain("type: 'symbol'");
    expect(typeDescriptor(addr)).toContain("type: 'address'");
    expect(typeDescriptor(muxed)).toContain("type: 'address'");
    expect(typeDescriptor(optionOf(u32))).toBe(
      "{ kind: 'option', value: { kind: 'primitive', type: 'u32' } }",
    );
    expect(typeDescriptor(vecOf(addr))).toContain("kind: 'vec'");
    expect(typeDescriptor(mapOf(addr, i128))).toContain("kind: 'map'");
    expect(
      typeDescriptor(
        xdr.ScSpecTypeDef.scSpecTypeTuple(new xdr.ScSpecTypeTuple({ valueTypes: [u32, i128] })),
      ),
    ).toContain("kind: 'tuple'");
    expect(typeDescriptor(valType)).toBe("{ kind: 'unknown' }");
    expect(typeDescriptor(errorType)).toBe("{ kind: 'unknown' }");
    expect(typeDescriptor(voidType)).toBe("{ kind: 'unknown' }");
    expect(
      typeDescriptor(
        xdr.ScSpecTypeDef.scSpecTypeResult(
          new xdr.ScSpecTypeResult({ okType: u32, errorType: u32 }),
        ),
      ),
    ).toBe("{ kind: 'unknown' }");
    expect(typeDescriptor(udtOf('SwapParams'), allEntries)).toContain("kind: 'struct'");
    expect(typeDescriptor(udtOf('Status'), allEntries)).toContain("kind: 'enum'");
    expect(typeDescriptor(udtOf('ContractError'), allEntries)).toContain("name: 'Unauthorized'");
    expect(typeDescriptor(udtOf('Missing'), allEntries)).toBe("{ kind: 'unknown' }");
    expect(typeDescriptor(udtOf('Choice'), allEntries)).toBe("{ kind: 'unknown' }");
  });

  it('generates deterministic Prettier-style TypeScript bindings in sdk and kit styles', () => {
    const first = generateBindings(allEntries, {
      clientStyle: 'sdk',
      source: 'CABC',
      fileName: 'abc.ts',
    });
    const second = generateBindings(allEntries, {
      clientStyle: 'sdk',
      source: 'CABC',
      fileName: 'abc.ts',
    });
    expect(first).toEqual(second);
    expect(first.fileName).toBe('abc.ts');
    expect(first.content).toContain('Generated by loom soroban-bindings');
    expect(first.content).toContain('Source: CABC');
    expect(first.content).toContain('Client style: sdk');
    expect(first.content).toContain('export interface SwapParams');
    expect(first.content).toContain('export enum Status');
    expect(first.content).toContain('export enum ContractError');
    expect(first.content).toContain('async swap(');
    expect(first.content).toContain("this.transport.invoke('swap'");
    expect(first.content).toContain('async get_balance(');
    expect(first.content).toContain("this.transport.simulate('get_balance'");
    expect(first.content).toContain('async init(admin: string): Promise<void>');
    expect(first.content).toContain('export class ContractClient');
    expect(first.content).toContain('export function createContractClient');

    const kit = generateBindings(allEntries, { clientStyle: 'kit', source: 'foo.wasm' });
    expect(kit.fileName).toBe('contract-bindings.ts');
    expect(kit.content).toContain('Client style: kit');
    expect(kit.content).toContain('export class KitContractClient');
    expect(kit.content).toContain('export function createKitContractClient');

    const onlyStruct = generateBindings([swapParamsEntry]);
    expect(onlyStruct.content).not.toContain('export class ContractClient');
    expect(onlyStruct.content).not.toContain('createContractClient');
    const noInterfaces = generateBindings([initEntry], { source: 'x' });
    expect(noInterfaces.content).toContain('export class ContractClient');
  });

  it('generates TypeScript that compiles cleanly under tsc --noEmit', () => {
    const tempDir = mkdtempSync(join(process.cwd(), '.tmp-bindings-'));
    try {
      const sdk = generateBindings(allEntries, {
        clientStyle: 'sdk',
        source: 'CABC',
        fileName: 'sdk.ts',
      });
      const kit = generateBindings(allEntries, {
        clientStyle: 'kit',
        source: 'CABC',
        fileName: 'kit.ts',
      });
      const sdkPath = join(tempDir, 'sdk.ts');
      const kitPath = join(tempDir, 'kit.ts');
      writeFileSync(sdkPath, sdk.content);
      writeFileSync(kitPath, kit.content);
      const tscPath = join(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc');
      expect(() =>
        execFileSync(
          process.execPath,
          [
            tscPath,
            '--noEmit',
            '--strict',
            '--target',
            'ES2022',
            '--module',
            'NodeNext',
            '--moduleResolution',
            'NodeNext',
            '--skipLibCheck',
            sdkPath,
            kitPath,
          ],
          { cwd: process.cwd(), stdio: 'pipe' },
        ),
      ).not.toThrow();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('generates conditional read/write helpers for all read-prefixed method names', () => {
    const readNames = [
      'is_ready',
      'has_item',
      'query_state',
      'view_state',
      'read_state',
      'balance',
      'allowance',
      'decimals',
      'name',
      'symbol',
      'total_supply',
    ];
    const entries = readNames.map((name) =>
      xdr.ScSpecEntry.scSpecEntryFunctionV0(
        new xdr.ScSpecFunctionV0({
          doc: '',
          name,
          inputs: [],
          outputs: [u32],
        }),
      ),
    );
    const content = generateBindings(entries).content;
    for (const name of readNames) {
      expect(content).toContain(`this.transport.simulate('${name}'`);
    }
  });
});
