#!/usr/bin/env bash
# Amazon EG via WARP (usque) probe v2 — measures egress reality from the Actions runner:
# N identity registrations + distinct egress IPs, desktop-vs-mobile-vs-category reachability,
# mobile pagination mechanism, impit-through-WARP desktop test, and the MAX SAFE PACE per IP
# (escalating pace steps until first block/captcha; safe pace = last fully clean step).
# No login, no captcha solving: any captcha/Robot-Check page stops that channel immediately.
set -u
USQUE=/tmp/usque-bin/usque
OUT=$PWD/probe-out; mkdir -p "$OUT"
IDENTITIES=${IDENTITIES:-8}
UA='Mozilla/5.0 (Linux; Android 13; SM-A705FN) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36'
DUA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
BASE_PORT=40000

start_identity() { # $1 = index
  local port=$((BASE_PORT + $1 - 1)) dir="/tmp/usque-id$1"; mkdir -p "$dir"
  if ! (cd "$dir" && "$USQUE" register -a -c config.json >"$OUT/register$1.log" 2>&1); then
    echo "identity $1: register FAILED: $(tail -2 "$OUT/register$1.log" | tr '\n' ' ')"; return 1
  fi
  (cd "$dir" && nohup "$USQUE" socks -c config.json -p "$port" >"$OUT/usque$1.log" 2>&1 &)
  local ok=''
  for i in $(seq 1 25); do
    if curl -s --max-time 5 -x "socks5h://127.0.0.1:$port" https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null | grep -q '^warp=on'; then ok=1; break; fi
    sleep 1
  done
  local trace; trace=$(curl -s --max-time 10 -x "socks5h://127.0.0.1:$port" https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null)
  echo "identity $1 port $port warp=${ok:-FAIL}: $(echo "$trace" | grep -E '^(ip|warp|loc)=' | tr '\n' ' ')"
}

count() { grep -o "$1" "$2" 2>/dev/null | wc -l; }
fetch() { # $1=port $2=url $3=outfile $4=ua
  curl -s --max-time 30 -x "socks5h://127.0.0.1:$1" -A "$4" -H 'accept-language: en-US,en;q=0.9,ar;q=0.8' -o "$3" -w '%{http_code}' "$2" 2>/dev/null || echo 000
}
report() { # $1=label $2=status $3=file
  echo "$1: status=$2 bytes=$(stat -c%s "$3" 2>/dev/null || echo 0) asins=$(count 'data-asin' "$3") priceWhole=$(count 'a-price-whole' "$3") EGP=$(count 'EGP' "$3") captcha=$(count -i 'captcha\|Robot Check\|Enter the characters' "$3")"
}

echo "=== registering $IDENTITIES identities ==="
for i in $(seq 1 "$IDENTITIES"); do start_identity "$i"; sleep 1; done
P1=$BASE_PORT

echo '--- channel probes (identity 1) ---'
st=$(fetch $P1 'https://www.amazon.eg/s?k=iphone' "$OUT/desktop-curl.html" "$DUA"); report 'desktop /s curl' "$st" "$OUT/desktop-curl.html"
sleep 3
st=$(fetch $P1 'https://www.amazon.eg/gp/aw/s?k=iphone' "$OUT/mobile-p1.html" "$UA"); report 'mobile /gp/aw/s p1' "$st" "$OUT/mobile-p1.html"

echo '--- pagination: next-page hrefs in mobile p1 ---'
grep -o 'href="[^"]*"' "$OUT/mobile-p1.html" 2>/dev/null | grep -iE 'page=|next' | head -8 || echo '(none found)'
NEXT=$(grep -o 'href="[^"]*"' "$OUT/mobile-p1.html" 2>/dev/null | grep -iE 'page=2' | head -1 | sed 's/^href="//; s/"$//; s/&amp;/\&/g')
if [ -n "${NEXT:-}" ]; then
  case "$NEXT" in http*) NURL="$NEXT";; /*) NURL="https://www.amazon.eg$NEXT";; *) NURL="https://www.amazon.eg/$NEXT";; esac
  echo "next url: $NURL"
  sleep 3
  st=$(fetch $P1 "$NURL" "$OUT/mobile-p2.html" "$UA"); report 'mobile p2 via next-href' "$st" "$OUT/mobile-p2.html"
  grep -o 'data-asin="[^"]*"' "$OUT/mobile-p1.html" | sort -u > "$OUT/asins-p1.txt"
  grep -o 'data-asin="[^"]*"' "$OUT/mobile-p2.html" | sort -u > "$OUT/asins-p2.txt"
  echo "asins p1=$(wc -l < "$OUT/asins-p1.txt") p2=$(wc -l < "$OUT/asins-p2.txt") overlap=$(comm -12 "$OUT/asins-p1.txt" "$OUT/asins-p2.txt" | wc -l)"
else
  echo 'no page=2 href found — trying naive page=2 param for contrast'
  sleep 3
  st=$(fetch $P1 'https://www.amazon.eg/gp/aw/s?k=iphone&page=2' "$OUT/mobile-p2-naive.html" "$UA"); report 'mobile p2 naive page=2' "$st" "$OUT/mobile-p2-naive.html"
fi

echo '--- category browse ---'
NODE=$(grep -o '/b?node=[0-9]*' "$OUT/mobile-p1.html" 2>/dev/null | head -1 | grep -o '[0-9]*')
if [ -n "${NODE:-}" ]; then
  sleep 3
  st=$(fetch $P1 "https://www.amazon.eg/b?node=$NODE" "$OUT/category.html" "$UA"); report "category /b?node=$NODE" "$st" "$OUT/category.html"
else echo 'no /b?node= link in mobile p1'; fi

echo '--- impit desktop /s through WARP ---'
node probe/impit-warp.mjs $P1 2>&1 | tee "$OUT/impit-desktop.txt" || echo 'impit test failed'

if [ "${ESCALATE:-1}" = 1 ]; then
echo '--- max safe pace per IP: escalation on identity 1 (20 req/step, mobile search) ---'
KW=(iphone samsung laptop shoes watch headphones tv fridge washing machine air fryer perfume sneakers)
SAFE_PACE=''
for pace in 2500 2000 1500 1000 750 500; do
  ok=0; bad=0; asinsum=0; t0=$(date +%s%3N)
  for i in $(seq 1 20); do
    kw=${KW[$(( (i-1) % ${#KW[@]} ))]}
    q=$(echo "$kw" | sed 's/ /+/g')
    st=$(fetch $P1 "https://www.amazon.eg/gp/aw/s?k=$q" "$OUT/esc.html" "$UA")
    a=$(count 'data-asin' "$OUT/esc.html"); c=$(count -i 'captcha\|Robot Check\|Enter the characters' "$OUT/esc.html")
    if [ "$st" = 200 ] && [ "$c" = 0 ]; then ok=$((ok+1)); asinsum=$((asinsum+a)); else bad=$((bad+1)); echo "  pace=${pace}ms req $i kw=$kw status=$st asins=$a captcha=$c"; fi
    if [ "$c" != 0 ]; then echo "  CAPTCHA at pace=${pace}ms — stopping escalation"; break 2; fi
    sleep "$(awk "BEGIN{print $pace/1000}")"
  done
  t1=$(date +%s%3N); el=$((t1-t0))
  rate=0; [ "$el" -gt 0 ] && rate=$(( asinsum * 3600000 / el ))
  echo "pace=${pace}ms ok=$ok bad=$bad asins=$asinsum elapsed_ms=$el => ~${rate}/h per IP"
  if [ "$bad" = 0 ] && [ "$ok" = 20 ]; then SAFE_PACE=$pace; else echo "  first dirty step at ${pace}ms — safe pace stays ${SAFE_PACE:-none}"; break; fi
done
echo "SAFE_PACE_MS=${SAFE_PACE:-none}"

if [ -n "$SAFE_PACE" ] && [ "$IDENTITIES" -ge 2 ]; then
  echo "--- control: identity 2 at safe pace ${SAFE_PACE}ms (10 req) ---"
  ok=0; bad=0
  for i in $(seq 1 10); do
    kw=${KW[$(( (i-1) % ${#KW[@]} ))]}; q=$(echo "$kw" | sed 's/ /+/g')
    st=$(fetch $((BASE_PORT+1)) "https://www.amazon.eg/gp/aw/s?k=$q" "$OUT/ctl.html" "$UA")
    c=$(count -i 'captcha\|Robot Check\|Enter the characters' "$OUT/ctl.html")
    if [ "$st" = 200 ] && [ "$c" = 0 ]; then ok=$((ok+1)); else bad=$((bad+1)); echo "  ctl req $i status=$st captcha=$c"; fi
    sleep "$(awk "BEGIN{print $SAFE_PACE/1000}")"
  done
  echo "control identity2: ok=$ok bad=$bad"
fi
fi
echo '--- noon via WARP (identity 1) ---'
st=$(fetch $P1 'https://www.noon.com/egypt-en/search/?q=iphone' "$OUT/noon-curl.html" "$DUA")
echo "noon egypt-en curl: status=$st bytes=$(stat -c%s "$OUT/noon-curl.html" 2>/dev/null || echo 0) EGP=$(count 'EGP' "$OUT/noon-curl.html") AED=$(count 'AED' "$OUT/noon-curl.html") cards=$(count 'plp-product-box' "$OUT/noon-curl.html")"
node probe/impit-noon.mjs $P1 2>&1 | tee "$OUT/impit-noon.txt" || echo 'impit noon test failed'
echo '--- noon API hints in HTML ---'
grep -oE 'https://www\.noon\.com/_svc/[^" ]+' "$OUT/noon-curl.html" 2>/dev/null | sort -u | head -5 || true
grep -oE '"(apiUrl|baseUrl|endpoint)":"[^"]+"' "$OUT/noon-curl.html" 2>/dev/null | sort -u | head -5 || true
echo '=== PROBE COMPLETE ==='
