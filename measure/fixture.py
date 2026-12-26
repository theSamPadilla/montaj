"""The one line of the Python tests' repair that this test file needs on Windows: a path put into JSON text."""
p = "after/tests/steps/test_speech_text.py"
s = open(p, encoding="utf-8", newline="").read()
a = '.replace("/FIXTURE", str(d))'
assert s.count(a) == 1
open(p, "w", encoding="utf-8", newline="").write(s.replace(a, '.replace("/FIXTURE", json.dumps(str(d))[1:-1])'))
