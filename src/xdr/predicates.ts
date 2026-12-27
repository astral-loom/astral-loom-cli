import { Claimant, type xdr } from '@stellar/stellar-sdk';

/**
 * Claim predicate DSL:
 *
 *   unconditional
 *   before-abs:<ISO 8601 date or Unix seconds>
 *   before-rel:<seconds>
 *   not(<pred>)   and(<p1>,<p2>)   or(<p1>,<p2>)
 */
export type PredicateNode =
  | { type: 'unconditional' }
  | { type: 'before-abs'; epochSeconds: string }
  | { type: 'before-rel'; seconds: string }
  | { type: 'not'; predicate: PredicateNode }
  | { type: 'and' | 'or'; left: PredicateNode; right: PredicateNode };

/** Stellar Core rejects predicates nested deeper than this. */
export const MAX_PREDICATE_DEPTH = 4;

const MAX_INT64 = 9_223_372_036_854_775_807n;
const ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function parseSeconds(raw: string, label: string): string {
  if (!/^\d+$/.test(raw) || BigInt(raw) > MAX_INT64) {
    throw new Error(`Invalid ${label} "${raw}". Expected a non-negative whole number of seconds.`);
  }
  return BigInt(raw).toString();
}

function parseAbsoluteTime(raw: string): string {
  if (/^\d+$/.test(raw)) return parseSeconds(raw, 'before-abs time');

  const match = ISO_PATTERN.exec(raw);
  const millis = match ? Date.parse(raw) : NaN;
  if (match && !Number.isNaN(millis) && millis >= 0) {
    // Date.parse can roll impossible days over (Feb 30 -> Mar 2), so check the day itself.
    const [year, month, day] = match.slice(1, 4).map(Number);
    if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() === day) {
      return Math.floor(millis / 1000).toString();
    }
  }
  throw new Error(
    `Invalid before-abs time "${raw}". Expected Unix seconds or an ISO 8601 date with a time zone (e.g. 2027-01-31T00:00:00Z).`,
  );
}

class PredicateParser {
  private position = 0;

  constructor(private readonly input: string) {}

  parse(): PredicateNode {
    const node = this.parseNode(1);
    this.skipSpaces();
    if (this.position < this.input.length) {
      throw this.syntaxError(`unexpected "${this.input.slice(this.position)}"`);
    }
    return node;
  }

  private syntaxError(detail: string): Error {
    return new Error(
      `Invalid predicate "${this.input}" at position ${this.position + 1}: ${detail}.`,
    );
  }

  private skipSpaces(): void {
    while (/\s/.test(this.input.charAt(this.position))) this.position++;
  }

  private expect(char: string): void {
    this.skipSpaces();
    if (this.input.charAt(this.position) !== char) {
      const found = this.input.charAt(this.position);
      throw this.syntaxError(`expected "${char}" but found ${found ? `"${found}"` : 'the end'}`);
    }
    this.position++;
  }

  private parseNode(depth: number): PredicateNode {
    if (depth > MAX_PREDICATE_DEPTH) {
      throw this.syntaxError(
        `predicates can be nested at most ${MAX_PREDICATE_DEPTH} levels deep on Stellar`,
      );
    }
    this.skipSpaces();
    const start = this.position;
    while (!['', '(', ')', ','].includes(this.input.charAt(this.position))) this.position++;
    const token = this.input.slice(start, this.position).trim();

    if (token === 'unconditional') return { type: 'unconditional' };
    if (token.startsWith('before-abs:')) {
      return { type: 'before-abs', epochSeconds: parseAbsoluteTime(token.slice(11)) };
    }
    if (token.startsWith('before-rel:')) {
      return { type: 'before-rel', seconds: parseSeconds(token.slice(11), 'before-rel duration') };
    }
    if (token === 'not') {
      this.expect('(');
      const predicate = this.parseNode(depth + 1);
      this.expect(')');
      return { type: 'not', predicate };
    }
    if (token === 'and' || token === 'or') {
      this.expect('(');
      const left = this.parseNode(depth + 1);
      this.expect(',');
      const right = this.parseNode(depth + 1);
      this.expect(')');
      return { type: token, left, right };
    }

    this.position = start;
    throw this.syntaxError(
      `${token ? `unknown predicate "${token}"` : 'missing predicate'}. Use unconditional, before-abs:<isoOrUnix>, before-rel:<seconds>, not(<pred>), and(<p1>,<p2>) or or(<p1>,<p2>)`,
    );
  }
}

/** Parse a predicate expression into a typed tree. */
export function parsePredicate(input: string): PredicateNode {
  return new PredicateParser(input).parse();
}

/** Compile a predicate tree to the SDK's XDR type. */
export function toClaimPredicate(node: PredicateNode): xdr.ClaimPredicate {
  switch (node.type) {
    case 'unconditional':
      return Claimant.predicateUnconditional();
    case 'before-abs':
      return Claimant.predicateBeforeAbsoluteTime(node.epochSeconds);
    case 'before-rel':
      return Claimant.predicateBeforeRelativeTime(node.seconds);
    case 'not':
      return Claimant.predicateNot(toClaimPredicate(node.predicate));
    case 'and':
      return Claimant.predicateAnd(toClaimPredicate(node.left), toClaimPredicate(node.right));
    case 'or':
      return Claimant.predicateOr(toClaimPredicate(node.left), toClaimPredicate(node.right));
  }
}

/** Canonical DSL text of a predicate, with absolute times as Unix seconds. */
export function formatPredicate(node: PredicateNode): string {
  switch (node.type) {
    case 'unconditional':
      return 'unconditional';
    case 'before-abs':
      return `before-abs:${node.epochSeconds}`;
    case 'before-rel':
      return `before-rel:${node.seconds}`;
    case 'not':
      return `not(${formatPredicate(node.predicate)})`;
    default:
      return `${node.type}(${formatPredicate(node.left)},${formatPredicate(node.right)})`;
  }
}
