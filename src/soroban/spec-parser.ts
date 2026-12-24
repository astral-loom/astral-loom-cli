import { xdr } from '@stellar/stellar-sdk';

export const CONTRACT_SPEC_SECTION_NAME = 'contractspecv0';

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];
const WASM_VERSION = [0x01, 0x00, 0x00, 0x00];

export class SpecParserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpecParserError';
  }
}

export interface NormalizedFunctionInput {
  name: string;
  type: string;
  doc: string;
}

export interface NormalizedFunction {
  name: string;
  doc: string;
  inputs: NormalizedFunctionInput[];
  outputs: string[];
  signature: string;
}

export interface NormalizedStructField {
  name: string;
  type: string;
  doc: string;
}

export interface NormalizedStruct {
  name: string;
  doc: string;
  fields: NormalizedStructField[];
}

export interface NormalizedUnionCase {
  name: string;
  doc: string;
  kind: 'void' | 'tuple';
  types: string[];
}

export interface NormalizedUnion {
  name: string;
  doc: string;
  cases: NormalizedUnionCase[];
}

export interface NormalizedEnumCase {
  name: string;
  value: number;
  doc: string;
}

export interface NormalizedEnum {
  name: string;
  doc: string;
  cases: NormalizedEnumCase[];
}

export interface NormalizedErrorEnum {
  name: string;
  doc: string;
  cases: NormalizedEnumCase[];
}

export interface NormalizedEventParam {
  name: string;
  type: string;
  doc: string;
  location: string;
}

export interface NormalizedEvent {
  name: string;
  doc: string;
  prefixTopics: string[];
  params: NormalizedEventParam[];
  dataFormat: string;
}

export interface NormalizedContractSpec {
  functions: NormalizedFunction[];
  structs: NormalizedStruct[];
  unions: NormalizedUnion[];
  enums: NormalizedEnum[];
  errors: NormalizedErrorEnum[];
  events: NormalizedEvent[];
}

interface Cursor {
  offset: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readVarUint32(bytes: Uint8Array, cursor: Cursor): number {
  let value = 0;
  let shift = 0;
  while (true) {
    if (cursor.offset >= bytes.length) {
      throw new SpecParserError('Invalid WASM bytecode: unexpected end of file.');
    }
    const byte = bytes[cursor.offset++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return value >>> 0;
    }
    shift += 7;
    if (shift >= 35) {
      throw new SpecParserError('Invalid WASM bytecode: malformed LEB128 integer.');
    }
  }
}

function matchesHeader(bytes: Uint8Array, offset: number, expected: number[]): boolean {
  if (bytes.length < offset + expected.length) {
    return false;
  }
  return expected.every((byte, index) => bytes[offset + index] === byte);
}

/**
 * Read all custom sections from a WASM binary and return their payloads keyed
 * by section name. A name can appear more than once; each payload is kept.
 */
export function parseWasmCustomSections(wasmBytes: Uint8Array): Map<string, Uint8Array[]> {
  const sections = new Map<string, Uint8Array[]>();
  if (!matchesHeader(wasmBytes, 0, WASM_MAGIC)) {
    throw new SpecParserError('Invalid WASM bytecode: missing \\0asm magic header.');
  }
  if (!matchesHeader(wasmBytes, 4, WASM_VERSION)) {
    throw new SpecParserError('Invalid WASM bytecode: unsupported version header.');
  }

  const cursor: Cursor = { offset: 8 };
  while (cursor.offset < wasmBytes.length) {
    const sectionId = wasmBytes[cursor.offset++];
    const sectionLength = readVarUint32(wasmBytes, cursor);
    if (cursor.offset + sectionLength > wasmBytes.length) {
      throw new SpecParserError('Invalid WASM bytecode: section extends past the end of the file.');
    }
    const payload = wasmBytes.subarray(cursor.offset, cursor.offset + sectionLength);
    cursor.offset += sectionLength;

    if (sectionId !== 0) {
      continue;
    }

    const payloadCursor: Cursor = { offset: 0 };
    const nameLength = readVarUint32(payload, payloadCursor);
    if (payloadCursor.offset + nameLength > payload.length) {
      throw new SpecParserError('Invalid WASM bytecode: custom section name exceeds section size.');
    }
    const nameBytes = payload.subarray(payloadCursor.offset, payloadCursor.offset + nameLength);
    payloadCursor.offset += nameLength;
    const name = Buffer.from(nameBytes).toString('utf8');
    const data = payload.subarray(payloadCursor.offset);
    const existing = sections.get(name);
    if (existing) {
      existing.push(data);
    } else {
      sections.set(name, [data]);
    }
  }

  return sections;
}

/** Extract the raw `contractspecv0` custom section payload from WASM bytes. */
export function extractContractSpecSection(wasmBytes: Uint8Array): Uint8Array {
  const sections = parseWasmCustomSections(wasmBytes);
  const specSections = sections.get(CONTRACT_SPEC_SECTION_NAME);
  if (!specSections || specSections.length === 0) {
    throw new SpecParserError(
      `No '${CONTRACT_SPEC_SECTION_NAME}' custom section found in the WASM binary. ` +
        'Rebuild the contract with Soroban spec metadata enabled (the default for soroban-sdk contracts).',
    );
  }
  if (specSections.length > 1) {
    throw new SpecParserError(
      `Expected at most one '${CONTRACT_SPEC_SECTION_NAME}' section in the WASM binary, found ${specSections.length}.`,
    );
  }
  const data = specSections[0];
  if (data.length === 0) {
    throw new SpecParserError(
      `The '${CONTRACT_SPEC_SECTION_NAME}' custom section is empty; the contract exposes no ABI information.`,
    );
  }
  return data;
}

/** Decode a stream of length-prefixed `xdr.ScSpecEntry` values. */
export function parseContractSpecEntries(entriesXdr: Uint8Array): xdr.ScSpecEntry[] {
  try {
    const entries = xdr.decodeStream(xdr.ScSpecEntry, entriesXdr);
    if (entries.length === 0) {
      throw new SpecParserError('The contractspecv0 XDR stream contains no entries.');
    }
    return entries;
  } catch (error: unknown) {
    if (error instanceof SpecParserError) throw error;
    throw new SpecParserError(`Failed to decode contractspecv0 XDR: ${errorMessage(error)}`);
  }
}

/** Extract and decode the contract spec entries from a WASM binary. */
export function parseContractSpecFromWasm(wasmBytes: Uint8Array): xdr.ScSpecEntry[] {
  return parseContractSpecEntries(extractContractSpecSection(wasmBytes));
}

/** Render an `ScSpecTypeDef` as a compact human-readable type name. */
export function formatScSpecType(type: xdr.ScSpecTypeDef): string {
  switch (type.type) {
    case 'scSpecTypeVal':
      return 'Val';
    case 'scSpecTypeBool':
      return 'bool';
    case 'scSpecTypeVoid':
      return 'void';
    case 'scSpecTypeError':
      return 'Error';
    case 'scSpecTypeU32':
      return 'u32';
    case 'scSpecTypeI32':
      return 'i32';
    case 'scSpecTypeU64':
      return 'u64';
    case 'scSpecTypeI64':
      return 'i64';
    case 'scSpecTypeU128':
      return 'u128';
    case 'scSpecTypeI128':
      return 'i128';
    case 'scSpecTypeU256':
      return 'u256';
    case 'scSpecTypeI256':
      return 'i256';
    case 'scSpecTypeTimepoint':
      return 'timepoint';
    case 'scSpecTypeDuration':
      return 'duration';
    case 'scSpecTypeBytes':
      return 'bytes';
    case 'scSpecTypeBytesN':
      return `BytesN<${type.bytesN.n}>`;
    case 'scSpecTypeString':
      return 'string';
    case 'scSpecTypeSymbol':
      return 'symbol';
    case 'scSpecTypeAddress':
      return 'address';
    case 'scSpecTypeMuxedAddress':
      return 'muxed_address';
    case 'scSpecTypeOption':
      return `Option<${formatScSpecType(type.option.valueType)}>`;
    case 'scSpecTypeResult':
      return `Result<${formatScSpecType(type.result.okType)}, ${formatScSpecType(type.result.errorType)}>`;
    case 'scSpecTypeVec':
      return `Vec<${formatScSpecType(type.vec.elementType)}>`;
    case 'scSpecTypeMap':
      return `Map<${formatScSpecType(type.map.keyType)}, ${formatScSpecType(type.map.valueType)}>`;
    case 'scSpecTypeTuple':
      return `(${type.tuple.valueTypes.map((item) => formatScSpecType(item)).join(', ')})`;
    case 'scSpecTypeUdt':
      return type.udt.name.toString();
  }
}

function formatFunctionSignature(
  name: string,
  inputs: NormalizedFunctionInput[],
  outputs: string[],
): string {
  const parameters = inputs.map((input) => `${input.name}: ${input.type}`).join(', ');
  const returnType = outputs[0] ?? 'void';
  return `${name}(${parameters}) -> ${returnType}`;
}

/** Convert decoded `ScSpecEntry` values into a stable, JSON-friendly ABI schema. */
export function normalizeContractSpec(entries: xdr.ScSpecEntry[]): NormalizedContractSpec {
  const spec: NormalizedContractSpec = {
    functions: [],
    structs: [],
    unions: [],
    enums: [],
    errors: [],
    events: [],
  };

  for (const entry of entries) {
    switch (entry.type) {
      case 'scSpecEntryFunctionV0': {
        const fn = entry.functionV0;
        const inputs = fn.inputs.map((input) => ({
          name: input.name.toString(),
          type: formatScSpecType(input.type),
          doc: input.doc.toString(),
        }));
        const outputs = fn.outputs.map((output) => formatScSpecType(output));
        const name = fn.name.toString();
        spec.functions.push({
          name,
          doc: fn.doc.toString(),
          inputs,
          outputs,
          signature: formatFunctionSignature(name, inputs, outputs),
        });
        break;
      }
      case 'scSpecEntryUdtStructV0': {
        const udt = entry.udtStructV0;
        spec.structs.push({
          name: udt.name.toString(),
          doc: udt.doc.toString(),
          fields: udt.fields.map((field) => ({
            name: field.name.toString(),
            type: formatScSpecType(field.type),
            doc: field.doc.toString(),
          })),
        });
        break;
      }
      case 'scSpecEntryUdtUnionV0': {
        const udt = entry.udtUnionV0;
        spec.unions.push({
          name: udt.name.toString(),
          doc: udt.doc.toString(),
          cases: udt.cases.map((unionCase) => {
            if (unionCase.type === 'scSpecUdtUnionCaseVoidV0') {
              return {
                name: unionCase.value.name.toString(),
                doc: unionCase.value.doc.toString(),
                kind: 'void',
                types: [],
              };
            }
            return {
              name: unionCase.value.name.toString(),
              doc: unionCase.value.doc.toString(),
              kind: 'tuple',
              types: unionCase.value.type.map((item) => formatScSpecType(item)),
            };
          }),
        });
        break;
      }
      case 'scSpecEntryUdtEnumV0': {
        const udt = entry.udtEnumV0;
        spec.enums.push({
          name: udt.name.toString(),
          doc: udt.doc.toString(),
          cases: udt.cases.map((enumCase) => ({
            name: enumCase.name.toString(),
            value: enumCase.value,
            doc: enumCase.doc.toString(),
          })),
        });
        break;
      }
      case 'scSpecEntryUdtErrorEnumV0': {
        const udt = entry.udtErrorEnumV0;
        spec.errors.push({
          name: udt.name.toString(),
          doc: udt.doc.toString(),
          cases: udt.cases.map((enumCase) => ({
            name: enumCase.name.toString(),
            value: enumCase.value,
            doc: enumCase.doc.toString(),
          })),
        });
        break;
      }
      case 'scSpecEntryEventV0': {
        const event = entry.eventV0;
        spec.events.push({
          name: event.name.toString(),
          doc: event.doc.toString(),
          prefixTopics: event.prefixTopics.map((topic) => topic.toString()),
          params: event.params.map((param) => ({
            name: param.name.toString(),
            type: formatScSpecType(param.type),
            doc: param.doc.toString(),
            location: param.location.name,
          })),
          dataFormat: event.dataFormat.name,
        });
        break;
      }
    }
  }

  return spec;
}
