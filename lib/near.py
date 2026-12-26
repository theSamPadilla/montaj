"""The few of many spans that can meet a stretch of time, without a look at every one of them.

`cut` asks of each word which silence, which piece of sound and which item it meets. Asked by a scan over all of them
that is the square of a talk's length: in two hours 17,000 words against 2,300 pieces, several times a call."""
from bisect import bisect_left, bisect_right
from itertools import accumulate

SLACK_S = 0.05                   # wider than any tolerance the callers' own tests allow


def near(spans):
    """look(a, b) -> the positions in `spans` [(start, end)], ascending, of every span that ends at a - SLACK_S or later
    and starts at b + SLACK_S or earlier; now and then of one more, never of one less. So a caller that puts its own
    test to these finds what it finds in a scan over all, in the same order. The spans may lie in any order, overlap
    or have no length. One without a time (NaN, from a transcript somebody else wrote) meets nothing."""
    order = sorted((n for n, s in enumerate(spans) if s[0] == s[0] and s[1] == s[1]), key=lambda n: spans[n][0])
    starts = [spans[n][0] for n in order]
    ends = list(accumulate((spans[n][1] for n in order), max))        # the latest end so far: it never falls

    def look(a, b):
        return sorted(order[bisect_left(ends, a - SLACK_S):bisect_right(starts, b + SLACK_S)])
    return look


def middles(words):
    """look(a, b) -> the positions in `words`, ascending, of those whose middle lies in [a, b)."""
    mids = sorted((mid, n) for n, w in enumerate(words) if (mid := (w.start + w.end) / 2) == mid)

    def look(a, b):
        return sorted(n for _, n in mids[bisect_left(mids, (a,)):bisect_left(mids, (b,))])
    return look
