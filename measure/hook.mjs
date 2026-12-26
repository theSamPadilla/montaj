// node --import hook.mjs <render.js> ...   Before an encode starts, the frames it is about to encode are counted out: one checksum
// each, from the very command line the engine built. They go to the file SUMS names, one line of JSON an encode.
import cp, { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join } from 'node:path'

const real = cp.spawn, file = process.env.SUMS
if (file) {
  cp.spawn = function (cmd, args, ...rest) {
    const g = Array.isArray(args) ? args.findIndex((a) => a === '-/filter_complex' || a === '-filter_complex') : -1
    if (g >= 0) {
      const i = args.indexOf('-map'), j = args.indexOf('-map', i + 1)
      const r = spawnSync(cmd, [...(process.env.ONE_THREAD ? ['-filter_complex_threads', '1'] : []), ...args.slice(0, i + 2), '-f', 'framemd5', '-', ...(j > 0 ? ['-map', args[j + 1], '-f', 'null', '-'] : [])], { encoding: 'utf8', maxBuffer: 1e9 })
      const out = args.at(-1)
      appendFileSync(file, JSON.stringify({
        out: join(basename(dirname(out)), basename(out)).replace(/\\/g, '/').replace(/^\.?[\w.-]*\.tmp-\w+\//, ''), status: r.status, err: r.status ? r.stderr.slice(-600) : '',
        graph: args[g] === '-filter_complex' ? args[g + 1] : readFileSync(args[g + 1], 'utf8'),
        sums: r.stdout.split('\n').filter((l) => l && l[0] !== '#').map((l) => l.split(',').at(-1).trim()),
      }) + '\n')
    }
    return real.call(this, cmd, args, ...rest)
  }
  syncBuiltinESMExports()
}
