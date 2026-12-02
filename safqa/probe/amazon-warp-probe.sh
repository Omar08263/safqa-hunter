#!/usr/bin/env bash
# Amazon EG via WARP (usque) probe — measures egress reality from the Actions runner:
# identity registration, per-identity egress IP, desktop-vs-mobile-vs-category reachability,
# mobile pagination mechanism, impit-through-WARP desktop test, sustainable per-IP pace.
# No login, no captcha solving: any captcha/Robot-Check page stops that channel immediately.
set -u
USQUE=/tmp/usque-bin/usque
OUT=probe-out; mkdir -p "$OUT"
IDENTITIES=${IDENTITIES:-2}; PACE_MS=${PACE_MS:-2500}; REQUESTS=${REQUESTS:-30}
UA='Mozilla/5.0 (Linux; Android 13; SM-A705FN) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36'
DUA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

start_identity() { # $1 = index, $2 = port
  local dir="/tmp/usque-id$1"; mkdir -p "$dir"
  (cd "$dir" && "$USQUE" register >/dev/null 2>&1) || { echo "identity $1: register FAILED"; return 1; }
  (cd "$dir" && nohup "$USQUE" socks -p "$2" >"$OUT/usque$1.log" 2>&1 &)
  for i in $(seq 1 20); do curl -s --max-time 5 -x "socks5h://127.0.0.1:$2" https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null | grep -q '^warp=on' && break; sleep 1; done
  local trace; trace=$(curl -s --max-time 10 -x "socks5h://127.0.0.1:$2" https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null)
  echo "identity $1 port $2: $(echo "$trace" | grep -E '^(ip|warp|loc)=' | tr '\n' ' ')"
}

count() { grep -o "$1" "$2" 2>/dev/null | wc -l; }
fetch() { # $1=port $2=url $3=outfile $4=ua
  curl -s --max-time 30 -x "socks5h://127.0.0.1:$1" -A "$4" -H 'accept-language: en-US,en;q=0.9,ar;q=0.8' -o "$3" -w '%{http_code}' "$2" 2>/dev/null || echo 000
}
report() { # $1=label $2=status $3=file
  echo "$1: status=$2 bytes=$(stat -c%s "$3" 2>/dev/null || echo 0) asins=$(count 'data-asin' "$3") priceWhole=$(count 'a-price-whole' "$3") EGP=$(count 'EGP' "$3") captcha=$(count -i 'captcha\|Robot Check\|Enter the characters' "$3")"
}

P1=40000
start_identity 1 $P1
if [ "$IDENTITIES" -ge 2 ]; then start_identity 2 40001; fi

echo '--- channel probes (identity 1) ---'
st=$(fetch $P1 'https://www.amazon.eg/s?k=iphone' "$OUT/desktop-curl.html" "$DUA"); report 'desktop /s curl' "$st" "$OUT/desktop-curl.html"
sleep 3
st=$(fetch $P1 'https://www.amazon.eg/gp/aw/s?k=iphone' "$OUT/mobile-p1.html" "$UA"); report 'mobile /gp/aw/s p1' "$st" "$OUT/mobile-p1.html"

echo '--- pagination: next-page hrefs in mobile p1 ---'
grep -o 'href="[^"]*"' "$OUT/mobile-p1.html" | grep -iE 'page=|next' | head -8 || echo '(none found)'
NEXT=$(grep -o 'href="[^"]*"' "$OUT/mobile-p1.html" | grep -iE 'page=2' | head -1 | sed 's/^href="//; s/"$//; s/&amp;/\&/g')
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
NODE=$(grep -o '/b?node=[0-9]*' "$OUT/mobile-p1.html" | head -1 | grep -o '[0-9]*')
if [ -n "${NODE:-}" ]; then
  sleep 3
  st=$(fetch $P1 "https://www.amazon.eg/b?node=$NODE" "$OUT/category.html" "$UA"); report "category /b?node=$NODE" "$st" "$OUT/category.html"
else echo 'no /b?node= link in mobile p1'; fi

echo '--- impit desktop /s through WARP ---'
node probe/impit-warp.mjs $P1 2>&1 | tee "$OUT/impit-desktop.txt" || echo 'impit test failed'

echo "--- rate probe: $REQUESTS mobile searches, pace ${PACE_MS}ms, identity 1 ---"
KW=(iphone samsung laptop shoes watch headphones tv fridge washing machine air fryer perfume sneakers)
ok=0; blocked=0; t0=$(date +%s%3N)
for i in $(seq 1 "$REQUESTS"); do
  kw=${KW[$(( (i-1) % ${#KW[@]} ))]}
  q=$(echo "$kw" | sed 's/ /+/g')
  st=$(fetch $P1 "https://www.amazon.eg/gp/aw/s?k=$q" "$OUT/rate-$i.html" "$UA")
  a=$(count 'data-asin' "$OUT/rate-$i.html"); c=$(count -i 'captcha\|Robot Check\|Enter the characters' "$OUT/rate-$i.html")
  echo "req $i kw=$kw status=$st asins=$a captcha=$c"
  if [ "$st" = 200 ] && [ "$c" = 0 ]; then ok=$((ok+1)); else blocked=$((blocked+1)); fi
  if [ "$c" != 0 ]; then echo 'CAPTCHA — stopping rate probe (no solving, by rule)'; break; fi
  if [ "$blocked" -ge 2 ]; then echo 'two blocked responses — stopping rate probe'; break; fi
  sleep "$(awk "BEGIN{print $PACE_MS/1000}")"
done
t1=$(date +%s%3N)
echo "rate probe done: ok=$ok blocked=$blocked elapsed_ms=$((t1-t0))"
echo '=== PROBE COMPLETE ==='
