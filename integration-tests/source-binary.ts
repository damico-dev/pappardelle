// This checkout run from its sources, in place of an installed binary.

import path from 'node:path';

export const projectRoot = path.resolve(import.meta.dir, '..');

const entry = (file: string) => path.join(projectRoot, 'source', file);

/** A shell script's body that runs this checkout as the pappardelle binary. */
export const SOURCE_BINARY = `case "$1" in
--internal-state) shift; set -- '${entry('state-cli.ts')}' "$@" ;;
--internal-runtime) shift; set -- '${entry('runtime-cli.ts')}' "$@" ;;
--internal-status-monitor) shift; set -- '${entry('program-status-monitor-cli.ts')}' "$@" ;;
--internal-codex-daemon) shift; set -- '${entry('codex-daemon-cli.ts')}' "$@" ;;
*) set -- '${entry('cli.tsx')}' "$@" ;;
esac
exec '${process.execPath}' --no-env-file --config=/dev/null "$@"`;
