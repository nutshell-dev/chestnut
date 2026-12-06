/**
 * Phase 2314 Step B: L1 factory options owner boundary.
 *
 * The public factory options must not advertise adapter implementation owners.
 * Real Assembly/CLI owners bind them once through the credential-runtime
 * capability, and ProviderInput/ProviderDescriptor stay runtime-handle free.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const providerFactory = read('../../../src/foundation/llm-provider/provider-factory.ts');
const providerConnection = read('../../../src/foundation/llm-provider/provider-connection.ts');
const callFacade = read('../../../src/foundation/llm-provider/capabilities/call.ts');
const credentialRuntimeFacade = read(
  '../../../src/foundation/llm-provider/capabilities/credential-runtime.ts',
);
const assemblyInfrastructure = read('../../../src/assembly/core-infrastructure.ts');
const cliProbe = read('../../../src/cli/llm-probe.ts');

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function interfaceDeclaration(name: string, file: string, text: string): ts.InterfaceDeclaration {
  for (const statement of parse(file, text).statements) {
    if (ts.isInterfaceDeclaration(statement) && statement.name.text === name) return statement;
  }
  throw new Error(`${file}: interface ${name} not found`);
}

function interfaceMemberNames(name: string, file: string, text: string): string[] {
  return interfaceDeclaration(name, file, text).members.map((member) => {
    if (!member.name || !ts.isIdentifier(member.name)) {
      throw new Error(`${file}: interface ${name} has a non-identifier member`);
    }
    return member.name.text;
  });
}

function interfaceHeritage(name: string, file: string, text: string): string[] {
  const declaration = interfaceDeclaration(name, file, text);
  return (declaration.heritageClauses ?? []).flatMap(clause =>
    clause.types.map(type => type.getText(parse(file, text))),
  );
}

function ownerFactoryArguments(source: string): string {
  const match = /createProviderInputFactory\(([\s\S]*?)\);/.exec(source);
  if (!match) throw new Error('owner construction call not found');
  return match[1]!;
}

describe('LLMProvider factory options owner boundary (Phase 2314 Step B)', () => {
  it('does not extend or accept adapter implementation owners on public factory options', () => {
    expect(interfaceHeritage(
      'ProviderInputFactoryOptions',
      'provider-factory.ts',
      providerFactory,
    )).toEqual([]);
    expect(interfaceMemberNames(
      'ProviderInputFactoryOptions',
      'provider-factory.ts',
      providerFactory,
    )).toEqual(['auditLog']);
    expect(providerFactory).toMatch(
      /export function createProviderFromInput\(\s*input: ProviderInput,\s*options\?: ProviderInputFactoryOptions,\s*\): ProviderHandle/,
    );
    expect(callFacade).not.toMatch(
      /\bcredentialStore\b|\binputArtifactOwner\b|\bPiAiAdapterOptions\b|\bcreateProviderInputFactory\b/,
    );
  });

  it('defines owner capabilities independently and binds them through the credential-runtime capability', () => {
    expect(interfaceHeritage(
      'ProviderFactoryCapabilities',
      'provider-factory.ts',
      providerFactory,
    )).toEqual([]);
    expect(interfaceMemberNames(
      'ProviderFactoryCapabilities',
      'provider-factory.ts',
      providerFactory,
    )).toEqual(['credentialStore', 'inputArtifactOwner']);
    expect(credentialRuntimeFacade).toMatch(
      /export \{ createProviderInputFactory \} from '\.\.\/provider-factory\.js';/,
    );
    expect(callFacade).not.toMatch(/\bcreateProviderInputFactory\b/);
  });

  it('keeps ProviderFactory.create free of internal options', () => {
    const factory = interfaceDeclaration(
      'ProviderFactory',
      'provider-connection.ts',
      providerConnection,
    );
    expect(factory.members).toHaveLength(1);
    const create = factory.members[0]!;
    if (!ts.isMethodSignature(create)) throw new Error('ProviderFactory.create is not a method');
    expect(create.parameters.map(parameter => parameter.type?.getText(
      parse('provider-connection.ts', providerConnection),
    ))).toEqual(['ProviderInput']);
  });

  it('keeps real Assembly and CLI owners on the narrow owner construction path', () => {
    for (const [owner, source] of [
      ['assembly', assemblyInfrastructure],
      ['cli', cliProbe],
    ] as const) {
      expect(source, owner).toMatch(/llmProviderCredentialRuntime\.createProviderInputFactory\(/);
      expect(ownerFactoryArguments(source), owner).toContain('credentialStore');
      expect(source, owner).not.toMatch(/llmProviderCall\.createProviderFromInput\(/);
    }
    expect(assemblyInfrastructure).toMatch(/\bauditLog\b/);
  });

  it('keeps runtime handles and secrets out of ProviderInput and ProviderDescriptor', () => {
    expect(interfaceMemberNames(
      'ProviderInput',
      'provider-connection.ts',
      providerConnection,
    )).toEqual(['baseUrl', 'model', 'authentication', 'protocol']);
    const descriptorMembers = interfaceMemberNames(
      'ProviderDescriptor',
      'provider-connection.ts',
      providerConnection,
    );
    for (const forbidden of [
      'credentialStore',
      'inputArtifactOwner',
      'authentication',
      'runtime',
      'provider',
    ]) {
      expect(descriptorMembers, forbidden).not.toContain(forbidden);
    }
  });
});
