import { describe, it, expect } from 'vitest';
import { xdr } from '@stellar/stellar-sdk';
import { diffSpecs, formatSpecDiff, formatSpecType } from '../spec-diff.js';

const t = xdr.ScSpecTypeDef;

function func(
  name: string,
  inputs: Array<[string, xdr.ScSpecTypeDef]> = [],
  outputs: xdr.ScSpecTypeDef[] = [],
): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({
      doc: '',
      name,
      inputs: inputs.map(
        ([inputName, type]) => new xdr.ScSpecFunctionInputV0({ doc: '', name: inputName, type }),
      ),
      outputs,
    }),
  );
}

function struct(name: string, fields: Array<[string, xdr.ScSpecTypeDef]>): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryUdtStructV0(
    new xdr.ScSpecUdtStructV0({
      doc: '',
      lib: '',
      name,
      fields: fields.map(
        ([fieldName, type]) => new xdr.ScSpecUdtStructFieldV0({ doc: '', name: fieldName, type }),
      ),
    }),
  );
}

function union(name: string, cases: Array<[string, xdr.ScSpecTypeDef[] | null]>): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryUdtUnionV0(
    new xdr.ScSpecUdtUnionV0({
      doc: '',
      lib: '',
      name,
      cases: cases.map(([caseName, types]) =>
        types === null
          ? xdr.ScSpecUdtUnionCaseV0.scSpecUdtUnionCaseVoidV0(
              new xdr.ScSpecUdtUnionCaseVoidV0({ doc: '', name: caseName }),
            )
          : xdr.ScSpecUdtUnionCaseV0.scSpecUdtUnionCaseTupleV0(
              new xdr.ScSpecUdtUnionCaseTupleV0({ doc: '', name: caseName, type: types }),
            ),
      ),
    }),
  );
}

function enumEntry(name: string, cases: Array<[string, number]>): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryUdtEnumV0(
    new xdr.ScSpecUdtEnumV0({
      doc: '',
      lib: '',
      name,
      cases: cases.map(
        ([caseName, value]) => new xdr.ScSpecUdtEnumCaseV0({ doc: '', name: caseName, value }),
      ),
    }),
  );
}

function errorEntry(name: string, cases: Array<[string, number]>): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryUdtErrorEnumV0(
    new xdr.ScSpecUdtErrorEnumV0({
      doc: '',
      lib: '',
      name,
      cases: cases.map(
        ([caseName, value]) => new xdr.ScSpecUdtErrorEnumCaseV0({ doc: '', name: caseName, value }),
      ),
    }),
  );
}

function event(
  name: string,
  prefixTopics: string[],
  params: Array<[string, xdr.ScSpecTypeDef, 'topic' | 'data']>,
  dataFormat: xdr.ScSpecEventDataFormat = xdr.ScSpecEventDataFormat
    .scSpecEventDataFormatSingleValue,
): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryEventV0(
    new xdr.ScSpecEventV0({
      doc: '',
      lib: '',
      name,
      prefixTopics,
      params: params.map(
        ([paramName, type, location]) =>
          new xdr.ScSpecEventParamV0({
            doc: '',
            name: paramName,
            type,
            location:
              location === 'topic'
                ? xdr.ScSpecEventParamLocationV0.scSpecEventParamLocationTopicList
                : xdr.ScSpecEventParamLocationV0.scSpecEventParamLocationData,
          }),
      ),
      dataFormat,
    }),
  );
}

describe('formatSpecType', () => {
  it('renders primitive and compound types', () => {
    expect(formatSpecType(t.scSpecTypeVal())).toBe('val');
    expect(formatSpecType(t.scSpecTypeError())).toBe('error');
    expect(formatSpecType(t.scSpecTypeBool())).toBe('bool');
    expect(formatSpecType(t.scSpecTypeVoid())).toBe('void');
    expect(formatSpecType(t.scSpecTypeU32())).toBe('u32');
    expect(formatSpecType(t.scSpecTypeI32())).toBe('i32');
    expect(formatSpecType(t.scSpecTypeU64())).toBe('u64');
    expect(formatSpecType(t.scSpecTypeI64())).toBe('i64');
    expect(formatSpecType(t.scSpecTypeU128())).toBe('u128');
    expect(formatSpecType(t.scSpecTypeI128())).toBe('i128');
    expect(formatSpecType(t.scSpecTypeU256())).toBe('u256');
    expect(formatSpecType(t.scSpecTypeI256())).toBe('i256');
    expect(formatSpecType(t.scSpecTypeTimepoint())).toBe('timepoint');
    expect(formatSpecType(t.scSpecTypeDuration())).toBe('duration');
    expect(formatSpecType(t.scSpecTypeBytes())).toBe('bytes');
    expect(formatSpecType(t.scSpecTypeBytesN(new xdr.ScSpecTypeBytesN({ n: 32 })))).toBe(
      'bytesN<32>',
    );
    expect(formatSpecType(t.scSpecTypeString())).toBe('string');
    expect(formatSpecType(t.scSpecTypeSymbol())).toBe('symbol');
    expect(formatSpecType(t.scSpecTypeAddress())).toBe('address');
    expect(formatSpecType(t.scSpecTypeMuxedAddress())).toBe('muxed_address');
    expect(
      formatSpecType(
        t.scSpecTypeOption(new xdr.ScSpecTypeOption({ valueType: t.scSpecTypeU32() })),
      ),
    ).toBe('option<u32>');
    expect(
      formatSpecType(
        t.scSpecTypeResult(
          new xdr.ScSpecTypeResult({
            okType: t.scSpecTypeBool(),
            errorType: t.scSpecTypeError(),
          }),
        ),
      ),
    ).toBe('result<bool, error>');
    expect(
      formatSpecType(t.scSpecTypeVec(new xdr.ScSpecTypeVec({ elementType: t.scSpecTypeSymbol() }))),
    ).toBe('vec<symbol>');
    expect(
      formatSpecType(
        t.scSpecTypeMap(
          new xdr.ScSpecTypeMap({
            keyType: t.scSpecTypeAddress(),
            valueType: t.scSpecTypeI128(),
          }),
        ),
      ),
    ).toBe('map<address, i128>');
    expect(
      formatSpecType(
        t.scSpecTypeTuple(
          new xdr.ScSpecTypeTuple({ valueTypes: [t.scSpecTypeU32(), t.scSpecTypeBool()] }),
        ),
      ),
    ).toBe('tuple<u32, bool>');
    expect(formatSpecType(t.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name: 'TokenInfo' })))).toBe(
      'TokenInfo',
    );
  });
});

describe('diffSpecs', () => {
  it('reports no differences for identical specs, ignoring entry order and docs', () => {
    const before = [
      func('balance', [['owner', t.scSpecTypeAddress()]], [t.scSpecTypeI128()]),
      struct('Info', [['decimals', t.scSpecTypeU32()]]),
    ];
    const after = [...before].reverse();
    const diff = diffSpecs(before, after);
    expect(diff.hasDifferences).toBe(false);
    expect(diff.summary).toEqual({ added: 0, removed: 0, changed: 0, total: 0 });
    expect(formatSpecDiff(diff, 'a.wasm', 'b.wasm')).toContain('No differences');
  });

  it('detects added, removed, and changed functions', () => {
    const before = [
      func('transfer', [
        ['from', t.scSpecTypeAddress()],
        ['amount', t.scSpecTypeI128()],
      ]),
      func('old_method'),
      func('balance', [['owner', t.scSpecTypeAddress()]], [t.scSpecTypeI128()]),
    ];
    const after = [
      func('transfer', [
        ['sender', t.scSpecTypeAddress()],
        ['amount', t.scSpecTypeU128()],
        ['memo', t.scSpecTypeSymbol()],
      ]),
      func('new_method', [], [t.scSpecTypeBool()]),
      func('balance', [['owner', t.scSpecTypeAddress()]], [t.scSpecTypeU128()]),
    ];
    const diff = diffSpecs(before, after);
    expect(diff.summary).toEqual({ added: 1, removed: 1, changed: 2, total: 4 });

    const byName = new Map(diff.changes.map((change) => [change.name, change]));
    expect(byName.get('old_method')?.kind).toBe('removed');
    expect(byName.get('old_method')?.details[0]).toContain('was old_method() -> void');
    expect(byName.get('new_method')?.kind).toBe('added');
    expect(byName.get('new_method')?.details[0]).toContain('now new_method() -> bool');
    expect(byName.get('transfer')?.details).toEqual([
      'parameter 1 renamed from "from" to "sender"',
      'parameter "amount" type changed from i128 to u128',
      'parameter "memo: symbol" added',
    ]);
    expect(byName.get('balance')?.details).toEqual(['return type changed from i128 to u128']);
  });

  it('detects a removed parameter', () => {
    const diff = diffSpecs(
      [
        func('pay', [
          ['to', t.scSpecTypeAddress()],
          ['amount', t.scSpecTypeI128()],
        ]),
      ],
      [func('pay', [['to', t.scSpecTypeAddress()]])],
    );
    expect(diff.changes[0].details).toEqual(['parameter "amount: i128" removed']);
  });

  it('detects struct field changes and field order changes', () => {
    const before = [
      struct('Info', [
        ['name', t.scSpecTypeSymbol()],
        ['decimals', t.scSpecTypeU32()],
        ['legacy', t.scSpecTypeBool()],
      ]),
      struct('Pair', [
        ['left', t.scSpecTypeU32()],
        ['right', t.scSpecTypeU32()],
      ]),
      struct('Gone', [['x', t.scSpecTypeBool()]]),
    ];
    const after = [
      struct('Info', [
        ['name', t.scSpecTypeString()],
        ['decimals', t.scSpecTypeU32()],
        ['admin', t.scSpecTypeAddress()],
      ]),
      struct('Pair', [
        ['right', t.scSpecTypeU32()],
        ['left', t.scSpecTypeU32()],
      ]),
      struct('Fresh', [['y', t.scSpecTypeU64()]]),
    ];
    const diff = diffSpecs(before, after);
    const byName = new Map(diff.changes.map((change) => [change.name, change]));
    expect(byName.get('Info')?.details).toEqual([
      'field "name" type changed from symbol to string',
      'field "legacy: bool" removed',
      'field "admin: address" added',
    ]);
    expect(byName.get('Pair')?.details).toEqual(['field order changed']);
    expect(byName.get('Gone')?.kind).toBe('removed');
    expect(byName.get('Fresh')?.kind).toBe('added');
    expect(byName.get('Fresh')?.details[0]).toContain('{ y: u64 }');
  });

  it('detects union case changes', () => {
    const before = [
      union('Shape', [
        ['None', null],
        ['Pair', [t.scSpecTypeU32(), t.scSpecTypeBool()]],
        ['Old', null],
      ]),
    ];
    const after = [
      union('Shape', [
        ['None', [t.scSpecTypeU32()]],
        ['Pair', [t.scSpecTypeU64(), t.scSpecTypeBool()]],
        ['New', null],
      ]),
    ];
    const diff = diffSpecs(before, after);
    expect(diff.changes).toHaveLength(1);
    expect(diff.changes[0].section).toBe('unions');
    expect(diff.changes[0].details).toEqual([
      'case "None" changed from void to tuple<u32>',
      'case "Old" (void) removed',
      'case "Pair" changed from tuple<u32, bool> to tuple<u64, bool>',
      'case "New" (void) added',
    ]);
  });

  it('detects enum value changes and error code renumbering', () => {
    const before = [
      enumEntry('Status', [
        ['Active', 0],
        ['Paused', 1],
      ]),
      errorEntry('Error', [
        ['NotAuthorized', 1],
        ['InsufficientBalance', 2],
        ['Legacy', 3],
      ]),
    ];
    const after = [
      enumEntry('Status', [
        ['Active', 0],
        ['Paused', 2],
        ['Closed', 3],
      ]),
      errorEntry('Error', [
        ['NotAuthorized', 1],
        ['InsufficientBalance', 5],
        ['Overflow', 6],
      ]),
    ];
    const diff = diffSpecs(before, after);
    const byName = new Map(diff.changes.map((change) => [change.name, change]));
    expect(byName.get('Status')?.details).toEqual([
      'case "Paused" value changed from 1 to 2',
      'case "Closed" (value 3) added',
    ]);
    expect(byName.get('Error')?.section).toBe('errors');
    expect(byName.get('Error')?.details).toEqual([
      'case "InsufficientBalance" error code changed from 2 to 5',
      'case "Legacy" (error code 3) removed',
      'case "Overflow" (error code 6) added',
    ]);
  });

  it('detects event topic, param, and data format changes', () => {
    const before = [
      event(
        'Transfer',
        ['transfer'],
        [
          ['from', t.scSpecTypeAddress(), 'topic'],
          ['amount', t.scSpecTypeI128(), 'data'],
          ['legacy', t.scSpecTypeBool(), 'data'],
        ],
      ),
    ];
    const after = [
      event(
        'Transfer',
        ['transfer', 'v2'],
        [
          ['from', t.scSpecTypeAddress(), 'data'],
          ['amount', t.scSpecTypeU128(), 'data'],
          ['memo', t.scSpecTypeSymbol(), 'data'],
        ],
        xdr.ScSpecEventDataFormat.scSpecEventDataFormatMap,
      ),
    ];
    const diff = diffSpecs(before, after);
    expect(diff.changes[0].section).toBe('events');
    expect(diff.changes[0].details).toEqual([
      'prefix topics changed from [transfer] to [transfer, v2]',
      'param "from" location changed from topic to data',
      'param "amount" type changed from i128 to u128',
      'param "legacy: bool" (data) removed',
      'param "memo: symbol" (data) added',
      'data format changed from single-value to map',
    ]);
  });

  it('renders grouped human output in a fixed section order', () => {
    const before = [errorEntry('Error', [['Boom', 1]]), func('zeta'), func('alpha')];
    const after = [errorEntry('Error', [['Boom', 2]]), func('alpha', [], [t.scSpecTypeBool()])];
    const text = formatSpecDiff(diffSpecs(before, after), 'old.wasm', 'new.wasm');
    expect(text).toContain('Spec diff: old.wasm -> new.wasm');
    expect(text.indexOf('Functions:')).toBeLessThan(text.indexOf('Errors:'));
    expect(text).toContain('~ alpha (changed)');
    expect(text).toContain('- zeta (removed)');
    expect(text).toContain('3 differences: 0 added, 1 removed, 2 changed.');
  });

  it('uses singular wording for one difference', () => {
    const text = formatSpecDiff(diffSpecs([func('a')], []), 'a.wasm', 'b.wasm');
    expect(text).toContain('1 difference: 0 added, 1 removed, 0 changed.');
  });
});
