import { xdr } from '@stellar/stellar-sdk';

type ScSpecEntry = xdr.ScSpecEntry;
type ScSpecTypeDef = xdr.ScSpecTypeDef;

export type SpecSection = 'functions' | 'structs' | 'unions' | 'enums' | 'errors' | 'events';

export type SpecChangeKind = 'added' | 'removed' | 'changed';

export interface SpecChange {
  kind: SpecChangeKind;
  section: SpecSection;
  name: string;
  details: string[];
}

export interface SpecDiffSummary {
  added: number;
  removed: number;
  changed: number;
  total: number;
}

export interface SpecDiff {
  hasDifferences: boolean;
  summary: SpecDiffSummary;
  changes: SpecChange[];
}

const SECTION_ORDER: SpecSection[] = [
  'functions',
  'structs',
  'unions',
  'enums',
  'errors',
  'events',
];

const SECTION_LABELS: Record<SpecSection, string> = {
  functions: 'Functions',
  structs: 'Structs',
  unions: 'Unions',
  enums: 'Enums',
  errors: 'Errors',
  events: 'Events',
};

/** Renders a Soroban spec type in the short form developers write in Rust. */
export function formatSpecType(type: ScSpecTypeDef): string {
  switch (type.type) {
    case 'scSpecTypeVal':
      return 'val';
    case 'scSpecTypeError':
      return 'error';
    case 'scSpecTypeBool':
      return 'bool';
    case 'scSpecTypeVoid':
      return 'void';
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
      return `bytesN<${type.bytesN.n}>`;
    case 'scSpecTypeString':
      return 'string';
    case 'scSpecTypeSymbol':
      return 'symbol';
    case 'scSpecTypeAddress':
      return 'address';
    case 'scSpecTypeMuxedAddress':
      return 'muxed_address';
    case 'scSpecTypeOption':
      return `option<${formatSpecType(type.option.valueType)}>`;
    case 'scSpecTypeResult':
      return `result<${formatSpecType(type.result.okType)}, ${formatSpecType(
        type.result.errorType,
      )}>`;
    case 'scSpecTypeVec':
      return `vec<${formatSpecType(type.vec.elementType)}>`;
    case 'scSpecTypeMap':
      return `map<${formatSpecType(type.map.keyType)}, ${formatSpecType(type.map.valueType)}>`;
    case 'scSpecTypeTuple':
      return `tuple<${type.tuple.valueTypes.map((value) => formatSpecType(value)).join(', ')}>`;
    case 'scSpecTypeUdt':
      return type.udt.name.toString();
  }
}

interface FunctionShape {
  inputs: Array<{ name: string; type: string }>;
  outputs: string[];
}

interface NamedValue {
  name: string;
  value: number;
}

interface EventShape {
  prefixTopics: string[];
  params: Array<{ name: string; type: string; location: string }>;
  dataFormat: string;
}

interface NormalizedSpec {
  functions: Map<string, FunctionShape>;
  structs: Map<string, Array<{ name: string; type: string }>>;
  unions: Map<string, Map<string, string>>;
  enums: Map<string, NamedValue[]>;
  errors: Map<string, NamedValue[]>;
  events: Map<string, EventShape>;
}

function eventLocationName(location: xdr.ScSpecEventParamLocationV0): string {
  return location.name === 'scSpecEventParamLocationTopicList' ? 'topic' : 'data';
}

function eventDataFormatName(format: xdr.ScSpecEventDataFormat): string {
  switch (format.name) {
    case 'scSpecEventDataFormatVec':
      return 'vec';
    case 'scSpecEventDataFormatMap':
      return 'map';
    default:
      return 'single-value';
  }
}

function normalizeSpec(entries: ScSpecEntry[]): NormalizedSpec {
  const spec: NormalizedSpec = {
    functions: new Map(),
    structs: new Map(),
    unions: new Map(),
    enums: new Map(),
    errors: new Map(),
    events: new Map(),
  };

  for (const entry of entries) {
    switch (entry.type) {
      case 'scSpecEntryFunctionV0': {
        const func = entry.functionV0;
        spec.functions.set(func.name.toString(), {
          inputs: func.inputs.map((input) => ({
            name: input.name.toString(),
            type: formatSpecType(input.type),
          })),
          outputs: func.outputs.map((output) => formatSpecType(output)),
        });
        break;
      }
      case 'scSpecEntryUdtStructV0': {
        const struct = entry.udtStructV0;
        spec.structs.set(
          struct.name.toString(),
          struct.fields.map((field) => ({
            name: field.name.toString(),
            type: formatSpecType(field.type),
          })),
        );
        break;
      }
      case 'scSpecEntryUdtUnionV0': {
        const union = entry.udtUnionV0;
        const cases = new Map<string, string>();
        for (const unionCase of union.cases) {
          if (unionCase.type === 'scSpecUdtUnionCaseVoidV0') {
            cases.set(unionCase.voidCase.name.toString(), 'void');
          } else {
            const types = unionCase.tupleCase.type.map((type) => formatSpecType(type));
            cases.set(unionCase.tupleCase.name.toString(), `tuple<${types.join(', ')}>`);
          }
        }
        spec.unions.set(union.name.toString(), cases);
        break;
      }
      case 'scSpecEntryUdtEnumV0': {
        const enumSpec = entry.udtEnumV0;
        spec.enums.set(
          enumSpec.name.toString(),
          enumSpec.cases.map((enumCase) => ({
            name: enumCase.name.toString(),
            value: enumCase.value,
          })),
        );
        break;
      }
      case 'scSpecEntryUdtErrorEnumV0': {
        const errorSpec = entry.udtErrorEnumV0;
        spec.errors.set(
          errorSpec.name.toString(),
          errorSpec.cases.map((errorCase) => ({
            name: errorCase.name.toString(),
            value: errorCase.value,
          })),
        );
        break;
      }
      case 'scSpecEntryEventV0': {
        const event = entry.eventV0;
        spec.events.set(event.name.toString(), {
          prefixTopics: event.prefixTopics.map((topic) => topic.toString()),
          params: event.params.map((param) => ({
            name: param.name.toString(),
            type: formatSpecType(param.type),
            location: eventLocationName(param.location),
          })),
          dataFormat: eventDataFormatName(event.dataFormat),
        });
        break;
      }
    }
  }

  return spec;
}

function compareNamed<T>(
  section: SpecSection,
  before: Map<string, T>,
  after: Map<string, T>,
  describe: (value: T, name: string) => string,
  changedDetails: (beforeValue: T, afterValue: T) => string[],
  changes: SpecChange[],
): void {
  for (const name of [...before.keys()].sort()) {
    if (!after.has(name)) {
      changes.push({
        kind: 'removed',
        section,
        name,
        details: [`was ${describe(before.get(name)!, name)}`],
      });
    }
  }
  for (const name of [...after.keys()].sort()) {
    if (!before.has(name)) {
      changes.push({
        kind: 'added',
        section,
        name,
        details: [`now ${describe(after.get(name)!, name)}`],
      });
    }
  }
  for (const name of [...before.keys()].sort()) {
    const afterValue = after.get(name);
    if (afterValue === undefined) {
      continue;
    }
    const details = changedDetails(before.get(name)!, afterValue);
    if (details.length > 0) {
      changes.push({ kind: 'changed', section, name, details });
    }
  }
}

function functionSignature(name: string, shape: FunctionShape): string {
  const inputs = shape.inputs.map((input) => `${input.name}: ${input.type}`).join(', ');
  const outputs = shape.outputs.length > 0 ? shape.outputs.join(', ') : 'void';
  return `${name}(${inputs}) -> ${outputs}`;
}

function functionDetails(before: FunctionShape, after: FunctionShape): string[] {
  const details: string[] = [];
  const shared = Math.min(before.inputs.length, after.inputs.length);
  for (let index = 0; index < shared; index += 1) {
    const beforeInput = before.inputs[index];
    const afterInput = after.inputs[index];
    if (beforeInput.name !== afterInput.name) {
      details.push(
        `parameter ${index + 1} renamed from "${beforeInput.name}" to "${afterInput.name}"`,
      );
    }
    if (beforeInput.type !== afterInput.type) {
      details.push(
        `parameter "${afterInput.name}" type changed from ${beforeInput.type} to ${afterInput.type}`,
      );
    }
  }
  for (const input of before.inputs.slice(shared)) {
    details.push(`parameter "${input.name}: ${input.type}" removed`);
  }
  for (const input of after.inputs.slice(shared)) {
    details.push(`parameter "${input.name}: ${input.type}" added`);
  }
  const beforeOutputs = before.outputs.length > 0 ? before.outputs.join(', ') : 'void';
  const afterOutputs = after.outputs.length > 0 ? after.outputs.join(', ') : 'void';
  if (beforeOutputs !== afterOutputs) {
    details.push(`return type changed from ${beforeOutputs} to ${afterOutputs}`);
  }
  return details;
}

function structDetails(
  before: Array<{ name: string; type: string }>,
  after: Array<{ name: string; type: string }>,
): string[] {
  const details: string[] = [];
  const afterByName = new Map(after.map((field) => [field.name, field.type]));
  const beforeByName = new Map(before.map((field) => [field.name, field.type]));
  for (const field of before) {
    const afterType = afterByName.get(field.name);
    if (afterType === undefined) {
      details.push(`field "${field.name}: ${field.type}" removed`);
    } else if (afterType !== field.type) {
      details.push(`field "${field.name}" type changed from ${field.type} to ${afterType}`);
    }
  }
  for (const field of after) {
    if (!beforeByName.has(field.name)) {
      details.push(`field "${field.name}: ${field.type}" added`);
    }
  }
  const sameFields =
    before.length === after.length && before.every((field) => afterByName.has(field.name));
  if (sameFields && before.some((field, index) => after[index].name !== field.name)) {
    details.push('field order changed');
  }
  return details;
}

function unionDetails(before: Map<string, string>, after: Map<string, string>): string[] {
  const details: string[] = [];
  for (const name of [...before.keys()].sort()) {
    const afterType = after.get(name);
    if (afterType === undefined) {
      details.push(`case "${name}" (${before.get(name)}) removed`);
    } else if (afterType !== before.get(name)) {
      details.push(`case "${name}" changed from ${before.get(name)} to ${afterType}`);
    }
  }
  for (const name of [...after.keys()].sort()) {
    if (!before.has(name)) {
      details.push(`case "${name}" (${after.get(name)}) added`);
    }
  }
  return details;
}

function enumDetails(before: NamedValue[], after: NamedValue[], valueLabel: string): string[] {
  const details: string[] = [];
  const afterByName = new Map(after.map((entry) => [entry.name, entry.value]));
  const beforeByName = new Map(before.map((entry) => [entry.name, entry.value]));
  for (const entry of before) {
    const afterValue = afterByName.get(entry.name);
    if (afterValue === undefined) {
      details.push(`case "${entry.name}" (${valueLabel} ${entry.value}) removed`);
    } else if (afterValue !== entry.value) {
      details.push(
        `case "${entry.name}" ${valueLabel} changed from ${entry.value} to ${afterValue}`,
      );
    }
  }
  for (const entry of after) {
    if (!beforeByName.has(entry.name)) {
      details.push(`case "${entry.name}" (${valueLabel} ${entry.value}) added`);
    }
  }
  return details;
}

function eventDetails(before: EventShape, after: EventShape): string[] {
  const details: string[] = [];
  if (before.prefixTopics.join('\n') !== after.prefixTopics.join('\n')) {
    details.push(
      `prefix topics changed from [${before.prefixTopics.join(', ')}] to [${after.prefixTopics.join(', ')}]`,
    );
  }
  const afterByName = new Map(after.params.map((param) => [param.name, param]));
  const beforeByName = new Map(before.params.map((param) => [param.name, param]));
  for (const param of before.params) {
    const afterParam = afterByName.get(param.name);
    if (afterParam === undefined) {
      details.push(`param "${param.name}: ${param.type}" (${param.location}) removed`);
      continue;
    }
    if (afterParam.type !== param.type) {
      details.push(`param "${param.name}" type changed from ${param.type} to ${afterParam.type}`);
    }
    if (afterParam.location !== param.location) {
      details.push(
        `param "${param.name}" location changed from ${param.location} to ${afterParam.location}`,
      );
    }
  }
  for (const param of after.params) {
    if (!beforeByName.has(param.name)) {
      details.push(`param "${param.name}: ${param.type}" (${param.location}) added`);
    }
  }
  if (before.dataFormat !== after.dataFormat) {
    details.push(`data format changed from ${before.dataFormat} to ${after.dataFormat}`);
  }
  return details;
}

/**
 * Compares two exported Soroban specs entry by entry. Doc strings are
 * ignored on purpose: this is an ABI diff, so only names, types, case
 * values, and error codes count. Output order is fixed, so the same pair
 * of specs always produces the same diff.
 */
export function diffSpecs(beforeEntries: ScSpecEntry[], afterEntries: ScSpecEntry[]): SpecDiff {
  const before = normalizeSpec(beforeEntries);
  const after = normalizeSpec(afterEntries);
  const changes: SpecChange[] = [];

  compareNamed(
    'functions',
    before.functions,
    after.functions,
    (shape, name) => functionSignature(name, shape),
    functionDetails,
    changes,
  );
  compareNamed(
    'structs',
    before.structs,
    after.structs,
    (fields) => `{ ${fields.map((field) => `${field.name}: ${field.type}`).join(', ')} }`,
    structDetails,
    changes,
  );
  compareNamed(
    'unions',
    before.unions,
    after.unions,
    (cases) =>
      [...cases.entries()].map(([name, type]) => `${name}(${type})`).join(' | ') || 'no cases',
    unionDetails,
    changes,
  );
  compareNamed(
    'enums',
    before.enums,
    after.enums,
    (cases) => cases.map((entry) => `${entry.name} = ${entry.value}`).join(', '),
    (beforeCases, afterCases) => enumDetails(beforeCases, afterCases, 'value'),
    changes,
  );
  compareNamed(
    'errors',
    before.errors,
    after.errors,
    (cases) => cases.map((entry) => `${entry.name} = ${entry.value}`).join(', '),
    (beforeCases, afterCases) => enumDetails(beforeCases, afterCases, 'error code'),
    changes,
  );
  compareNamed(
    'events',
    before.events,
    after.events,
    (event) =>
      `topics [${event.prefixTopics.join(', ')}], params (${event.params
        .map((param) => `${param.name}: ${param.type} ${param.location}`)
        .join(', ')}), data ${event.dataFormat}`,
    eventDetails,
    changes,
  );

  changes.sort((left, right) => {
    const sectionGap = SECTION_ORDER.indexOf(left.section) - SECTION_ORDER.indexOf(right.section);
    if (sectionGap !== 0) {
      return sectionGap;
    }
    return left.name.localeCompare(right.name);
  });

  const summary: SpecDiffSummary = {
    added: changes.filter((change) => change.kind === 'added').length,
    removed: changes.filter((change) => change.kind === 'removed').length,
    changed: changes.filter((change) => change.kind === 'changed').length,
    total: changes.length,
  };

  return { hasDifferences: changes.length > 0, summary, changes };
}

const KIND_MARKERS: Record<SpecChangeKind, string> = {
  added: '+',
  removed: '-',
  changed: '~',
};

/** Renders a spec diff as grouped terminal output. */
export function formatSpecDiff(diff: SpecDiff, sourceA: string, sourceB: string): string {
  const lines: string[] = [`Spec diff: ${sourceA} -> ${sourceB}`];
  if (!diff.hasDifferences) {
    lines.push('', 'No differences. The exported specs match.');
    return lines.join('\n');
  }

  for (const section of SECTION_ORDER) {
    const sectionChanges = diff.changes.filter((change) => change.section === section);
    if (sectionChanges.length === 0) {
      continue;
    }
    lines.push('', `${SECTION_LABELS[section]}:`);
    for (const change of sectionChanges) {
      lines.push(`  ${KIND_MARKERS[change.kind]} ${change.name} (${change.kind})`);
      for (const detail of change.details) {
        lines.push(`      ${detail}`);
      }
    }
  }

  const { added, removed, changed, total } = diff.summary;
  lines.push(
    '',
    `${total} difference${total === 1 ? '' : 's'}: ${added} added, ${removed} removed, ${changed} changed.`,
  );
  return lines.join('\n');
}
