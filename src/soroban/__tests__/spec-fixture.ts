import { contract, xdr } from '@stellar/stellar-sdk';

const T = xdr.ScSpecTypeDef;

function uleb128(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  do {
    let byte = rest & 0x7f;
    rest >>>= 7;
    if (rest !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (rest !== 0);
  return Buffer.from(bytes);
}

/** A minimal WASM module whose only content is a `contractspecv0` section. */
export function wasmWithSpec(entries: xdr.ScSpecEntry[]): Uint8Array {
  const payload = Buffer.concat(entries.map((entry) => Buffer.from(entry.toXDR())));
  const name = Buffer.from('contractspecv0');
  const body = Buffer.concat([uleb128(name.length), name, payload]);
  const header = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  return new Uint8Array(Buffer.concat([header, Buffer.from([0x00]), uleb128(body.length), body]));
}

function input(name: string, type: xdr.ScSpecTypeDef, doc = ''): xdr.ScSpecFunctionInputV0 {
  return new xdr.ScSpecFunctionInputV0({ doc, name, type });
}

function fn(
  name: string,
  inputs: xdr.ScSpecFunctionInputV0[],
  outputs: xdr.ScSpecTypeDef[] = [],
  doc = '',
): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({ doc, name, inputs, outputs }),
  );
}

export const types = {
  bool: T.scSpecTypeBool(),
  void: T.scSpecTypeVoid(),
  u32: T.scSpecTypeU32(),
  i32: T.scSpecTypeI32(),
  u64: T.scSpecTypeU64(),
  i64: T.scSpecTypeI64(),
  u128: T.scSpecTypeU128(),
  i128: T.scSpecTypeI128(),
  u256: T.scSpecTypeU256(),
  i256: T.scSpecTypeI256(),
  timepoint: T.scSpecTypeTimepoint(),
  duration: T.scSpecTypeDuration(),
  bytes: T.scSpecTypeBytes(),
  string: T.scSpecTypeString(),
  symbol: T.scSpecTypeSymbol(),
  address: T.scSpecTypeAddress(),
  muxedAddress: T.scSpecTypeMuxedAddress(),
  val: T.scSpecTypeVal(),
  error: T.scSpecTypeError(),
  bytes4: T.scSpecTypeBytesN(new xdr.ScSpecTypeBytesN({ n: 4 })),
  optionU32: T.scSpecTypeOption(new xdr.ScSpecTypeOption({ valueType: T.scSpecTypeU32() })),
  resultU32: T.scSpecTypeResult(
    new xdr.ScSpecTypeResult({ okType: T.scSpecTypeU32(), errorType: T.scSpecTypeError() }),
  ),
  vecSymbol: T.scSpecTypeVec(new xdr.ScSpecTypeVec({ elementType: T.scSpecTypeSymbol() })),
  mapSymbolU32: T.scSpecTypeMap(
    new xdr.ScSpecTypeMap({ keyType: T.scSpecTypeSymbol(), valueType: T.scSpecTypeU32() }),
  ),
  tupleU32Symbol: T.scSpecTypeTuple(
    new xdr.ScSpecTypeTuple({ valueTypes: [T.scSpecTypeU32(), T.scSpecTypeSymbol()] }),
  ),
  point: T.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name: 'Point' })),
  color: T.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name: 'Color' })),
};

export const pointStruct = xdr.ScSpecEntry.scSpecEntryUdtStructV0(
  new xdr.ScSpecUdtStructV0({
    doc: '',
    lib: '',
    name: 'Point',
    fields: [
      new xdr.ScSpecUdtStructFieldV0({ doc: '', name: 'x', type: types.i128 }),
      new xdr.ScSpecUdtStructFieldV0({ doc: '', name: 'blob', type: types.bytes }),
    ],
  }),
);

export const colorEnum = xdr.ScSpecEntry.scSpecEntryUdtEnumV0(
  new xdr.ScSpecUdtEnumV0({
    doc: '',
    lib: '',
    name: 'Color',
    cases: [
      new xdr.ScSpecUdtEnumCaseV0({ doc: '', name: 'Red', value: 0 }),
      new xdr.ScSpecUdtEnumCaseV0({ doc: '', name: 'Blue', value: 1 }),
    ],
  }),
);

export const specEntries: xdr.ScSpecEntry[] = [
  pointStruct,
  colorEnum,
  fn(
    'transfer',
    [
      input('from', types.address, 'The account paying'),
      input('to', types.address),
      input('amount', types.i128),
    ],
    [],
    'Moves tokens between two accounts',
  ),
  fn('ping', [], [types.u32]),
  fn('configure', [
    input('flag', types.bool),
    input('label', types.symbol),
    input('note', types.string),
    input('limit', types.optionU32),
    input('data', types.bytes),
    input('nonce', types.u64),
    input('nothing', types.void),
  ]),
  fn('place', [
    input('point', types.point),
    input('tags', types.vecSymbol),
    input('weights', types.mapSymbolU32),
    input('big', types.u256),
  ]),
];

export function makeSpec(entries: xdr.ScSpecEntry[] = specEntries): contract.Spec {
  return new contract.Spec(entries);
}
