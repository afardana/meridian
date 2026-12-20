import datetime as dt,re
def ts(s):
    s=s.replace('Z','+00:00')
    m=re.match(r'(.*T\d\d:\d\d:\d\d)(\.\d+)?(.*)$',s)
    frac=m.group(2) or ''
    if frac: frac=(frac+'000000')[:7]
    return dt.datetime.fromisoformat(m.group(1)+frac+(m.group(3) or '+00:00')).timestamp()
