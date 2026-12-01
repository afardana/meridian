# Declined-set skips: how many "identical candidate set declined ... skipping LLM re-ask" events
# really had the same candidates?  READ-ONLY.  Prints aggregates only: counts and percentages per
# day and in total.  No raw log line, pool address, token / pair name, wallet, URL or signature is
# printed (names are only compared in memory).  No network, no file written.
# Run on the VM:   python3 - < 2026-12-01-efficiency-fingerprint-skips.py
#
# RUN IN PRODUCTION 2026-12-01 (14 log files, days 11-25 | 11-26 | 11-27 | 11-28): skips 2 | 12 | 52 | 2 (68);
# a declined cycle found before every one; no trigger line in 56; trigger pool named in the declined cycle in
# all 12 that had one; printed age matched 68/68; estimated sizes equal 68/68; skipping-cycle size 1: 52, 2: 16.
# NOTE: the "skips" row counts ONLY "identical candidate set declined" lines; [VERDICT_CACHE] skips are
# excluded (an earlier hand count of 38 and 60 for 11-26 and 11-27 had included those: 26 and 8).
#
# BACKGROUND.  Until the fix of 2026-12-01 the fingerprint behind that skip was
# passing.map((p) => p.pool).sort().join(",") with p.pool a candidate OBJECT ("[object Object],..."),
# i.e. only the NUMBER of passing candidates was compared.  This script measures how often a skip
# happened where the sets could have differed.
#
# WHAT THE LOGS CAN AND CANNOT TELL (read from the code at fad66a6, the commit production logs
# were written by, plus the wording of the L1 commit 01d1ce1, which logs the same lines):
#   The identities of the PASSING candidates of a cycle are NOT logged anywhere before the skip
#   point.  Nothing in a skipped cycle lists the pools.  So "the skipping cycle's set equals the
#   declined cycle's set" CANNOT be decided from the logs, and this script does not claim to.
#   What it can count (each is an estimate or an indicator, labelled as such below):
#     - skips per day; whether a declined cycle can be found before each one; whether the age the
#       skip line prints ("declined Nm ago") matches the time since that declined cycle;
#     - the SIZE of the passing set of both cycles, estimated as  admitted - drops  (see 3 and 4
#       below).  Under the bug a skip always has equal sizes, so this validates the reading, it
#       does not separate same from different;
#     - an indicator of difference (lower bound only): the pool that TRIGGERED the skipping cycle
#       (the [Opportunity] line right before it) is not named anywhere in the declined cycle (its
#       own trigger or its "NO DEPLOY ... REJECTED" answer text, which lists "top candidate
#       names", not necessarily all).  "Not named" is NOT proof of a different set;
#       "named" is consistent with the same set and proves nothing either.
# LOG STATEMENTS RELIED ON (file:line at fad66a6; message template; what it carries):
#   index.js:2104  [CRON]    "Starting screening cycle [model: <id>]"     cycle start; no pools
#   index.js:3819  [CRON]    "[Opportunity] <pair name> degen <n> >= <n>... - triggering screening
#                             deploy decision"   the ONE pool that triggered an opportunity cycle
#   tools/screening.js:866  [SCREENING] "funnel[rank]: universe=<n> -> safety=<n> -> gates=<n> ->
#                             admitted=<n>"   COUNTS only; may precede "Starting" (shared fetch)
#   index.js:2187,2192 [SCREENING] "Skipping <pair> - launchpad ... / blocked launchpad (...)"
#   index.js:2199   [SCREENING] "Bot-holder filter: dropped <pair> - bots ..."
#   index.js:2206   [SCREENING] "[RUG_FILTER] reject <pair>: ..."  (only "reject", not "would-reject")
#   index.js:2214   [SCREENING] "[CRI_SHADOW] reject <pair>: ..."  (same)
#                             these four name pools REMOVED from the admitted set; counted, not
#                             compared (their pools are not in the passing set).
#   index.js:2476   [CRON]    "Screening: identical candidate set declined <N>m ago - skipping LLM
#                             re-ask (<M>m cooldown left)"   THE SKIP EVENT (L1 logs the same text)
#   index.js:2507   [CRON]    "[VERDICT_CACHE] all <n> candidate(s) carry a fresh NO-DEPLOY verdict"
#                             other skip kind, counted separately, not analysed
#   index.js:2638   [CRON]    "Screening: model returned no tool call - no action this cycle"
#                             a declined cycle (the fingerprint is stored on it too)
#   agent.js:472-473 [AGENT]  "Final answer reached" then the answer text (multi-line, continuation
#                             lines have no timestamp): a screening decline is the text containing
#                             "NO DEPLOY" / "REJECTED <short flat list of top candidate names>";
#                             the only place pool NAMES of the evaluated set appear (text, partial)
#   tools/dlmm.js:1375 [DEPLOY] "SUCCESS - <n> tx(s)..."   a deploy (a screening deploy clears the
#                             stored fingerprint; a manual one does not - not told apart, flagged)
#   index.js:280    [STARTUP] "DLMM LP Agent starting..."   restart (the stored fingerprint is lost)
# CYCLE DEFINITION.  A cycle starts at its "Starting screening cycle" line and ends at the first of:
#   its skip line, its decline (NO DEPLOY answer / no-tool line), the next "Starting" line, a restart.
#   The estimate of a cycle's passing size = the admitted= of the last funnel[rank] line seen since
#   the end of the previous cycle (at most 600 s old) minus the named drops inside the cycle; unknown
#   when no such funnel line exists (a reused candidate fetch logs none).  Top-Performer / steady
#   additions are inside admitted=.  Treat the sizes as estimates.
import re, glob, os, collections, datetime as dt

LOGS = sorted(glob.glob(os.environ.get('MERIDIAN_LOG_GLOB', '/opt/meridian/logs/agent-2026-1[12]-*.log')))[-14:]
TS = re.compile(r'^\[(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+)[+-]\d\d:\d\d\] \[([A-Z_]+)\] (.*)$')

recs = []                                   # (t, tag, msg) with continuation lines joined into msg
for f in LOGS:
    last = None
    for line in open(f, errors='replace'):
        line = line.rstrip('\n')
        m = TS.match(line)
        if m:
            last = [dt.datetime.fromisoformat(m.group(1)), m.group(2), m.group(3)]
            recs.append(last)
        elif last is not None:
            last[2] += '\n' + line

SKIP = re.compile(r'^Screening: identical candidate set declined (\d+)m ago')
OPP = re.compile(r'^\[Opportunity\] (.+?) degen ')
FUN = re.compile(r'funnel\[rank\]: .*admitted=(\d+)')
DROP = re.compile(r'^(Skipping .+ \u2014 (launchpad|blocked launchpad)|Bot-holder filter: dropped |\[RUG_FILTER\] reject |\[CRI_SHADOW\] reject )')

def day(t): return t.strftime('%Y-%m-%d')
def est(admitted, drops): return None if admitted is None else max(0, admitted - drops)
def sizebin(n): return 'unknown' if n is None else ('1' if n == 1 else '2' if n == 2 else '3+')

per = collections.defaultdict(collections.Counter)      # day -> counters
sizes = collections.defaultdict(collections.Counter)    # day -> size bin of the skipping cycle
other_kinds = collections.Counter()

cur = None; last_declined = None; last_funnel = None; last_opp = None
prev_end = None; deploys = 0; i = 0
def close_cycle(t):
    global cur, prev_end
    if cur is not None: prev_end = t
    cur = None
def funnel_for(cyc, upto):
    # last funnel[rank] since the end of the previous cycle, <= 600 s before `upto`
    if last_funnel and (prev_end is None or last_funnel[0] >= prev_end) and 0 <= (upto - last_funnel[0]).total_seconds() <= 600:
        return last_funnel[1]
    return None

while i < len(recs):
    t, tag, msg = recs[i]; i += 1
    if tag == 'STARTUP' and msg.startswith('DLMM LP Agent starting'):
        close_cycle(t); last_declined = None; last_funnel = None; last_opp = None; continue
    if tag == 'SCREENING':
        m = FUN.search(msg)
        if m: last_funnel = (t, int(m.group(1)))
        elif cur is not None and DROP.match(msg): cur['drops'] += 1
        continue
    if tag == 'DEPLOY' and msg.startswith('SUCCESS'):
        deploys += 1; continue
    if tag != 'CRON' and tag != 'AGENT': continue
    if tag == 'CRON':
        m = OPP.match(msg)
        if m: last_opp = (t, m.group(1).strip().lower()); continue
        if msg.startswith('Starting screening cycle'):
            close_cycle(t)
            trig = last_opp[1] if last_opp and 0 <= (t - last_opp[0]).total_seconds() <= 15 else None
            cur = {'t0': t, 'drops': 0, 'trigger': trig}
            continue
        m = SKIP.match(msg)
        if m and cur is not None:
            d = day(t); c = per[d]; c['skips'] += 1
            sS = est(funnel_for(cur, t), cur['drops']); sizes[d][sizebin(sS)] += 1
            D = last_declined
            if D is None:
                c['undeterminable: no declined cycle found before it in these logs (or a restart in between)'] += 1
            else:
                c['declined cycle found'] += 1
                real = (t - D['t_end']).total_seconds() / 60.0
                if abs(real - int(m.group(1))) <= 2.5: c['printed age matches the time since the declined cycle (+-2.5 min)'] += 1
                else: c['printed age does NOT match the declined cycle found'] += 1
                if D['deploys'] != deploys: c['a deploy happened between (a screening deploy would have cleared the fingerprint)'] += 1
                if sS is None or D['size'] is None: c['sizes: not both estimable'] += 1
                elif sS == D['size']: c['sizes: estimated passing sizes equal'] += 1
                else: c['sizes: estimated passing sizes DIFFER (contradicts the count-only reading, or estimate off)'] += 1
                trig = cur['trigger']
                if trig is None: c['indicator: skipping cycle has no [Opportunity] trigger line'] += 1
                elif trig == D['trigger'] or trig in D['text']: c['indicator: trigger pool is named in the declined cycle (consistent with the same set)'] += 1
                else: c['indicator: trigger pool is NOT named in the declined cycle (possible different set; not proof)'] += 1
            close_cycle(t); continue
        if msg.startswith('[VERDICT_CACHE] all '):
            other_kinds[day(t)] += 1; close_cycle(t); continue
        if msg.startswith('Screening: model returned no tool call') and cur is not None:
            last_declined = {'t_end': t, 'size': est(funnel_for(cur, t), cur['drops']), 'trigger': cur['trigger'], 'text': '', 'deploys': deploys}
            close_cycle(t); continue
    if tag == 'AGENT' and msg.startswith('Final answer reached') and cur is not None and i < len(recs) and recs[i][1] == 'AGENT':
        text = recs[i][2]
        if re.search(r'NO\s+DEPLOY', text, re.I):
            last_declined = {'t_end': t, 'size': est(funnel_for(cur, t), cur['drops']), 'trigger': cur['trigger'], 'text': text.lower(), 'deploys': deploys}
            close_cycle(t)

days = sorted(per)
def row(label, key_or_fn):
    vals = [key_or_fn(per[d]) for d in days]
    print('  %-98s %s  total=%d' % (label[:98], ' '.join('%5d' % v for v in vals), sum(vals)))
print('Declined-set skips in %d log file(s). Names are never printed; sizes are estimates (admitted - named drops).' % len(LOGS))
if not days:
    print('no "identical candidate set declined" lines found'); raise SystemExit
print('  %-98s %s' % ('day', ' '.join(d[5:] for d in days)))
row('skips ("identical candidate set declined ... skipping LLM re-ask")', lambda c: c['skips'])
keys = sorted({k for d in days for k in per[d] if k != 'skips'})
for k in keys: row(k, lambda c, k=k: c[k])
print('  passing-set size of the SKIPPING cycle (estimate), share of all skips:')
tot = sum(per[d]['skips'] for d in days)
for b in ('1', '2', '3+', 'unknown'):
    n = sum(sizes[d][b] for d in days)
    print('    size %-8s %5d  (%.0f%%)' % (b, n, 100.0 * n / tot if tot else 0))
print('  [VERDICT_CACHE] all-cached skips (other kind, not analysed): ' + ', '.join('%s=%d' % (d[5:], n) for d, n in sorted(other_kinds.items())))
print('NOT DETERMINABLE from these logs: whether the skipping cycle\'s passing set was the SAME as the declined cycle\'s -')
print('the passing pools are not logged. Use the indicator rows as a lower bound only.')
