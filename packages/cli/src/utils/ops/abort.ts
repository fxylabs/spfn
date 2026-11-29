/**
 * How `spfn ops` ends a run on a failure it has words for: the words, exit 1.
 *
 * Its own module because every `spfn ops` subcommand prints through it, and
 * the sign-in that first needed it is only one of them.
 */

import chalk from 'chalk';

export function abort(err: unknown): never
{
    console.error(chalk.red(`❌ ${err instanceof Error ? err.message : String(err)}`));
    process.exit(1);
}
