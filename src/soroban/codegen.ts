import { xdr } from '@stellar/stellar-sdk';

type ScSpecEntry = xdr.ScSpecEntry;
type ScSpecTypeDef = xdr.ScSpecTypeDef;

export type ClientStyle = 'sdk' | 'kit';

export interface CodegenOptions {
  clientStyle?: ClientStyle;
  /** Contract ID or file name used in the generated banner. */
  source?: string;
  /** Output file name override. */
  fileName?: string;
}

export interface GeneratedBindings {
  fileName: string;
  content: string;
}

const RESERVED_WORDS = new Set([
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'new',
  'null',
  'return',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
]);

/** Sanitizes an arbitrary spec name into a safe TypeScript identifier. */
export function sanitizeIdentifier(name: string, fallback = 'value'): string {
  const cleaned = name.replace(/[^A-Za-z0-9_$]/g, '_');
  if (cleaned.length === 0) {
    return RESERVED_WORDS.has(fallback) ? `${fallback}_` : fallback;
  }
  const prefixed = /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
  return RESERVED_WORDS.has(prefixed) ? `${prefixed}_` : prefixed;
}

function quoteSingle(value: string): string {
  let escaped = '';
  for (const ch of value) {
    if (ch === '\\') {
      escaped += '\\\\';
    } else if (ch === "'") {
      escaped += "\\'";
    } else {
      escaped += ch;
    }
  }
  return `'${escaped}'`;
}

function formatPropertyName(name: string): string {
  const safe = sanitizeIdentifier(name);
  return safe === name ? safe : quoteSingle(name);
}

function wrapUnion(typeText: string): string {
  return typeText.includes('|') ? `(${typeText})` : typeText;
}

/** Maps a Soroban ScSpecTypeDef to a clean TypeScript type. */
export function mapScSpecType(type: ScSpecTypeDef): string {
  switch (type.type) {
    case 'scSpecTypeVal':
    case 'scSpecTypeError':
      return 'unknown';
    case 'scSpecTypeBool':
      return 'boolean';
    case 'scSpecTypeVoid':
      return 'void';
    case 'scSpecTypeU32':
    case 'scSpecTypeI32':
      return 'number';
    case 'scSpecTypeU64':
    case 'scSpecTypeI64':
    case 'scSpecTypeU128':
    case 'scSpecTypeI128':
    case 'scSpecTypeU256':
    case 'scSpecTypeI256':
    case 'scSpecTypeTimepoint':
    case 'scSpecTypeDuration':
      return 'bigint';
    case 'scSpecTypeBytes':
    case 'scSpecTypeBytesN':
      return 'Uint8Array';
    case 'scSpecTypeString':
    case 'scSpecTypeSymbol':
    case 'scSpecTypeAddress':
    case 'scSpecTypeMuxedAddress':
      return 'string';
    case 'scSpecTypeOption':
      return `${mapScSpecType(type.option.valueType)} | null`;
    case 'scSpecTypeResult':
      return `{ ok: ${mapScSpecType(type.result.okType)} } | { error: ${mapScSpecType(
        type.result.errorType,
      )} }`;
    case 'scSpecTypeVec':
      return `${wrapUnion(mapScSpecType(type.vec.elementType))}[]`;
    case 'scSpecTypeMap': {
      const keyType = mapScSpecType(type.map.keyType);
      const valueType = mapScSpecType(type.map.valueType);
      if (keyType === 'string') {
        return `Record<string, ${valueType}>`;
      }
      return `Map<${keyType}, ${valueType}>`;
    }
    case 'scSpecTypeTuple':
      return `[${type.tuple.valueTypes.map((valueType) => mapScSpecType(valueType)).join(', ')}]`;
    case 'scSpecTypeUdt':
      return sanitizeIdentifier(type.udt.name.toString(), 'ContractType');
  }
}

type DescriptorNode =
  | string
  | { kind: 'object'; entries: Array<[string, DescriptorNode]> }
  | { kind: 'array'; items: DescriptorNode[] };

function objectNode(entries: Array<[string, DescriptorNode]>): DescriptorNode {
  return { kind: 'object', entries };
}

function arrayNode(items: DescriptorNode[]): DescriptorNode {
  return { kind: 'array', items };
}

function unknownDescriptorNode(): DescriptorNode {
  return objectNode([['kind', "'unknown'"]]);
}

function primitiveNode(name: string): DescriptorNode {
  return objectNode([
    ['kind', "'primitive'"],
    ['type', quoteSingle(name)],
  ]);
}

function udtDescriptorNode(type: ScSpecTypeDef, entries: ScSpecEntry[]): DescriptorNode {
  if (type.type !== 'scSpecTypeUdt') {
    return unknownDescriptorNode();
  }
  const name = type.udt.name.toString();
  const entry = entries.find((candidate) => {
    if (candidate.type === 'scSpecEntryUdtStructV0') {
      return candidate.udtStructV0.name.toString() === name;
    }
    if (candidate.type === 'scSpecEntryUdtEnumV0') {
      return candidate.udtEnumV0.name.toString() === name;
    }
    if (candidate.type === 'scSpecEntryUdtErrorEnumV0') {
      return candidate.udtErrorEnumV0.name.toString() === name;
    }
    return false;
  });
  if (!entry) {
    return unknownDescriptorNode();
  }
  if (entry.type === 'scSpecEntryUdtStructV0') {
    const fields = entry.udtStructV0.fields.map((field) =>
      objectNode([
        ['name', quoteSingle(field.name.toString())],
        ['type', descriptorNode(field.type, entries)],
      ]),
    );
    return objectNode([
      ['kind', "'struct'"],
      ['fields', arrayNode(fields)],
    ]);
  }
  const cases =
    entry.type === 'scSpecEntryUdtEnumV0'
      ? entry.udtEnumV0.cases
      : entry.type === 'scSpecEntryUdtErrorEnumV0'
        ? entry.udtErrorEnumV0.cases
        : [];
  if (entry.type !== 'scSpecEntryUdtEnumV0' && entry.type !== 'scSpecEntryUdtErrorEnumV0') {
    return unknownDescriptorNode();
  }
  const variants = cases.map((enumCase) =>
    objectNode([
      ['name', quoteSingle(enumCase.name.toString())],
      ['value', String(enumCase.value)],
    ]),
  );
  return objectNode([
    ['kind', "'enum'"],
    ['variants', arrayNode(variants)],
  ]);
}

function descriptorNode(type: ScSpecTypeDef, entries: ScSpecEntry[]): DescriptorNode {
  switch (type.type) {
    case 'scSpecTypeOption':
      return objectNode([
        ['kind', "'option'"],
        ['value', descriptorNode(type.option.valueType, entries)],
      ]);
    case 'scSpecTypeVec':
      return objectNode([
        ['kind', "'vec'"],
        ['element', descriptorNode(type.vec.elementType, entries)],
      ]);
    case 'scSpecTypeMap':
      return objectNode([
        ['kind', "'map'"],
        ['key', descriptorNode(type.map.keyType, entries)],
        ['value', descriptorNode(type.map.valueType, entries)],
      ]);
    case 'scSpecTypeTuple':
      return objectNode([
        ['kind', "'tuple'"],
        [
          'values',
          arrayNode(type.tuple.valueTypes.map((valueType) => descriptorNode(valueType, entries))),
        ],
      ]);
    case 'scSpecTypeUdt':
      return udtDescriptorNode(type, entries);
    case 'scSpecTypeVal':
    case 'scSpecTypeError':
    case 'scSpecTypeVoid':
    case 'scSpecTypeResult':
      return unknownDescriptorNode();
    case 'scSpecTypeBool':
      return primitiveNode('bool');
    case 'scSpecTypeU32':
      return primitiveNode('u32');
    case 'scSpecTypeI32':
      return primitiveNode('i32');
    case 'scSpecTypeU64':
      return primitiveNode('u64');
    case 'scSpecTypeI64':
      return primitiveNode('i64');
    case 'scSpecTypeU128':
      return primitiveNode('u128');
    case 'scSpecTypeI128':
      return primitiveNode('i128');
    case 'scSpecTypeU256':
      return primitiveNode('u256');
    case 'scSpecTypeI256':
      return primitiveNode('i256');
    case 'scSpecTypeTimepoint':
      return primitiveNode('timepoint');
    case 'scSpecTypeDuration':
      return primitiveNode('duration');
    case 'scSpecTypeBytes':
      return primitiveNode('bytes');
    case 'scSpecTypeBytesN':
      return primitiveNode('bytesN');
    case 'scSpecTypeString':
      return primitiveNode('string');
    case 'scSpecTypeSymbol':
      return primitiveNode('symbol');
    case 'scSpecTypeAddress':
    case 'scSpecTypeMuxedAddress':
      return primitiveNode('address');
  }
}

function flatNode(node: DescriptorNode): string {
  if (typeof node === 'string') {
    return node;
  }
  if (node.kind === 'array') {
    return `[${node.items.map((item) => flatNode(item)).join(', ')}]`;
  }
  if (node.entries.length === 0) {
    return '{}';
  }
  return `{ ${node.entries.map(([key, value]) => `${key}: ${flatNode(value)}`).join(', ')} }`;
}

function brokenNode(node: DescriptorNode, indent: number): string {
  if (typeof node === 'string') {
    return node;
  }
  const pad = ' '.repeat(indent);
  const childPad = ' '.repeat(indent + 2);
  if (node.kind === 'array') {
    if (node.items.length === 0) {
      return '[]';
    }
    const lines = node.items.map((item) => {
      const flat = flatNode(item);
      if (childPad.length + flat.length + 1 <= 100) {
        return `${childPad}${flat},`;
      }
      return `${childPad}${brokenNode(item, indent + 2)},`;
    });
    return `[\n${lines.join('\n')}\n${pad}]`;
  }
  if (node.entries.length === 0) {
    return '{}';
  }
  const lines = node.entries.map(([key, value]) => {
    const prefix = `${childPad}${key}: `;
    const flat = flatNode(value);
    if (prefix.length + flat.length + 1 <= 100) {
      return `${prefix}${flat},`;
    }
    return `${prefix}${brokenNode(value, indent + 2)},`;
  });
  return `{\n${lines.join('\n')}\n${pad}}`;
}

/** Builds a runtime JS-to-ScVal type descriptor literal for an argument. */
export function typeDescriptor(type: ScSpecTypeDef, entries: ScSpecEntry[] = []): string {
  return flatNode(descriptorNode(type, entries));
}

function isReadMethod(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.startsWith('get_') ||
    lower.startsWith('is_') ||
    lower.startsWith('has_') ||
    lower.startsWith('query_') ||
    lower.startsWith('view_') ||
    lower.startsWith('read_') ||
    lower === 'balance' ||
    lower === 'allowance' ||
    lower === 'decimals' ||
    lower === 'name' ||
    lower === 'symbol' ||
    lower === 'total_supply'
  );
}

function interfaceSections(entries: ScSpecEntry[]): string[] {
  const sections: string[] = [];
  for (const entry of entries) {
    if (entry.type === 'scSpecEntryUdtStructV0') {
      const struct = entry.udtStructV0;
      const fields = struct.fields
        .map(
          (field) =>
            `  ${formatPropertyName(field.name.toString())}: ${mapScSpecType(field.type)};`,
        )
        .join('\n');
      sections.push(
        `export interface ${sanitizeIdentifier(struct.name.toString(), 'ContractStruct')} {\n${fields}\n}`,
      );
    } else if (entry.type === 'scSpecEntryUdtEnumV0') {
      const enumSpec = entry.udtEnumV0;
      const cases = enumSpec.cases
        .map(
          (enumCase) =>
            `  ${sanitizeIdentifier(enumCase.name.toString(), 'Case')} = ${enumCase.value},`,
        )
        .join('\n');
      sections.push(
        `export enum ${sanitizeIdentifier(enumSpec.name.toString(), 'ContractEnum')} {\n${cases}\n}`,
      );
    } else if (entry.type === 'scSpecEntryUdtErrorEnumV0') {
      const errorSpec = entry.udtErrorEnumV0;
      const cases = errorSpec.cases
        .map(
          (enumCase) =>
            `  ${sanitizeIdentifier(enumCase.name.toString(), 'ErrorCase')} = ${enumCase.value},`,
        )
        .join('\n');
      sections.push(
        `export enum ${sanitizeIdentifier(errorSpec.name.toString(), 'ContractError')} {\n${cases}\n}`,
      );
    }
  }
  return sections;
}

function functionSections(
  entries: ScSpecEntry[],
  clientStyle: ClientStyle,
): { constants: string[]; sections: string[] } {
  const methods: string[] = [];
  const constants: string[] = [];
  for (const entry of entries) {
    if (entry.type !== 'scSpecEntryFunctionV0') {
      continue;
    }
    const func = entry.functionV0;
    const methodName = sanitizeIdentifier(func.name.toString(), 'method');
    const params = func.inputs.map((input) => {
      const paramName = sanitizeIdentifier(input.name.toString(), 'arg');
      return `${paramName}: ${mapScSpecType(input.type)}`;
    });
    const outputType = func.outputs.length > 0 ? mapScSpecType(func.outputs[0]) : 'void';
    const args = func.inputs.map((input, index) => {
      const paramName = sanitizeIdentifier(input.name.toString(), 'arg');
      const constName = `TYPE_${methodName.toUpperCase()}_${index}`;
      const node = descriptorNode(input.type, entries);
      const prefix = `const ${constName}: ScType = `;
      const flat = flatNode(node);
      if (prefix.length + flat.length + 1 <= 100) {
        constants.push(`${prefix}${flat};`);
      } else {
        constants.push(`${prefix}${brokenNode(node, 0)};`);
      }
      return `jsToScVal(${paramName}, ${constName})`;
    });
    const invokeTarget = isReadMethod(func.name.toString()) ? 'simulate' : 'invoke';
    const methodLiteral = quoteSingle(func.name.toString());
    const docLines = func.doc.toString().trim();
    const doc = docLines
      ? `  /** ${docLines.replace(/\*\//g, '* /').replace(/\n/g, ' ')} */\n`
      : '';
    const signatureFlat = `  async ${methodName}(${params.join(', ')}): Promise<${outputType}> {`;
    const signature =
      signatureFlat.length <= 100 || params.length === 0
        ? signatureFlat
        : `  async ${methodName}(\n${params.map((param) => `    ${param},`).join('\n')}\n  ): Promise<${outputType}> {`;
    const callFlat = `this.transport.${invokeTarget}(${methodLiteral}, [${args.join(', ')}])`;
    const resultPrefix = outputType === 'void' ? '    await ' : '    const result = await ';
    const callLines =
      resultPrefix.length + callFlat.length + 1 <= 100 || args.length === 0
        ? [`${resultPrefix}${callFlat};`]
        : [
            `${resultPrefix}this.transport.${invokeTarget}(${methodLiteral}, [`,
            ...args.map((arg) => `      ${arg},`),
            '    ]);',
          ];
    if (outputType === 'void') {
      methods.push(`${doc}${signature}\n${callLines.join('\n')}\n  }`);
    } else {
      methods.push(
        `${doc}${signature}\n${callLines.join('\n')}\n    return decodeScVal(result) as ${outputType};\n  }`,
      );
    }
  }
  if (methods.length === 0) {
    return { constants, sections: [] };
  }
  const className = clientStyle === 'sdk' ? 'ContractClient' : 'KitContractClient';
  return {
    constants,
    sections: [
      `export class ${className} {\n  constructor(private readonly transport: ContractTransport) {}\n\n${methods.join(
        '\n\n',
      )}\n}`,
    ],
  };
}

const RUNTIME_HELPERS = `export type ScType =
  | {
      kind: 'primitive';
      type:
        | 'bool'
        | 'u32'
        | 'i32'
        | 'u64'
        | 'i64'
        | 'u128'
        | 'i128'
        | 'u256'
        | 'i256'
        | 'timepoint'
        | 'duration'
        | 'string'
        | 'symbol'
        | 'bytes'
        | 'bytesN'
        | 'address';
    }
  | { kind: 'option'; value: ScType }
  | { kind: 'vec'; element: ScType }
  | { kind: 'map'; key: ScType; value: ScType }
  | { kind: 'tuple'; values: ScType[] }
  | { kind: 'struct'; fields: { name: string; type: ScType }[] }
  | { kind: 'enum'; variants: { name: string; value: number }[] }
  | { kind: 'unknown' };

export interface ContractTransport {
  simulate(method: string, args: xdr.ScVal[]): Promise<unknown>;
  invoke(method: string, args: xdr.ScVal[]): Promise<unknown>;
}

export function jsToScVal(value: unknown, type: ScType): xdr.ScVal {
  switch (type.kind) {
    case 'primitive': {
      switch (type.type) {
        case 'address':
          return new Address(String(value)).toScVal();
        case 'bool':
          return nativeToScVal(Boolean(value), { type: 'bool' });
        case 'u32':
        case 'i32':
          return nativeToScVal(Number(value), { type: type.type });
        case 'u64':
        case 'i64':
        case 'u128':
        case 'i128':
        case 'u256':
        case 'i256':
        case 'timepoint':
        case 'duration':
          return nativeToScVal(BigInt(value as string | number | bigint), { type: type.type });
        case 'bytes':
        case 'bytesN':
          return nativeToScVal(value, { type: 'bytes' });
        case 'string':
        case 'symbol':
          return nativeToScVal(String(value), { type: type.type });
        default:
          return nativeToScVal(value);
      }
    }
    case 'option':
      return value === null || value === undefined
        ? xdr.ScVal.scvVoid()
        : jsToScVal(value, type.value);
    case 'vec':
      return xdr.ScVal.scvVec(
        (Array.isArray(value) ? value : []).map((item) => jsToScVal(item, type.element)),
      );
    case 'map': {
      const entries: Array<[unknown, unknown]> =
        value instanceof Map
          ? (Array.from(value.entries()) as Array<[unknown, unknown]>)
          : typeof value === 'object' && value !== null
            ? Object.entries(value as Record<string, unknown>)
            : [];
      return xdr.ScVal.scvMap(
        entries.map(
          ([key, item]) =>
            new xdr.ScMapEntry({
              key: jsToScVal(key, type.key),
              val: jsToScVal(item, type.value),
            }),
        ),
      );
    }
    case 'tuple':
      return xdr.ScVal.scvVec(
        ((value as unknown[]) ?? []).map((item, index) =>
          jsToScVal(item, type.values[index] ?? { kind: 'unknown' }),
        ),
      );
    case 'struct': {
      const record = (value ?? {}) as Record<string, unknown>;
      return xdr.ScVal.scvMap(
        type.fields.map(
          (field) =>
            new xdr.ScMapEntry({
              key: nativeToScVal(field.name, { type: 'symbol' }),
              val: jsToScVal(record[field.name], field.type),
            }),
        ),
      );
    }
    case 'enum': {
      const resolved =
        typeof value === 'string'
          ? (type.variants.find((variant) => variant.name === value)?.value ?? 0)
          : Number(value);
      return nativeToScVal(resolved, { type: 'u32' });
    }
    case 'unknown':
      return nativeToScVal(value);
  }
}

export function decodeScVal(value: unknown): unknown {
  return value === null || value === undefined ? null : scValToNative(value as xdr.ScVal);
}`;

/** Generates deterministic TypeScript bindings from contract spec entries. */
export function generateBindings(
  entries: ScSpecEntry[],
  options: CodegenOptions = {},
): GeneratedBindings {
  const clientStyle: ClientStyle = options.clientStyle ?? 'sdk';
  const source = options.source ?? 'contract';
  const fileName = options.fileName ?? 'contract-bindings.ts';
  const className = clientStyle === 'sdk' ? 'ContractClient' : 'KitContractClient';
  const factoryName = clientStyle === 'sdk' ? 'createContractClient' : 'createKitContractClient';
  const interfaces = interfaceSections(entries);
  const { constants, sections: functions } = functionSections(entries, clientStyle);
  const headers = [
    '/**',
    ' * Generated by loom soroban-bindings. Do not edit by hand.',
    ` * Source: ${source.replace(/\*\//g, '* /')}`,
    ` * Client style: ${clientStyle}`,
    ' */',
    "import { Address, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';",
  ].join('\n');

  const parts: string[] = [headers];
  if (interfaces.length > 0) {
    parts.push(interfaces.join('\n\n'));
  }
  parts.push(RUNTIME_HELPERS);
  if (constants.length > 0) {
    parts.push(constants.join('\n'));
  }
  if (functions.length > 0) {
    parts.push(functions.join('\n\n'));
    parts.push(
      `export function ${factoryName}(transport: ContractTransport): ${className} {\n  return new ${className}(transport);\n}`,
    );
  }
  return { fileName, content: `${parts.join('\n\n')}\n` };
}

export default generateBindings;
