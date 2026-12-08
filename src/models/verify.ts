import type pg from 'pg';
import { problem, type Problem } from '../problem.js';
import type { ModelPlan } from './plan.js';
import { runModelTests } from './tests.js';

function sqlHint(code: string | undefined): string {
  if (code === '2201B') return 'A "pattern" is not a valid PostgreSQL regular expression; fix it in the spec';
  return 'Fix the spec so the generated SQL is valid; if the spec looks right this is a framework bug, so report it';
}

// Applies a plan's SQL to a scratch database and runs the generated tests. Shared by the CLI and the admin API.
export async function verifyPlan(client: pg.Client, plan: ModelPlan): Promise<{ problems: Problem[]; tests: { passed: number; failed: number } }> {
  const problems: Problem[] = [];
  const none = { passed: 0, failed: 0 };
  // Postgres only validates a regex when it is evaluated, so probe each pattern up front for a precise error.
  for (const spec of plan.specs) {
    for (const [field, f] of Object.entries(spec.fields)) {
      if (!f.pattern) continue;
      try { await client.query('SELECT $1 ~ $2', ['', f.pattern]); } catch (error) {
        problems.push(problem('spec_invalid', `models/${spec.name}.json/fields/${field}/pattern: ${(error as Error).message}`, sqlHint('2201B'), { location: { file: `models/${spec.name}.json`, pointer: `/fields/${field}/pattern` } }));
      }
    }
  }
  if (problems.length) return { problems, tests: none };
  for (const chunk of plan.chunks) {
    try {
      await client.query('BEGIN');
      await client.query(chunk.sql.join('\n'));
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      const e = error as { code?: string; message: string };
      problems.push(problem('model_sql_failed', `models/${chunk.model}.json: ${e.message}`, sqlHint(e.code), { location: { file: `models/${chunk.model}.json` } }));
    }
  }
  if (problems.length || !plan.specs.length) return { problems, tests: none };
  const result = await runModelTests(client, plan.specs);
  return { problems: result.problems, tests: { passed: result.passed, failed: result.problems.length } };
}
