import { describe, it, expect } from 'vitest';
import { xdr } from '@stellar/stellar-sdk';
import {
  CONTRACT_SPEC_SECTION_NAME,
  SpecParserError,
  extractContractSpecSection,
  formatScSpecType,
  normalizeContractSpec,
  parseContractSpecEntries,
  parseContractSpecFromWasm,
  parseWasmCustomSections,
} from '../spec-parser.js';

function encodeVarUint32(value: number): number[] {
  let remaining = value >>> 0;
  const bytes: number[] = [];
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining !== 0) {
      byte |= 0x80;
    }
    bytes.push(byte);
  } while (remaining !== 0);
  return bytes;
}

function encodeSection(id: number, payload: number[] | Uint8Array): number[] {
  const bytes = Array.from(payload);
  return [id, ...encodeVarUint32(bytes.length), ...bytes];
}

function encodeCustomSection(name: string, data: Uint8Array): number[] {
  const nameBytes = Array.from(Buffer.from(name, 'utf8'));
  const payload = [...encodeVarUint32(nameBytes.length), ...nameBytes, ...Array.from(data)];
  return encodeSection(0, payload);
}

function buildWasm(sections: number[][]): Uint8Array {
  return Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...sections.flat()]);
}

function specStream(entries: xdr.ScSpecEntry[]): Uint8Array {
  return Uint8Array.from(Buffer.concat(entries.map((entry) => Buffer.from(entry.toXdr()))));
}

const u32 = xdr.ScSpecTypeDef.scSpecTypeU32();
const i128 = xdr.ScSpecTypeDef.scSpecTypeI128();
const bytesN = xdr.ScSpecTypeDef.scSpecTypeBytesN(new xdr.ScSpecTypeBytesN({ n: 32 }));
const optionOf = (valueType: xdr.ScSpecTypeDef) =>
  xdr.ScSpecTypeDef.scSpecTypeOption(new xdr.ScSpecTypeOption({ valueType }));
const vecOf = (elementType: xdr.ScSpecTypeDef) =>
  xdr.ScSpecTypeDef.scSpecTypeVec(new xdr.ScSpecTypeVec({ elementType }));
const mapOf = (keyType: xdr.ScSpecTypeDef, valueType: xdr.ScSpecTypeDef) =>
  xdr.ScSpecTypeDef.scSpecTypeMap(new xdr.ScSpecTypeMap({ keyType, valueType }));
const tupleOf = (...valueTypes: xdr.ScSpecTypeDef[]) =>
  xdr.ScSpecTypeDef.scSpecTypeTuple(new xdr.ScSpecTypeTuple({ valueTypes }));
const resultOf = (okType: xdr.ScSpecTypeDef, errorType: xdr.ScSpecTypeDef) =>
  xdr.ScSpecTypeDef.scSpecTypeResult(new xdr.ScSpecTypeResult({ okType, errorType }));
const udtOf = (name: string) => xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name }));

const transferEntry = xdr.ScSpecEntry.scSpecEntryFunctionV0(
  new xdr.ScSpecFunctionV0({
    doc: 'Transfer tokens',
    name: 'transfer',
    inputs: [
      new xdr.ScSpecFunctionInputV0({
        doc: 'sender',
        name: 'from',
        type: xdr.ScSpecTypeDef.scSpecTypeAddress(),
      }),
      new xdr.ScSpecFunctionInputV0({ doc: '', name: 'to', type: vecOf(u32) }),
      new xdr.ScSpecFunctionInputV0({ doc: '', name: 'amount', type: i128 }),
    ],
    outputs: [resultOf(u32, udtOf('ContractError'))],
  }),
);

const noopEntry = xdr.ScSpecEntry.scSpecEntryFunctionV0(
  new xdr.ScSpecFunctionV0({ doc: '', name: 'noop', inputs: [], outputs: [] }),
);

const pairEntry = xdr.ScSpecEntry.scSpecEntryFunctionV0(
  new xdr.ScSpecFunctionV0({
    doc: '',
    name: 'pair',
    inputs: [new xdr.ScSpecFunctionInputV0({ doc: '', name: 'raw', type: bytesN })],
    outputs: [u32],
  }),
);

const structEntry = xdr.ScSpecEntry.scSpecEntryUdtStructV0(
  new xdr.ScSpecUdtStructV0({
    doc: 'Swap parameters',
    lib: '',
    name: 'SwapParams',
    fields: [
      new xdr.ScSpecUdtStructFieldV0({ doc: 'amount field', name: 'amount', type: i128 }),
      new xdr.ScSpecUdtStructFieldV0({ doc: '', name: 'route', type: vecOf(udtOf('SwapParams')) }),
    ],
  }),
);

const unionEntry = xdr.ScSpecEntry.scSpecEntryUdtUnionV0(
  new xdr.ScSpecUdtUnionV0({
    doc: 'Choice',
    lib: '',
    name: 'Choice',
    cases: [
      xdr.ScSpecUdtUnionCaseV0.scSpecUdtUnionCaseVoidV0(
        new xdr.ScSpecUdtUnionCaseVoidV0({ doc: 'nothing', name: 'None' }),
      ),
      xdr.ScSpecUdtUnionCaseV0.scSpecUdtUnionCaseTupleV0(
        new xdr.ScSpecUdtUnionCaseTupleV0({
          doc: 'some values',
          name: 'Some',
          type: [u32, optionOf(i128)],
        }),
      ),
    ],
  }),
);

const enumEntry = xdr.ScSpecEntry.scSpecEntryUdtEnumV0(
  new xdr.ScSpecUdtEnumV0({
    doc: 'Status',
    lib: '',
    name: 'Status',
    cases: [
      new xdr.ScSpecUdtEnumCaseV0({ doc: 'active', name: 'Active', value: 0 }),
      new xdr.ScSpecUdtEnumCaseV0({ doc: '', name: 'Paused', value: 1 }),
    ],
  }),
);

const errorEntry = xdr.ScSpecEntry.scSpecEntryUdtErrorEnumV0(
  new xdr.ScSpecUdtErrorEnumV0({
    doc: 'Contract errors',
    lib: '',
    name: 'ContractError',
    cases: [
      new xdr.ScSpecUdtErrorEnumCaseV0({ doc: 'unauthorized', name: 'Unauthorized', value: 1 }),
      new xdr.ScSpecUdtErrorEnumCaseV0({ doc: '', name: 'InvalidAmount', value: 2 }),
    ],
  }),
);

const eventEntry = xdr.ScSpecEntry.scSpecEntryEventV0(
  new xdr.ScSpecEventV0({
    doc: 'Transfer event',
    lib: '',
    name: 'Transfer',
    prefixTopics: ['transfer'],
    params: [
      new xdr.ScSpecEventParamV0({
        doc: 'sender',
        name: 'from',
        type: xdr.ScSpecTypeDef.scSpecTypeAddress(),
        location: xdr.ScSpecEventParamLocationV0.scSpecEventParamLocationTopicList,
      }),
      new xdr.ScSpecEventParamV0({
        doc: 'amount',
        name: 'amount',
        type: i128,
        location: xdr.ScSpecEventParamLocationV0.scSpecEventParamLocationData,
      }),
    ],
    dataFormat: xdr.ScSpecEventDataFormat.scSpecEventDataFormatSingleValue,
  }),
);

const allEntries = [
  transferEntry,
  noopEntry,
  pairEntry,
  structEntry,
  unionEntry,
  enumEntry,
  errorEntry,
  eventEntry,
];

describe('soroban spec parser', () => {
  it('parses WASM custom sections and ignores non-custom sections', () => {
    const sectionData = specStream([noopEntry]);
    const wasm = buildWasm([
      encodeSection(1, [1, 2, 3]),
      encodeCustomSection('contractspecv0', sectionData),
      encodeCustomSection('other', Uint8Array.from([4, 5])),
      encodeCustomSection('contractspecv0', Uint8Array.from([1])),
    ]);
    const sections = parseWasmCustomSections(wasm);
    expect(sections.get('contractspecv0')?.length).toBe(2);
    expect(Buffer.from(sections.get('other')![0]).toString('hex')).toBe('0405');

    const single = buildWasm([encodeCustomSection('contractspecv0', sectionData)]);
    expect(Buffer.from(extractContractSpecSection(single)).equals(Buffer.from(sectionData))).toBe(
      true,
    );
  });

  it('parses all contractspecv0 entry kinds from a WASM binary', () => {
    const wasm = buildWasm([
      encodeCustomSection(CONTRACT_SPEC_SECTION_NAME, specStream(allEntries)),
    ]);
    const entries = parseContractSpecFromWasm(wasm);
    expect(entries.map((entry) => entry.type)).toEqual([
      'scSpecEntryFunctionV0',
      'scSpecEntryFunctionV0',
      'scSpecEntryFunctionV0',
      'scSpecEntryUdtStructV0',
      'scSpecEntryUdtUnionV0',
      'scSpecEntryUdtEnumV0',
      'scSpecEntryUdtErrorEnumV0',
      'scSpecEntryEventV0',
    ]);

    const spec = normalizeContractSpec(entries);
    expect(spec.functions).toEqual([
      {
        name: 'transfer',
        doc: 'Transfer tokens',
        inputs: [
          { name: 'from', type: 'address', doc: 'sender' },
          { name: 'to', type: 'Vec<u32>', doc: '' },
          { name: 'amount', type: 'i128', doc: '' },
        ],
        outputs: ['Result<u32, ContractError>'],
        signature:
          'transfer(from: address, to: Vec<u32>, amount: i128) -> Result<u32, ContractError>',
      },
      {
        name: 'noop',
        doc: '',
        inputs: [],
        outputs: [],
        signature: 'noop() -> void',
      },
      {
        name: 'pair',
        doc: '',
        inputs: [{ name: 'raw', type: 'BytesN<32>', doc: '' }],
        outputs: ['u32'],
        signature: 'pair(raw: BytesN<32>) -> u32',
      },
    ]);
    expect(spec.structs).toEqual([
      {
        name: 'SwapParams',
        doc: 'Swap parameters',
        fields: [
          { name: 'amount', type: 'i128', doc: 'amount field' },
          { name: 'route', type: 'Vec<SwapParams>', doc: '' },
        ],
      },
    ]);
    expect(spec.unions).toEqual([
      {
        name: 'Choice',
        doc: 'Choice',
        cases: [
          { name: 'None', doc: 'nothing', kind: 'void', types: [] },
          { name: 'Some', doc: 'some values', kind: 'tuple', types: ['u32', 'Option<i128>'] },
        ],
      },
    ]);
    expect(spec.enums).toEqual([
      {
        name: 'Status',
        doc: 'Status',
        cases: [
          { name: 'Active', value: 0, doc: 'active' },
          { name: 'Paused', value: 1, doc: '' },
        ],
      },
    ]);
    expect(spec.errors).toEqual([
      {
        name: 'ContractError',
        doc: 'Contract errors',
        cases: [
          { name: 'Unauthorized', value: 1, doc: 'unauthorized' },
          { name: 'InvalidAmount', value: 2, doc: '' },
        ],
      },
    ]);
    expect(spec.events).toEqual([
      {
        name: 'Transfer',
        doc: 'Transfer event',
        prefixTopics: ['transfer'],
        params: [
          {
            name: 'from',
            type: 'address',
            doc: 'sender',
            location: 'scSpecEventParamLocationTopicList',
          },
          {
            name: 'amount',
            type: 'i128',
            doc: 'amount',
            location: 'scSpecEventParamLocationData',
          },
        ],
        dataFormat: 'scSpecEventDataFormatSingleValue',
      },
    ]);
  });

  it('formats every ScSpecTypeDef variant', () => {
    const t = xdr.ScSpecTypeDef;
    const cases: Array<[xdr.ScSpecTypeDef, string]> = [
      [t.scSpecTypeVal(), 'Val'],
      [t.scSpecTypeBool(), 'bool'],
      [t.scSpecTypeVoid(), 'void'],
      [t.scSpecTypeError(), 'Error'],
      [t.scSpecTypeU32(), 'u32'],
      [t.scSpecTypeI32(), 'i32'],
      [t.scSpecTypeU64(), 'u64'],
      [t.scSpecTypeI64(), 'i64'],
      [t.scSpecTypeU128(), 'u128'],
      [t.scSpecTypeI128(), 'i128'],
      [t.scSpecTypeU256(), 'u256'],
      [t.scSpecTypeI256(), 'i256'],
      [t.scSpecTypeTimepoint(), 'timepoint'],
      [t.scSpecTypeDuration(), 'duration'],
      [t.scSpecTypeBytes(), 'bytes'],
      [bytesN, 'BytesN<32>'],
      [t.scSpecTypeString(), 'string'],
      [t.scSpecTypeSymbol(), 'symbol'],
      [t.scSpecTypeAddress(), 'address'],
      [t.scSpecTypeMuxedAddress(), 'muxed_address'],
      [optionOf(u32), 'Option<u32>'],
      [resultOf(u32, i128), 'Result<u32, i128>'],
      [vecOf(u32), 'Vec<u32>'],
      [mapOf(u32, i128), 'Map<u32, i128>'],
      [tupleOf(u32, i128), '(u32, i128)'],
      [udtOf('MyType'), 'MyType'],
    ];

    for (const [type, expected] of cases) {
      expect(formatScSpecType(type)).toBe(expected);
    }
  });

  it('reports invalid WASM headers, sections, and missing spec sections', () => {
    expect(() => parseWasmCustomSections(new Uint8Array([0, 1, 2]))).toThrow(
      /missing \\0asm magic header/,
    );
    expect(() =>
      parseWasmCustomSections(Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x02, 0x00, 0x00, 0x00])),
    ).toThrow(/unsupported version header/);

    // Section length extends past the end of the file.
    expect(() => parseWasmCustomSections(buildWasm([[1, 10, 2]]))).toThrow(
      /section extends past the end/,
    );

    // Truncated LEB128 and EOF inside a varuint.
    expect(() => parseWasmCustomSections(buildWasm([[0, 0x80]]))).toThrow(/unexpected end of file/);
    const malformedLeb = buildWasm([[0, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00]]);
    expect(() => parseWasmCustomSections(malformedLeb)).toThrow(/malformed LEB128/);

    // Custom section name length exceeds the section payload.
    expect(() => parseWasmCustomSections(buildWasm([encodeSection(0, [5, 0x61])]))).toThrow(
      /custom section name exceeds section size/,
    );

    const noSpec = buildWasm([encodeCustomSection('metadata', Uint8Array.from([1]))]);
    expect(() => extractContractSpecSection(noSpec)).toThrow(
      /No 'contractspecv0' custom section found/,
    );

    const emptySpec = buildWasm([encodeCustomSection('contractspecv0', new Uint8Array())]);
    expect(() => extractContractSpecSection(emptySpec)).toThrow(/custom section is empty/);

    const duplicateSpec = buildWasm([
      encodeCustomSection('contractspecv0', specStream([noopEntry])),
      encodeCustomSection('contractspecv0', specStream([noopEntry])),
    ]);
    expect(() => parseContractSpecFromWasm(duplicateSpec)).toThrow(
      /Expected at most one 'contractspecv0' section.*found 2/,
    );

    const truncatedPayload = buildWasm([
      encodeCustomSection('contractspecv0', Uint8Array.from([0xff])),
    ]);
    expect(() => parseContractSpecFromWasm(truncatedPayload)).toThrow(SpecParserError);
    expect(() => parseContractSpecFromWasm(truncatedPayload)).toThrow(
      /Failed to decode contractspecv0 XDR/,
    );
  });

  it('rejects empty and invalid contractspec XDR streams', () => {
    expect(() => parseContractSpecEntries(new Uint8Array())).toThrow(/contains no entries/);
    expect(() => parseContractSpecEntries(Uint8Array.from([0xff, 0xff, 0xff, 0xff]))).toThrow(
      SpecParserError,
    );
    // The original error path also handles non-Error throw values cleanly.
    expect(() => parseContractSpecEntries(Uint8Array.from([1, 2, 3]))).toThrow(SpecParserError);
  });
});
