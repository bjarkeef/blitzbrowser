import * as fs from 'fs';

/**
 * Kills a process and everything below it with SIGKILL. A process group isn't
 * enough: puppeteer starts Chrome in a group of its own. The children are
 * listed again after each round, for any that were started meanwhile.
 */
export function killProcessTree(root_pid: number) {
  for (let round = 0; round < 3; round++) {
    // The root goes last: until then it adopts the orphans (tini -s), which
    // keeps them below it.
    const children = listDescendants(root_pid);

    if (children.length === 0) {
      break;
    }

    children.forEach(kill);
  }

  kill(root_pid);
}

function kill(pid: number) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

export function listDescendants(root_pid: number): number[] {
  const children_by_parent = new Map<number, number[]>();

  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }

    try {
      // "pid (name) state ppid ...": the name can hold spaces and brackets.
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      const [state, parent] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');

      if (state === 'Z') {
        continue;
      }

      const siblings = children_by_parent.get(Number(parent)) ?? [];
      siblings.push(Number(entry));
      children_by_parent.set(Number(parent), siblings);
    } catch {
      // Exited while we were reading.
    }
  }

  const descendants: number[] = [];
  const queue = [root_pid];

  while (queue.length > 0) {
    for (const pid of children_by_parent.get(queue.shift()) ?? []) {
      descendants.push(pid);
      queue.push(pid);
    }
  }

  return descendants;
}

/** Kills whatever still runs on a profile folder, e.g. a Chrome whose supervisor crashed. */
export function killProcessesUsing(folder: string) {
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) {
      continue;
    }

    try {
      if (fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').includes(folder)) {
        kill(Number(entry));
      }
    } catch {
      // Exited while we were reading.
    }
  }
}
