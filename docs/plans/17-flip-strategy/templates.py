# Passive spot-template payoffs, no fees, bin step 100 (exploratory arithmetic only).
import math
bs=1.01
def bins(pct): return math.log(1+pct/100)/math.log(bs)
for name,dn,up in [("A (-40/+14)",-40,14),("B (-10/+64)",-10,64)]:
    nb=round(-bins(dn)) if dn<0 else 0; na=round(bins(up))
    # spot: equal SOL value per bin at entry (bins below hold SOL; bins above hold tokens worth the same SOL at entry price p=1)
    tot=nb+na; v=1/tot
    def value(a):  # active bin offset a (relative), price = bs**a ; value in SOL (token valued at current price)
        val=0
        for i in range(-nb,0):     # SOL bins below: converted to token at price bs**i when price falls below them
            val += v if a>i else v/bs**i*bs**a
        for i in range(1,na+1):    # token bins above: tokens v (at p=1 value) -> qty v; sold at bs**i if price rises above
            val += v*bs**i if a>i else v*bs**a
        return val
    print(name, f"bins below {-bins(dn) if dn<0 else 0:.1f} above {bins(up):.1f} -> {nb}+{na}+active, SOL share {nb/tot:.0%}")
    print("   value at exit below range: %.1f%%   at exit above range: %.1f%%   price -20%%: %.1f%%  price +10%%: %.1f%%" % (
        (value(-nb-1)-1)*100,(value(na+1)-1)*100,(value(round(math.log(0.8)/math.log(bs)))-1)*100,(value(round(math.log(1.1)/math.log(bs)))-1)*100))
