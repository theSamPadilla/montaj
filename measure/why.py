"""usage: why.py <checkout> <test name pattern>   Runs the tests with that name; where a picture is turned away for lacking something it prints what was looked for, and the picture."""
import os, re, subprocess, sys

render = os.path.join(os.path.abspath(sys.argv[1]), "montaj_assets", "render")
path = os.path.join(render, "caption-sheet.js")
text = open(path, encoding="utf8", newline="").read()
old = "    if (places ? places.some((place) => !ink(...place.map(px))) : first < end) throw"
assert text.count(old) == 1
new = """    if (places ? places.some((place) => !ink(...place.map(px))) : first < end) {
      console.log(`WHY ${job.id} copies ${from} to ${to}, strip ${strip}, places ${places?.length}, drawn ${first} to ${end}`)
      for (const place of places ?? []) if (!ink(...place.map(px))) console.log(`WHY missing ${place.map((v) => v.toFixed(1))} | anything on these rows ${ink(px(place[0]), px(place[1]))}`)
      console.log('WHY ' + JSON.stringify(await page.evaluate(() => { const out = [], range = document.createRange(), nodes = document.createTreeWalker(document.getElementById('caption-sheet')); while (nodes.nextNode()) { const n = nodes.currentNode; if (n.firstChild || !n.data) continue; range.selectNode(n); const s = getComputedStyle(n.parentElement); out.push([n.data, [...range.getClientRects()].map((r) => [r.left, r.top, r.width, r.height].map((v) => +v.toFixed(1))), s.fontSize, s.fontFamily, s.visibility, s.opacity, s.color]) } return out })))
      png.toString('base64').match(/.{1,3000}/g).forEach((x, i) => console.log(`PICTURE ${job.id}-${from} ${i} ${x}`))
    }
""" + old
open(path, "w", encoding="utf8", newline="").write(text.replace(old, new))
r = subprocess.run(["node", "--test", "--test-reporter=spec", f"--test-name-pattern={sys.argv[2]}", "test/caption-sheet.integration.test.mjs"], cwd=render)
subprocess.run(["bash", "-c", "fc-match :lang=he; fc-list :lang=he family | sort -u | head -20; fc-match 'Bebas Neue:lang=he'"], cwd=render)
