#!/bin/sh
# rescue-grab.sh — 08:30 的兜底：主任务（07:45 启动）没抢到，才再冲一次
#
# 守卫条件（两个都必须满足才真冲）：
#   ① data/last-result.json 里没有「真实 SUCCESS」，**且**那条 SUCCESS 不是今天的目标日
#   ② 没有另一个 grab.js 进程还在跑（避免并发下单）
#
# ★ 目标日期同样用 --rel 2（T+2），与主任务口径一致；不写死日期。
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
export NODE_OPTIONS=--max-old-space-size=192
ROOT=/root/blcu
cd "$ROOT" || exit 1
REL_DAYS="${REL_DAYS:-2}"
# ── ★ 2026-11-11：兜底也必须读菜单里的「定时抢设置」，而且必须严格模式 ──────────
#   事故：07:45 主任务被平台 500 打死，08:30 兜底脚本既不读 data/timed.txt、又允许兜底，
#   于是把当天仅剩的 08:00-10:00 买了下来（11/09 还买过 21:00-22:00）。这里改成与
#   run-grab.sh 完全同源：timed.txt=priority → 用 data/priority.txt；=window → 只抢那段；
#   并且一律带 --strict —— 优先级里凑不出就空手，不再「凑合抢一个」。
TIME_ARGS=""
TIME_NOTE="config 里的偏好"
if [ -f "$ROOT/data/timed.txt" ]; then
  TM=$(head -n 1 "$ROOT/data/timed.txt" | tr -d '\r')
  case "$TM" in
    priority*)
      if [ -f "$ROOT/data/priority.txt" ]; then
        PRIO=$(tr -d '\r' < "$ROOT/data/priority.txt" | awk 'NF { printf "%s%s", sep, $0; sep = "," }')
        if [ -n "$PRIO" ]; then
          TIME_ARGS="--priority $PRIO"
          TIME_NOTE="按优先级顺序：$PRIO（严格，不兜底）"
        fi
      fi
      ;;
    window*)
      W=$(echo "$TM" | sed 's/^window[[:space:]]*//')
      if [ -n "$W" ]; then
        TIME_ARGS="--window $W"
        TIME_NOTE="只抢 ${W}（严格模式）"
      fi
      ;;
  esac
fi

# ── 「这一次的临时优先级」同样生效（与 run-grab.sh 同源）──────────────────
if [ -f "$ROOT/data/mode.txt" ] && [ "$(head -n 1 "$ROOT/data/mode.txt" | tr -d '\r')" = "once" ] \
   && [ -f "$ROOT/data/once-priority.txt" ]; then
  ONCE=$(tr -d '\r' < "$ROOT/data/once-priority.txt" | awk 'NF { printf "%s%s", sep, $0; sep = "," }')
  if [ -n "$ONCE" ]; then
    TIME_ARGS="--priority $ONCE"
    TIME_NOTE="这一次的优先级：$ONCE（严格模式）"
  fi
fi
M="$ROOT/data/last-result.json"
LOG="$ROOT/logs/cron-$(date +%Y%m%d-%H%M%S)-rescue.log"

{
  echo "=== $(date '+%F %T') 兜底检查 ==="
  # ★ 2026-11-11：只看「有没有 SUCCESS」不够 —— 主任务若被重启/掉电打断、没来得及写
  #   ERROR 标记，marker 里留的是**上一次**（别的目标日）的 SUCCESS，兜底就会误判「已抢到」
  #   而空手退出。所以必须核对 marker.targetDate 是不是今天要抢的那一天。
  EXP_DATE=$(node -e 'const d=new Date(Date.now()+Number(process.argv[1])*864e5+8*3600e3);console.log(d.toISOString().slice(0,10))' "$REL_DAYS" 2>/dev/null || echo '')
  if [ -f "$M" ] && grep -q '"status": "SUCCESS"' "$M" 2>/dev/null && ! grep -q '"dryRun": true' "$M" 2>/dev/null; then
    M_DATE=$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).targetDate||"")}catch(e){console.log("")}' "$M" 2>/dev/null || echo '')
    if [ -z "$EXP_DATE" ] || [ "$M_DATE" = "$EXP_DATE" ]; then
      echo "主任务已真实 SUCCESS（目标日 ${M_DATE:-未知}），兜底退出"
      cat "$M"
      exit 0
    fi
    echo "marker 里的 SUCCESS 是旧目标日 ${M_DATE:-未知}，今天要抢的是 ${EXP_DATE} → 继续兜底"
  elif [ -f "$M" ] && grep -q '"status": "UNPAID"' "$M" 2>/dev/null; then
    echo "主任务锁到场地但没付款（UNPAID，订单已被平台作废）→ 继续兜底，换个时段再抢"
  fi
  if ps w 2>/dev/null | grep -q '[n]ode src/grab.js'; then
    echo "主任务进程仍在运行，兜底退出（避免重复下单）"
    exit 0
  fi
  # 主任务的锁还在且持有者活着 → 同样让位
  if [ -f "$ROOT/data/grab.lock/pid" ]; then
    HOLD=$(cat "$ROOT/data/grab.lock/pid" 2>/dev/null || echo '')
    if [ -n "$HOLD" ] && kill -0 "$HOLD" 2>/dev/null; then
      echo "主任务持有抢场锁（pid=$HOLD），兜底退出"
      exit 0
    fi
    echo "发现陈旧锁（pid=$HOLD 已不存在），清理后继续"
    rm -rf "$ROOT/data/grab.lock"
  fi
  echo "主任务未成功 → 开始兜底冲刺（目标 = 服务端今天 + ${REL_DAYS} 天）"
  echo "时段模式：$TIME_NOTE"
  node src/login.js --renew 2>&1 | tail -8
  echo "--- 兜底抢场 ---"
  # --now：放场时刻已过（08:00），没有等待的必要；抢的是别人退订后漏出来的空位。
  node src/grab.js --rel "$REL_DAYS" --expect 08:00-09:00 $TIME_ARGS --now --strict --post-watch 5 2>&1
  RC=$?
  echo "=== $(date '+%F %T') 兜底结束 rc=$RC ==="
} >> "$LOG" 2>&1

# 兜底是当天最后一枪：抢到就关开关；无论成败都清掉「这一次」的临时优先级
if [ "${RC:-1}" -eq 0 ]; then
  OK="$(node -e '
  try {
    const r = JSON.parse(require("fs").readFileSync("data/last-result.json", "utf8"));
    console.log(r.status === "SUCCESS" && r.paid === true && String(r.targetDate) === process.argv[1] ? "yes" : "no");
  } catch (e) { console.log("no"); }
  ' "${EXP_DATE:-}" 2>/dev/null)"
  if [ "$OK" = "yes" ]; then
    echo "=== 兜底抢到了 —— 自动关掉定时抢场 ===" >> "$LOG"
    sh "$ROOT/toggle.sh" off >/dev/null 2>&1
  fi
fi
node "$ROOT/state.js" mode-set default >/dev/null 2>&1
cp -f "$LOG" /tmp/blcu-last-rescue.log 2>/dev/null
ls -1t "$ROOT"/logs/cron-*-rescue.log 2>/dev/null | tail -n +11 | while read -r f; do rm -f "$f"; done
