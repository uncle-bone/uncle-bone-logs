// Rebuilds web/public/sample-report.json from server/sample/shadowfang-keep.txt
// with the current parser. The Worker serves this file as the sample run.
// Usage: node scripts/build-sample-report.mjs
import fs from 'node:fs'
import path from 'node:path'
import { parseLog } from '../server/parse.js'

const ROOT = process.cwd()
const logFile = path.join(ROOT, 'server', 'sample', 'shadowfang-keep.txt')
const outFile = path.join(ROOT, 'web', 'public', 'sample-report.json')

const report = parseLog(fs.readFileSync(logFile, 'utf8'))
const out = {
  ...report,
  id: 'sample-shadowfang',
  fileName: 'WoWCombatLog-Shadowfang-Keep.txt',
  uploadedAt: 1797540000000,
  isSample: true,
}
fs.writeFileSync(outFile, JSON.stringify(out))
const f = out.fights.find((x) => x.kind === 'boss') || out.fights[0]
console.log(
  `Wrote ${path.relative(ROOT, outFile)}: ${out.fights.length} fights, ${(JSON.stringify(out).length / 1024).toFixed(0)} KB; ` +
    `sample fight has ${f.damageTaken?.length ?? 0} damage-taken rows, ${f.buffs?.length ?? 0} buff rows, ${f.interrupts?.length ?? 0} interrupts, ${f.dispels?.length ?? 0} dispels`,
)
