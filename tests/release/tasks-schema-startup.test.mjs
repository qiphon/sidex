import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { transform } from 'esbuild';
import { Lazy } from '../../src/vs/base/common/lazy.ts';
import commonSchema from '../../src/vs/workbench/contrib/tasks/common/jsonSchemaCommon.ts';

const root = 'src/vs/workbench/contrib/tasks';
const requireTask = createRequire(resolve(root, 'common/jsonSchema_v2.ts'));

// Give each test isolated task registries and schema caches. Exercise the real
// versioned schemas and their registration without loading the whole workbench.
async function fixture() {
  const ready = Promise.withResolvers();
  const matchers = ['tsc'];
  const tasks = [];
  let reads = 0, scans = 0, keys = 0;
  const dependencies = {
    './jsonSchemaCommon.js': { get definitions() { reads++; return commonSchema.definitions; } },
    './problemMatcher.js': { ProblemMatcherRegistry: { keys() { keys++; return matchers; }, onReady: () => ready.promise } },
    './taskDefinitionRegistry.js': { TaskDefinitionRegistry: { all() { scans++; return tasks; }, onReady: () => ready.promise } }
  };
  async function version(id) {
    const source = readFileSync(`${root}/common/jsonSchema_v${id}.ts`, 'utf8');
    const { code } = await transform(source, { loader: 'ts', format: 'cjs' });
    return new Function('require', 'module', code + ';return module.exports;')(
      path => dependencies[path] ?? requireTask(path), { exports: {} });
  }
  const [legacy, current] = await Promise.all([version(1), version(2)]);
  const source = readFileSync(root + '/browser/task.contribution.ts', 'utf8');
  const { code } = await transform(source.slice(source.indexOf('// tasks.json validation'), source.indexOf('export class TaskRegistryContribution')), { loader: 'ts' });
  let schema;
  const registry = { registerSchema(_id, value) { schema = value; } };
  new Function('Registry', 'jsonContributionRegistry', 'tasksSchemaId', 'schemaVersion1', 'schemaVersion2', 'Lazy', code)(
    { as: () => registry }, { Extensions: {} }, 'vscode://schemas/tasks', legacy.default, current.default, Lazy);
  return {
    schema, tasks, matchers, current, reads: () => ({ reads, scans, keys }),
    async register() {
      tasks.push({ taskType: 'gradle', required: ['target'], properties: { target: { type: 'string' } } });
      ready.resolve();
      await ready.promise;
    }
  };
}

test('registering tasks.json and contributing tasks keep both versions lazy until synchronous first access', async () => {
  const { schema, current, tasks, matchers, reads, register } = await fixture();
  await register();
  current.updateTaskDefinitions();
  current.updateProblemMatchers();
  expect(schema.default.version).toBe('2.0.0');
  expect(reads()).toEqual({ reads: 0, scans: 0, keys: 0 });

  const result = JSON.parse(JSON.stringify(schema));
  expect(result.oneOf.map(entry => entry.allOf[1].$ref)).toEqual([
    '#/definitions/taskRunnerConfiguration2', '#/definitions/taskRunnerConfiguration1'
  ]);
  const defs = schema.definitions;
  expect(result.definitions.problemMatcherType1.oneOf[0].enum).toEqual(['$tsc']);
  expect(result.definitions.problemMatcherType2.oneOf[0].enum).toEqual(['$tsc']);
  const variants = defs.taskRunnerConfiguration2.properties.tasks.items.oneOf;
  const gradle = variants.find(variant => variant.properties?.type?.enum?.includes('gradle'));
  expect(gradle.required).toEqual(['target', 'type']);
  expect(gradle.properties.problemMatcher.$ref).toBe('#/definitions/problemMatcherType2');
  tasks.push({ taskType: 'ninja' });
  matchers.push('gcc');
  current.updateTaskDefinitions();
  current.updateProblemMatchers();
  expect(schema.definitions).toBe(defs);
  expect(variants.filter(variant => variant.properties?.type?.enum?.includes('gradle'))).toHaveLength(1);
  expect(variants.at(-1).properties.type.enum).toEqual(['ninja']);
  expect(defs.problemMatcherType2.oneOf[0].enum).toEqual(['$tsc', '$gcc']);
});

test('an early tasks.json reader keeps live definitions while extensions register', async () => {
  const { schema, register } = await fixture();
  const defs = schema.definitions;
  const variants = defs.taskRunnerConfiguration2.properties.tasks.items.oneOf;
  const taskCount = variants.length;
  expect(defs.problemMatcherType2.oneOf[0].enum).toBeUndefined();
  await register();
  expect(schema.definitions).toBe(defs);
  expect(variants).toHaveLength(taskCount + 1);
  expect(variants.at(-1).properties.type.enum).toEqual(['gradle']);
  expect(defs.problemMatcherType1.oneOf[0].enum).toEqual(['$tsc']);
  expect(defs.problemMatcherType2.oneOf[0].enum).toEqual(['$tsc']);
});

test('the first tasks.json read accepts nullable extension properties and only rewrites copied references', async () => {
  const { schema, tasks, register } = await fixture();
  const properties = {
    target: { type: ['string', 'null'], default: null, enum: [null, 'debug'] },
    shell: { $ref: '#/definitions/shellConfiguration' }
  };
  const original = structuredClone(properties);
  tasks.push({ taskType: 'android', properties });
  await register();
  const serialized = JSON.stringify(schema);
  const variants = JSON.parse(serialized).definitions.taskRunnerConfiguration2.properties.tasks.items.oneOf;
  const android = variants.find(variant => variant.properties?.type?.enum?.includes('android'));
  expect(android.properties.target).toEqual(original.target);
  expect(android.properties.shell.$ref).toBe('#/definitions/shellConfiguration2');
  expect(properties).toEqual(original);
  expect(JSON.stringify(schema)).toBe(serialized);
});
