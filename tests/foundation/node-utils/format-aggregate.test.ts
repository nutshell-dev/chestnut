import { describe, expect, it } from 'vitest';
import { formatErr } from '../../../src/foundation/node-utils/index.js';

describe('AggregateError member projection', () => {
  it('preserves heading, ordered member identities and an independent cause', () => {
    const input = new AggregateError([new Error('first'), new Error('second')], 'batch', { cause: new Error('independent') });
    expect(formatErr(input)).toBe('batch -> errors: [0: first; 1: second] -> caused by: independent');
  });
  it('represents an empty aggregate explicitly', () => {
    expect(formatErr(new AggregateError([], 'empty'))).toBe('empty -> errors: []');
  });
  it('preserves nested aggregates and aggregates reached through cause', () => {
    const inner = new AggregateError([new Error('leaf')], 'inner');
    expect(formatErr(new Error('outer', { cause: inner }))).toBe('outer -> caused by: inner -> errors: [0: leaf]');
    expect(formatErr(new AggregateError([inner], 'root'))).toBe('root -> errors: [0: inner -> errors: [0: leaf]]');
  });
  it('preserves duplicate membership rather than deduplicating shared values', () => {
    const shared = new Error('same');
    expect(formatErr(new AggregateError([shared, shared], 'root', { cause: shared })))
      .toBe('root -> errors: [0: same; 1: same] -> caused by: same');
  });
  it('projects primitive and object members including explicit undefined', () => {
    const output = formatErr(new AggregateError([undefined, null, 0, false, 'text', Symbol('member'), { evidence: 'object' }], 'root'));
    for (const piece of ['0: undefined', '1: null', '2: 0', '3: false', '4: text', '5: Symbol(member)', "evidence: 'object'"]) expect(output).toContain(piece);
  });
  it('does not silently apply inspect maxArrayLength to aggregate membership', () => {
    const members = Array.from({ length: 25 }, (_, index) => new Error(`member-${index}`));
    const output = formatErr(new AggregateError(members, 'wide'));
    members.forEach((member, index) => expect(output).toContain(`${index}: ${member.message}`));
  });
  it('reads indexed array membership without consulting an overridden iterator', () => {
    const input = new AggregateError([new Error('first'), new Error('second')], 'root');
    Object.defineProperty(input.errors, Symbol.iterator, { value: function* () { yield new Error('replacement'); } });
    expect(formatErr(input)).toBe('root -> errors: [0: first; 1: second]');
  });
  it('terminates cyclic aggregate membership at the existing depth boundary', () => {
    const input = new AggregateError([], 'cycle');
    input.errors.push(input);
    const output = formatErr(input);
    expect(output).toContain('[depth-limit]');
    expect(output).not.toContain('[formatErr failed:');
    expect(output).not.toContain('Maximum call stack');
  });
  it('shares the depth budget across cause and member edges', () => {
    let input: Error = new Error('deep-leaf');
    for (let i = 0; i < 12; i++) input = i % 2 ? new Error(`cause-${i}`, { cause: input }) : new AggregateError([input], `members-${i}`);
    const output = formatErr(input);
    expect(output).toContain('[depth-limit]');
    expect(output).not.toContain('deep-leaf');
  });
  it('contains a member formatting failure and still projects following members', () => {
    const failed = new Error('original-member');
    void failed.stack;
    Object.defineProperty(failed, 'code', { get() { throw new Error('member-getter-failed'); } });
    const output = formatErr(new AggregateError([failed, new Error('following-member')], 'root'));
    expect(output).toContain('0: [formatErr failed:');
    expect(output).toContain('member-getter-failed');
    expect(output).toContain('original-member');
    expect(output).toContain('1: following-member');
  });
  it('retains failure while reading the errors property', () => {
    const input = new AggregateError([], 'root-evidence');
    void input.stack;
    Object.defineProperty(input, 'errors', { get() { throw new Error('errors-read-failed'); } });
    const output = formatErr(input);
    expect(output).toContain('[formatErr failed:');
    expect(output).toContain('errors-read-failed');
    expect(output).toContain('root-evidence');
  });
  it('retains failure while reading a member slot', () => {
    const input = new AggregateError([new Error('member')], 'root-evidence');
    void input.stack;
    Object.defineProperty(input.errors, 0, { get() { throw new Error('slot-read-failed'); } });
    const output = formatErr(input);
    expect(output).toContain('[formatErr failed:');
    expect(output).toContain('slot-read-failed');
    expect(output).toContain('root-evidence');
  });
  it('makes a mutated non-array errors value observable instead of skipping it', () => {
    const input = new AggregateError([], 'root');
    Object.assign(input, { errors: { evidence: 'invalid-members' } });
    const output = formatErr(input);
    expect(output).toContain('AggregateError.errors is not an array');
    expect(output).toContain('invalid-members');
  });
  it('keeps the non-string heading guard for aggregate errors', () => {
    const input = new AggregateError([], 'root');
    void input.stack;
    Object.assign(input, { message: { evidence: 'invalid-heading' } });
    const output = formatErr(input);
    expect(output).toContain('non-string projection');
    expect(output).toContain('invalid-heading');
  });
});
